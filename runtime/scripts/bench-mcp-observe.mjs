#!/usr/bin/env node
// #374 MCP observe latency benchmark (pure Node, no external deps).
//
// Measures the real Streamable-HTTP MCP path for the four universal primitives.
// It deliberately uses the same JSON-RPC sequence for every round and reports
// the first round separately from steady-state rounds so cold-start work is not
// mistaken for steady-state overhead.
//
// Usage (from the repository root, against a running newtype MCP server):
//   node runtime/scripts/bench-mcp-observe.mjs --url http://127.0.0.1:39271/mcp
//   node runtime/scripts/bench-mcp-observe.mjs --url http://127.0.0.1:39271/mcp --json
//   node runtime/scripts/bench-mcp-observe.mjs --rounds 5 --label after
//   NEWTYPE_MCP_RESULT_FORMAT=structured node runtime/scripts/bench-mcp-observe.mjs
//
// The harness is read-only over the wire: initialize, tools/list,
// newtype.observe({}) (metadata/spotlight), newtype.recall({}).

import { performance } from 'node:perf_hooks';

const DEFAULT_URL = 'http://127.0.0.1:39271/mcp';
const PROTOCOL_VERSION = '2025-06-18';

function usage() {
  return [
    'Usage: node runtime/scripts/bench-mcp-observe.mjs [options]',
    '',
    'Options:',
    '  --url URL            MCP Streamable HTTP endpoint (default ' + DEFAULT_URL + ')',
    '  --rounds N           Number of measurement rounds (default 3)',
    '  --timeout-ms N       Per-request timeout (default 30000)',
    '  --label TEXT         Label stored in the JSON result',
    '  --json               Print only machine-readable JSON',
    '  --help               Show this help',
  ].join('\n');
}

function parseArgs(argv) {
  let url = DEFAULT_URL;
  let rounds = 3;
  let timeoutMs = 30000;
  let label = '';
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') json = true;
    else if (arg === '--help' || arg === '-h') return { help: true };
    else if (arg === '--url' || arg === '--rounds' || arg === '--timeout-ms' || arg === '--label') {
      const value = argv[++i];
      if (value === undefined) throw new Error(arg + ' requires a value');
      if (arg === '--url') url = value;
      else if (arg === '--label') label = value;
      else {
        if (!/^\d+$/.test(value) || Number(value) < 1) throw new Error(arg + ' requires a positive integer');
        if (arg === '--rounds') rounds = Number(value);
        else timeoutMs = Number(value);
      }
    } else throw new Error('Unknown argument: ' + arg);
  }
  return { url, rounds, timeoutMs, label, json };
}

function percentile(values, fraction) {
  const ordered = [...values].sort((a, b) => a - b);
  const idx = Math.min(ordered.length - 1, Math.max(0, Math.ceil(ordered.length * fraction) - 1));
  return ordered[idx];
}

function summarize(values) {
  if (values.length === 0) return null;
  return {
    min: round(values.reduce((a, b) => Math.min(a, b), Infinity)),
    p50: round(percentile(values, 0.5)),
    p95: round(percentile(values, 0.95)),
    max: round(values.reduce((a, b) => Math.max(a, b), -Infinity)),
    samples: values.length,
  };
}

function round(value) { return Math.round(value * 100) / 100; }

function messageFromResponse(text, contentType) {
  if (contentType.includes('text/event-stream')) {
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith('data: ')) continue;
      const payload = line.slice('data: '.length);
      if (!payload.trim()) continue;
      let parsed;
      try { parsed = JSON.parse(payload); } catch { continue; }
      if (parsed && parsed.jsonrpc && (parsed.result !== undefined || parsed.error !== undefined)) return parsed;
    }
    throw new Error('no JSON-RPC response in SSE body: ' + text.slice(0, 200));
  }
  return JSON.parse(text);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { console.log(usage()); return 0; }
  const methods = [
    ['initialize', (id) => ({ jsonrpc: '2.0', id, method: 'initialize', params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'newtype-mcp-latency-bench', version: '1.0.0' } } })],
    ['tools/list', (id) => ({ jsonrpc: '2.0', id, method: 'tools/list', params: {} })],
    ['newtype.observe', (id) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'newtype.observe', arguments: {} } })],
    ['newtype.recall', (id) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'newtype.recall', arguments: {} } })],
  ];
  let nextId = 1;
  const rounds = [];
  for (let roundIndex = 1; roundIndex <= opts.rounds; roundIndex += 1) {
    const measurements = {};
    for (const [name, body] of methods) {
      const started = performance.now();
      let response;
      try {
        response = await fetch(opts.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: JSON.stringify(body(nextId++)),
          signal: AbortSignal.timeout(opts.timeoutMs),
        });
      } catch (error) {
        throw new Error('MCP request failed (' + name + '): ' + (error instanceof Error ? error.message : String(error)));
      }
      const text = await response.text();
      const elapsed = performance.now() - started;
      if (!response.ok) throw new Error('HTTP ' + response.status + ' for ' + name + ': ' + text.slice(0, 300));
      const message = messageFromResponse(text, response.headers.get('content-type') || '');
      if (message.error) throw new Error('JSON-RPC error for ' + name + ': ' + JSON.stringify(message.error));
      if (message.result && message.result.isError === true) {
        throw new Error('tool error for ' + name + ': ' + String(message.result.content && message.result.content[0] && message.result.content[0].text || '').slice(0, 300));
      }
      measurements[name] = { ms: round(elapsed), responseBytes: Buffer.byteLength(text) };
    }
    rounds.push({ round: roundIndex, measurements });
  }
  const perMethod = {};
  for (const [name] of methods) {
    const all = rounds.map((entry) => entry.measurements[name].ms);
    const steady = all.slice(1);
    perMethod[name] = {
      firstMs: all[0],
      steady: summarize(steady),
    };
  }
  const result = {
    schemaVersion: 1,
    label: opts.label || undefined,
    url: opts.url,
    rounds: rounds.length,
    resultFormat: process.env.NEWTYPE_MCP_RESULT_FORMAT || 'dual(default)',
    perMethod,
    roundsDetail: rounds,
  };
  if (opts.json) console.log(JSON.stringify(result, null, 2));
  else {
    console.log('MCP observe latency benchmark — ' + opts.url + (opts.label ? ' [' + opts.label + ']' : ''));
    console.log('result format: ' + result.resultFormat);
    console.log('method                 first(ms)   steady p50/p95(ms)');
    for (const [name] of methods) {
      const p = perMethod[name];
      console.log(name.padEnd(22) + ' ' + String(p.firstMs).padStart(10) + '   ' + (p.steady ? String(p.steady.p50).padStart(7) + ' / ' + String(p.steady.p95).padEnd(7) : '       —'));
    }
    console.log('');
    console.log('Measured over HTTP; 1st round includes one-time lazy MCP/schema/JIT work. Steady excludes round 1.');
  }
  return 0;
}

main().then((code) => { process.exitCode = code; }).catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
