#!/usr/bin/env node
/**
 * #374 cross-PR Web MV3 end-to-end integration and performance smoke gate.
 *
 * Runs the real built artifacts (npm run build && npm run web-mv3:build)
 * through two independent real-Edge journeys, then combines them with the
 * compiled 4-top-level-MCP-primitive contract:
 *   - Circle-to-ask: real MV3 snapshot -> local hit -> observe + localDo question
 *     -> Idiomorph question replacement -> in-place adaptive answer.
 *   - Zero-occlusion placement: real rendered node vs the live target box.
 *   - Dynamic reflow: real viewport resize + DOM mutation replan to zero overlap within 16.7ms;
 *     the merged E2E's rf-focus selection 2..5 assertions are required (e2e.ok).
 *   - Stale cleanup: real scroll/blur/visibility/resize/popstate clears.
 *   - Local-first latency: 30 samples per action against the 60Hz 16.7ms budget.
 *   - Four top-level MCP primitives: actual compiled McpServer registry.
 *
 * Nothing in the checks is a mocked or synthetic pass: both child journeys
 * launch headless Edge 159 against loopback-only local modules and the
 * built unpacked extension. The wrapper rejects missing or malformed evidence.
 *
 * Usage (repo root, after npm run build && npm run web-mv3:build):
 *   node runtime/scripts/web-mv3-cross-pr-integration-gate.mjs --json-out report.json
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { edgeVersionGate } from './browser-version-gate.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const GATE_PROTOCOL = 'newtype.web-mv3.cross-pr-integration-gate.v1';
const EXPECTED_MCP = ['newtype.act', 'newtype.observe', 'newtype.paint', 'newtype.recall'];
const EXPECTED_FRAME_BUDGET_MS = { strokeStart: 16.7, circleHitHighlight: 50, idiomorphInPlace: 16.7, scrollClear: 50 };
const EXPECTED_MAX_BUDGET_MS = 50;
const EXPECTED_DENSE_OBSTACLES = 59;
const EXPECTED_DENSE_AFTER_MUTATION = 60;
const EXPECTED_DENSE_EVENTS = 20;
const EXPECTED_DENSE_REFLOWS = 1;
const EXPECTED_DENSE_CANDIDATES_MAX = 498;
const EXPECTED_DENSE_BUDGET_MS = 16.7;

function usage() {
  console.log('Usage: node runtime/scripts/web-mv3-cross-pr-integration-gate.mjs [options]');
  console.log('  --samples N            local-first latency samples per action (default 30, min 8)');
  console.log('  --warmup N             warmup samples per action (default 3)');
  console.log('  --timeout-ms N         child process timeout (default 900000)');
  console.log('  --browser PATH         Edge executable forwarded to both child journeys');
  console.log('  --json-out PATH        write the structured gate report');
  console.log('  --verbose              print child stdout/stderr tails');
  console.log('  --help');
}
function parseArgs(argv) {
  const args = { samples: 30, warmup: 3, timeoutMs: 900000, browser: '', jsonOut: '', verbose: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { usage(); process.exit(0); }
    if (a === '--samples') args.samples = Number(argv[++i]);
    else if (a.startsWith('--samples=')) args.samples = Number(a.slice(10));
    else if (a === '--warmup') args.warmup = Number(argv[++i]);
    else if (a.startsWith('--warmup=')) args.warmup = Number(a.slice(9));
    else if (a === '--timeout-ms') args.timeoutMs = Number(argv[++i]);
    else if (a.startsWith('--timeout-ms=')) args.timeoutMs = Number(a.slice(13));
    else if (a === '--browser') args.browser = argv[++i] || '';
    else if (a.startsWith('--browser=')) args.browser = a.slice(10);
    else if (a === '--json-out') args.jsonOut = argv[++i] || '';
    else if (a.startsWith('--json-out=')) args.jsonOut = a.slice(11);
    else if (a === '--verbose') args.verbose = true;
    else throw new Error('unknown argument: ' + a);
  }
  if (!Number.isInteger(args.samples) || args.samples < 8) throw new Error('--samples must be an integer >= 8');
  if (!Number.isInteger(args.warmup) || args.warmup < 0) throw new Error('--warmup must be a non-negative integer');
  if (!Number.isFinite(args.timeoutMs) || args.timeoutMs < 1000) throw new Error('invalid --timeout-ms');
  return args;
}

function round3(value) { return Math.round(value * 1000) / 1000; }
function sha256(buf) { return createHash('sha256').update(buf).digest('hex'); }
function lastLineWithPrefix(text, prefix) {
  const lines = String(text || '').split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) if (lines[i].startsWith(prefix)) return lines[i].slice(prefix.length);
  return null;
}
function excerpt(text, max = 1800) { const s = String(text || ''); return s.length <= max ? s : s.slice(-max); }
function percentile(sorted, fraction) {
  if (sorted.length === 0) throw new Error('empty percentile input');
  const position = (sorted.length - 1) * fraction;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}
function sumAfterCounts(staleCleanup) {
  const s = staleCleanup || {};
  return (Number(s.scroll && s.scroll.afterCount) || 0) + (Number(s.blur && s.blur.after) || 0)
    + (Number(s.visibility && s.visibility.after) || 0) + (Number(s.resize && s.resize.after) || 0)
    + (Number(s.contextSwitch && s.contextSwitch.after) || 0) + (Number(s.residualNodes) || 0);
}
function gitText(argv) {
  const probe = spawnSync('git', argv, { cwd: root, encoding: 'utf8', windowsHide: true });
  return probe.status === 0 ? probe.stdout.trim() : '';
}
function runNode(label, scriptRelative, childArgs, timeoutMs) {
  const started = Date.now();
  const proc = spawnSync(process.execPath, [join(root, scriptRelative), ...childArgs], {
    cwd: root, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, windowsHide: true,
  });
  const timedOut = !!(proc.error && proc.error.code === 'ETIMEDOUT');
  return {
    label, script: scriptRelative, args: childArgs, status: proc.status, signal: proc.signal || null, timedOut,
    spawnError: proc.error ? String(proc.error.message || proc.error) : null,
    durationMs: Date.now() - started, stdout: proc.stdout || '', stderr: proc.stderr || '',
  };
}
function check(name, pass, evidence) { return { name, pass: pass === true, evidence }; }

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const checks = [];
  let benchmark = null;
  let e2e = null;
  let benchmarkChild = null;
  let e2eChild = null;
  let buildArtifacts = null;
  let mcp = null;
  let denseStress = null;
  let denseStressChild = null;
  let loopbackLifecycle = null;
  let loopbackExportEvidence = null;
  let loopbackSecurityEvidence = null;
  let denseEvidence = null;
  let hostBorderSampler = null;
  let hostBorderSamplerChild = null;
  let connectorPrimitive = null;
  let connectorPrimitiveChild = null;
  let hostBorderExportEvidence = null;
  let connectorExportEvidence = null;
  let hostBorderEvidence = null;
  let connectorEvidence = null;
  const cleanup = [];
  const scratch = mkdtempSync(join(tmpdir(), 'newtype-web-mv3-cross-pr-gate-'));

  try {
    const compiledPath = join(root, 'runtime', 'dist', 'src', 'index.js');
    const builtManifestPath = join(root, 'runtime', 'dist', 'web-mv3-extension', 'manifest.json');
    const requiredCompiledModules = [
      'circle-to-ask.js', 'occlusion-placement.js', 'stale-cleanup.js', 'local-first-feedback-gate.js',
      'circle-local-do.js', 'local-do-overlay.js', 'adaptive-local-do.js', 'dynamic-reflow.js', 'loopback-ws-bridge.js', 'connector-primitive.js',
    ];
    const compileMissing = requiredCompiledModules.filter((name) => !existsSync(join(root, 'runtime', 'dist', 'src', 'web-mv3', name)));
    const compiled = await import(pathToFileURL(compiledPath).href);
    const gateModule = await import(pathToFileURL(join(root, 'runtime', 'dist', 'src', 'web-mv3', 'local-first-feedback-gate.js')).href);
    const base = gitText(['merge-base', 'HEAD', 'origin/main']) || gitText(['rev-parse', 'origin/main']);
    const head = gitText(['rev-parse', 'HEAD']);
    const branch = gitText(['rev-parse', '--abbrev-ref', 'HEAD']);

    const manifestExists = existsSync(builtManifestPath);
    const manifestRaw = manifestExists ? JSON.parse(readFileSync(builtManifestPath, 'utf8')) : null;
    const manifest = manifestExists && manifestRaw ? compiled.validateWebMv3Manifest(manifestRaw) : null;
    const manifestFiles = manifest ? compiled.listWebMv3ManifestFiles(manifest) : [];
    const missingManifestFiles = manifestFiles.filter((name) => !existsSync(join(root, 'runtime', 'dist', 'web-mv3-extension', name)));
    buildArtifacts = {
      manifestExists, manifestSha256: manifestExists ? sha256(readFileSync(builtManifestPath)) : null,
      manifestFiles, missingManifestFiles, compileMissing,
      hasStaleCleanupChunk: manifestFiles.includes('stale-cleanup.js'),
      hasContentChunk: manifestFiles.includes('content.js'),
    };
    checks.push(check('build-artifacts', manifestExists && manifest !== null
      && missingManifestFiles.length === 0 && compileMissing.length === 0
      && buildArtifacts.hasStaleCleanupChunk && buildArtifacts.hasContentChunk, buildArtifacts));

    // Real compiled McpServer registry: the top-level MCP surface is exactly four primitives.
    const universal = [...compiled.UNIVERSAL_MCP_TOOL_NAMES];
    const mcpServer = compiled.createNewtypeMcpServer(new compiled.NewtypeRuntime(), {});
    const registered = Object.keys(mcpServer._registeredTools || {}).sort();
    mcp = { universal: [...universal].sort(), registered, expected: EXPECTED_MCP };
    checks.push(check('mcp-four-top-level-primitives',
      universal.length === 4 && registered.length === 4
      && JSON.stringify([...universal].sort()) === JSON.stringify(EXPECTED_MCP)
      && JSON.stringify(registered) === JSON.stringify(EXPECTED_MCP)
      && new Set(registered).size === 4, mcp));

    // 60Hz one-frame default budget exported by the compiled runtime.
    const budgetContract = gateModule.LOCAL_FIRST_FEEDBACK_BUDGETS;
    const frameBudgetContract = EXPECTED_FRAME_BUDGET_MS;
    const contractOk = budgetContract
      && budgetContract.strokeStart.p95Ms === frameBudgetContract.strokeStart
      && budgetContract.circleHitHighlight.p95Ms === frameBudgetContract.circleHitHighlight
      && budgetContract.idiomorphInPlace.p95Ms === frameBudgetContract.idiomorphInPlace
      && budgetContract.scrollClear.p95Ms === frameBudgetContract.scrollClear
      && ['strokeStart', 'circleHitHighlight', 'idiomorphInPlace', 'scrollClear']
        .every((name) => budgetContract[name].maxMs === EXPECTED_MAX_BUDGET_MS);
    checks.push(check('60hz-frame-budget-contract', contractOk, { budgetContract, expected: frameBudgetContract }));

    // #441 production loopback bridge export completeness plus minimal protocol/security probes.
    const webMv3IndexPath = join(root, 'runtime', 'dist', 'src', 'web-mv3', 'index.js');
    const webMv3Index = await import(pathToFileURL(webMv3IndexPath).href);
    const loopbackExportSpecs = [
      ['createWebMv3LoopbackBridge', 'function'], ['createWebMv3LoopbackServer', 'function'],
      ['normalizeStrictLoopbackBindHost', 'function'], ['isStrictLoopbackPeerAddress', 'function'],
      ['isStrictLoopbackHostHeader', 'function'], ['isAllowedWebMv3BridgeOrigin', 'function'],
      ['WebMv3LoopbackBridgeError', 'function'], ['WEB_MV3_LOOPBACK_BRIDGE_PROTOCOL', 'string'],
      ['WEB_MV3_LOOPBACK_DEFAULT_HOST', 'string'], ['WEB_MV3_LOOPBACK_DEFAULT_PATH', 'string'],
    ];
    const missingLoopbackExports = [];
    for (const [key, expectedType] of loopbackExportSpecs) {
      if (typeof compiled[key] !== expectedType) missingLoopbackExports.push('runtime:' + key);
      if (typeof webMv3Index[key] !== expectedType) missingLoopbackExports.push('web-mv3:' + key);
    }
    let invalidBind = null;
    try {
      compiled.createWebMv3LoopbackBridge({ layout: { hwnd: 4242, clientWidth: 1280, clientHeight: 800 }, host: '0.0.0.0' });
      invalidBind = { rejected: false };
    } catch (error) {
      invalidBind = { rejected: !!(error && error.name === 'WebMv3LoopbackBridgeError' && error.code === 'WEB_MV3_LOOPBACK_INVALID_HOST'), name: error && error.name, code: error && error.code, message: String((error && error.message) || error) };
    }
    if (missingLoopbackExports.length === 0) {
      let candidate = null;
      try {
        candidate = compiled.createWebMv3LoopbackBridge({ layout: { hwnd: 4242, clientWidth: 1280, clientHeight: 800 }, host: '127.0.0.1', port: 0 });
        const addr = await candidate.start();
        const listeningAtStart = candidate.stats().listening === true;
        await candidate.stop();
        const after = candidate.stats();
        loopbackLifecycle = { ok: listeningAtStart && addr.host === '127.0.0.1' && Number.isInteger(addr.port) && addr.port > 0
          && typeof addr.url === 'string' && addr.url.startsWith('ws://127.0.0.1:' + addr.port + '/bridge')
          && after.listening === false && after.activeConnections === 0, host: addr.host, port: addr.port, url: addr.url,
          listeningAtStart, listeningAfterStop: after.listening, activeConnectionsAfterStop: after.activeConnections };
      } catch (error) { loopbackLifecycle = { ok: false, error: String((error && error.stack) || error) }; }
    }
    loopbackExportEvidence = {
      missing: missingLoopbackExports, required: loopbackExportSpecs.map(([key, kind]) => key + ':' + kind),
      protocol: compiled.WEB_MV3_LOOPBACK_BRIDGE_PROTOCOL, defaultHost: compiled.WEB_MV3_LOOPBACK_DEFAULT_HOST, defaultPath: compiled.WEB_MV3_LOOPBACK_DEFAULT_PATH,
      lifecycle: loopbackLifecycle, webMv3Entrypoint: 'runtime/dist/src/web-mv3/index.js', runtimeEntrypoint: 'runtime/dist/src/index.js',
    };
    checks.push(check('loopback-bridge-export-contract', missingLoopbackExports.length === 0
      && compiled.WEB_MV3_LOOPBACK_BRIDGE_PROTOCOL === 'newtype.web-mv3.loopback-bridge.v1'
      && compiled.WEB_MV3_LOOPBACK_DEFAULT_HOST === '127.0.0.1' && compiled.WEB_MV3_LOOPBACK_DEFAULT_PATH === '/bridge'
      && !!loopbackLifecycle && loopbackLifecycle.ok === true, loopbackExportEvidence));
    const loopbackSecurityPass = !!(invalidBind && invalidBind.rejected === true)
      && compiled.isStrictLoopbackPeerAddress('127.0.0.1') === true && compiled.isStrictLoopbackPeerAddress('::1') === true
      && compiled.isStrictLoopbackPeerAddress('10.0.0.1') === false && compiled.isStrictLoopbackPeerAddress('127.0.0.1.evil.example') === false
      && compiled.isStrictLoopbackHostHeader('127.0.0.1:1234') === true && compiled.isStrictLoopbackHostHeader('evil.example:1234') === false
      && compiled.isAllowedWebMv3BridgeOrigin('http://127.0.0.1:3000') === true && compiled.isAllowedWebMv3BridgeOrigin('https://evil.example') === false;
    loopbackSecurityEvidence = { bindHost: '0.0.0.0', invalidBind, peers: { ipv4Loopback: compiled.isStrictLoopbackPeerAddress('127.0.0.1'), ipv6Loopback: compiled.isStrictLoopbackPeerAddress('::1'), nonLoopback: compiled.isStrictLoopbackPeerAddress('10.0.0.1'), spoofedHostname: compiled.isStrictLoopbackPeerAddress('127.0.0.1.evil.example') }, hostHeader: { loopback: compiled.isStrictLoopbackHostHeader('127.0.0.1:1234'), bad: compiled.isStrictLoopbackHostHeader('evil.example:1234') }, origin: { loopback: compiled.isAllowedWebMv3BridgeOrigin('http://127.0.0.1:3000'), bad: compiled.isAllowedWebMv3BridgeOrigin('https://evil.example') } };
    checks.push(check('loopback-bridge-non-loopback-reject', loopbackSecurityPass, loopbackSecurityEvidence));

    // #459 host border/background sampler public export contract (module-level exports).
    const hostBorderModulePath = join(root, 'runtime', 'dist', 'src', 'host-border-style-sampler.js');
    const hostBorderModule = existsSync(hostBorderModulePath) ? await import(pathToFileURL(hostBorderModulePath).href) : {};
    const hostBorderExportSpecs = [
      ['sampleHostBorderStyle', 'function'], ['sampleHostBorderStyleFromComputed', 'function'], ['sampleHostElementBorderStyle', 'function'],
      ['parseHostCssColor', 'function'], ['parseHostCssGradient', 'function'], ['compositeHostColors', 'function'],
      ['HOST_BORDER_STYLE_SAMPLER_PROTOCOL', 'string'], ['HOST_BORDER_STYLE_DEFAULT_CANVAS_RGB', 'object'], ['HOST_BORDER_STYLE_DEFAULT_GRADIENT_SAMPLES', 'number'],
    ];
    const missingHostBorderExports = hostBorderExportSpecs.filter(([key, type]) => typeof hostBorderModule[key] !== type).map(([key]) => key);
    let hostBorderProbe = null;
    try {
      if (missingHostBorderExports.length === 0) {
        const probeColor = hostBorderModule.parseHostCssColor('rgba(255, 0, 0, 0.5)');
        const probeGradient = hostBorderModule.parseHostCssGradient('linear-gradient(90deg, rgb(255,0,0) 0%, rgb(0,0,255) 100%)');
        const probeComposite = hostBorderModule.compositeHostColors(probeColor, { css: 'rgb(255, 255, 255)', rgb: [255, 255, 255], alpha: 1 });
        hostBorderProbe = { colorAlpha: probeColor && probeColor.alpha, gradientStops: probeGradient && probeGradient.length, compositeRgb: probeComposite && probeComposite.rgb, aliasMatches: hostBorderModule.sampleHostElementBorderStyle === hostBorderModule.sampleHostBorderStyle };
      }
    } catch (error) { hostBorderProbe = { error: String(error && error.stack || error) }; }
    hostBorderExportEvidence = {
      module: 'runtime/dist/src/host-border-style-sampler.js', missing: missingHostBorderExports, required: hostBorderExportSpecs.map(([key, type]) => key + ':' + type),
      protocol: hostBorderModule.HOST_BORDER_STYLE_SAMPLER_PROTOCOL, canvasRgb: hostBorderModule.HOST_BORDER_STYLE_DEFAULT_CANVAS_RGB,
      gradientSamples: hostBorderModule.HOST_BORDER_STYLE_DEFAULT_GRADIENT_SAMPLES, probe: hostBorderProbe,
    };
    const hostBorderExportPass = missingHostBorderExports.length === 0
      && hostBorderModule.HOST_BORDER_STYLE_SAMPLER_PROTOCOL === 'newtype.host-border-style-sampler.v1'
      && Array.isArray(hostBorderModule.HOST_BORDER_STYLE_DEFAULT_CANVAS_RGB) && hostBorderModule.HOST_BORDER_STYLE_DEFAULT_CANVAS_RGB.join(',') === '255,255,255'
      && hostBorderModule.HOST_BORDER_STYLE_DEFAULT_GRADIENT_SAMPLES === 9
      && !!hostBorderProbe && hostBorderProbe.colorAlpha === 0.5 && hostBorderProbe.gradientStops === 2
      && !!hostBorderProbe.compositeRgb && JSON.stringify(hostBorderProbe.compositeRgb) === JSON.stringify([255, 127.5, 127.5]) && hostBorderProbe.aliasMatches === true;
    checks.push(check('host-border-sampler-export-contract', hostBorderExportPass, hostBorderExportEvidence));

    // #462 connector-primitive public export contract (web-mv3 index + compiled runtime index).
    const connectorExportSpecs = [
      ['planConnector', 'function'], ['connectorSvgMarkup', 'function'], ['buildConnectorPath', 'function'], ['resolveConnectorAnchor', 'function'],
      ['resolveConnectorTarget', 'function'], ['connectorContentSlot', 'function'], ['ConnectorPrimitiveError', 'function'],
      ['CONNECTOR_PRIMITIVE_PROTOCOL', 'string'], ['CONNECTOR_CHROME', 'object'], ['CONNECTOR_DEFAULT_STROKE_WIDTH', 'number'], ['CONNECTOR_DEFAULT_MARKER_SIZE', 'number'],
    ];
    const missingConnectorExports = [];
    for (const [key, expectedType] of connectorExportSpecs) {
      if (typeof webMv3Index[key] !== expectedType) missingConnectorExports.push('web-mv3:' + key);
      if (typeof compiled[key] !== expectedType) missingConnectorExports.push('runtime:' + key);
    }
    connectorExportEvidence = { missing: missingConnectorExports, required: connectorExportSpecs.map(([key, type]) => key + ':' + type),
      protocol: webMv3Index.CONNECTOR_PRIMITIVE_PROTOCOL, chrome: webMv3Index.CONNECTOR_CHROME, defaultStrokeWidth: webMv3Index.CONNECTOR_DEFAULT_STROKE_WIDTH, defaultMarkerSize: webMv3Index.CONNECTOR_DEFAULT_MARKER_SIZE,
      entrypoints: ['runtime/dist/src/web-mv3/index.js', 'runtime/dist/src/index.js'] };
    checks.push(check('connector-primitive-export-contract', missingConnectorExports.length === 0
      && webMv3Index.CONNECTOR_PRIMITIVE_PROTOCOL === 'newtype.connector-primitive.v1'
      && webMv3Index.CONNECTOR_CHROME && typeof webMv3Index.CONNECTOR_CHROME === 'object'
      && webMv3Index.CONNECTOR_DEFAULT_STROKE_WIDTH === 2 && webMv3Index.CONNECTOR_DEFAULT_MARKER_SIZE === 8, connectorExportEvidence));
    // #443 dense 59->60 obstacle dynamic reflow stress benchmark using the compiled planner/controller.
    denseStressChild = runNode('dense-dynamic-reflow-stress', 'runtime/scripts/bench-web-mv3-dynamic-reflow-stress.mjs', ['--samples', String(args.samples)], args.timeoutMs);
    writeFileSync(join(scratch, 'dense-stress.stdout.txt'), denseStressChild.stdout, 'utf8');
    checks.push(check('dense-reflow-stress-process', denseStressChild.status === 0 && !denseStressChild.timedOut && !denseStressChild.spawnError,
      { exit: denseStressChild.status, signal: denseStressChild.signal, timedOut: denseStressChild.timedOut, spawnError: denseStressChild.spawnError, durationMs: denseStressChild.durationMs }));
    const denseStressRaw = lastLineWithPrefix(denseStressChild.stdout, 'WEB_MV3_DYNAMIC_REFLOW_STRESS=');
    if (denseStressRaw) { try { denseStress = JSON.parse(denseStressRaw); } catch { denseStress = null; } }
    // Journey 1: 30-sample real Edge local-first feedback benchmark with built runtime modules.
    // Journey 1: 30-sample real Edge local-first feedback benchmark with built runtime modules.
    benchmarkChild = runNode('local-first-latency', 'runtime/scripts/web-mv3-local-first-feedback-benchmark.mjs',
      ['--samples', String(args.samples), '--warmup', String(args.warmup),
        ...(args.browser ? ['--browser', args.browser] : [])], args.timeoutMs);
    writeFileSync(join(scratch, 'benchmark.stdout.txt'), benchmarkChild.stdout, 'utf8');
    checks.push(check('local-first-benchmark-process', benchmarkChild.status === 0 && !benchmarkChild.timedOut && !benchmarkChild.spawnError,
      { exit: benchmarkChild.status, signal: benchmarkChild.signal, timedOut: benchmarkChild.timedOut, spawnError: benchmarkChild.spawnError, durationMs: benchmarkChild.durationMs }));
    const benchRaw = lastLineWithPrefix(benchmarkChild.stdout, 'WEB_MV3_LOCAL_FIRST_FEEDBACK_RESULT=');
    if (benchRaw) { try { benchmark = JSON.parse(benchRaw); } catch { /* malformed evidence is a failure below */ } }

    // Journey 2: merged real-extension E2E covering circle-to-ask, zero-occlusion and stale cleanup.
    e2eChild = runNode('web-mv3-circle-localdo', 'runtime/scripts/web-mv3-circle-localdo-e2e.mjs',
      [...(args.browser ? ['--browser', args.browser] : []), '--timeout-ms', '120000'], args.timeoutMs);
    writeFileSync(join(scratch, 'e2e.stdout.txt'), e2eChild.stdout, 'utf8');
    checks.push(check('circle-to-ask-e2e-process', e2eChild.status === 0 && !e2eChild.timedOut && !e2eChild.spawnError,
      { exit: e2eChild.status, signal: e2eChild.signal, timedOut: e2eChild.timedOut, spawnError: e2eChild.spawnError, durationMs: e2eChild.durationMs }));
    const e2eRaw = lastLineWithPrefix(e2eChild.stdout, 'WEB_MV3_CIRCLE_LOCALDO_RESULT=');
    if (e2eRaw) { try { e2e = JSON.parse(e2eRaw); } catch { /* malformed evidence is a failure below */ } }

    checks.push(check('local-first-evidence', !!benchmark && benchmark.overall && benchmark.overall.pass === true
      && benchmark.gate && benchmark.gate.pass === true, benchmark ? { protocol: benchmark.protocol, base: benchmark.base, head: benchmark.head, failures: benchmark.gate && benchmark.gate.failures } : null));
    checks.push(check('e2e-evidence', !!e2e && e2e.ok === true, e2e ? { ok: e2e.ok, browserVersion: e2e.browserVersion, extensionId: e2e.extensionId } : null));

    if (e2e && e2e.ok === true) {
      const c2a = {
        protocol: e2e.protocol && e2e.protocol.circleToAsk, status: e2e.observe && e2e.observe.status,
        zeroLlmHit: e2e.hit && e2e.hit.zeroLlm === true, focusResolved: e2e.hit && e2e.hit.focusResolved === true,
        observeFocusResolved: e2e.observe && e2e.observe.response && e2e.observe.response.focusResolved === true,
        sameStep: e2e.localDo && e2e.localDo.sameStep === true, sameTextNode: e2e.localDo && e2e.localDo.sameTextNode === true,
        focusPreserved: e2e.localDo && e2e.localDo.focusPreserved === true,
        adaptiveUpdatedMinDeltaE: e2e.localDo && e2e.localDo.adaptive && e2e.localDo.adaptive.updatedMinDeltaE,
        adaptiveUpdatedMinDeltaL: e2e.localDo && e2e.localDo.adaptive && e2e.localDo.adaptive.updatedMinDeltaL,
        timings: e2e.timings || null,
      };
      c2a.pass = c2a.protocol === 'newtype.circle-to-ask.v1' && c2a.status === 'needs_model'
        && c2a.zeroLlmHit && c2a.focusResolved && c2a.observeFocusResolved
        && c2a.sameStep && c2a.sameTextNode && c2a.focusPreserved
        && c2a.adaptiveUpdatedMinDeltaE >= 0.5 - 1e-9 && c2a.adaptiveUpdatedMinDeltaL >= 0.25 - 1e-9;
      checks.push(check('circle-to-ask-integration', c2a.pass, c2a));

      const z = e2e.zeroOcclusion || {};
      const rendered = z.rendered || {};
      const zLifecycle = z.lifecycle || {};
      const zAfter = zLifecycle.afterScroll || {};
      const zAfterLast = zAfter.lastClear || {};
      const zeroOcclusionPass = z.protocol === 'newtype.web-mv3.zero-occlusion-placement.v1' && z.ok === true
        && z.fitsViewport === true && z.overlapArea === 0 && z.targetOverlapArea === 0
        && Array.isArray(z.overlaps) && z.overlaps.length === 0
        && rendered.mounted === true && rendered.zeroOcclusion === '1'
        && rendered.borderTopWidth === '0px' && rendered.borderRightWidth === '0px'
        && rendered.borderLeftWidth === '0px' && rendered.borderBottomWidth === '1px'
        && rendered.borderBottomStyle === 'solid' && rendered.borderRadius === '0px'
        && rendered.boxShadow === 'none' && rendered.backgroundColor === 'rgba(0, 0, 0, 0)'
        && rendered.backgroundImage === 'none' && rendered.outlineStyle === 'none' && rendered.outlineWidth === '0px'
        && rendered.pointerEvents === 'none' && rendered.activeId === 'e2e-focus'
        && rendered.selectionStart === 2 && rendered.selectionEnd === 5
        && rendered.lifecycleVisible === true && rendered.clearCount === 0
        && zLifecycle.protocol === 'newtype.web-mv3.circle-to-ask-overlay.v1' && zLifecycle.placementOk === true
        && zLifecycle.staleMarker === rendered.marker && zLifecycle.stepId === rendered.stepAttr
        && zLifecycle.targetObjectId === rendered.targetAttr
        && zLifecycle.attributes && zLifecycle.attributes['data-newtype-zero-occlusion'] === '1'
        && zLifecycle.attributes['data-newtype-web-mv3-overlay'] === zLifecycle.staleMarker
        && zLifecycle.rect && ['x', 'y', 'width', 'height'].every((key) => Math.abs(zLifecycle.rect[key] - z.rect[key]) < 0.01)
        && zAfter.exists === false && zAfter.visible === false && zAfter.clearCount >= 1
        && zAfterLast.reason === 'scroll' && Number.isFinite(zAfterLast.elapsedMs) && zAfterLast.elapsedMs <= 16.7;
      checks.push(check('zero-occlusion-placement', zeroOcclusionPass, {
        protocol: z.protocol, ok: z.ok, strategy: z.strategy, edge: z.edge,
        overlapArea: z.overlapArea, targetOverlapArea: z.targetOverlapArea, overlapCount: Array.isArray(z.overlaps) ? z.overlaps.length : null,
        fitsViewport: z.fitsViewport, rendered: rendered,
        lifecycle: { protocol: zLifecycle.protocol, placementOk: zLifecycle.placementOk, staleMarker: zLifecycle.staleMarker,
          afterScroll: zAfter, rect: zLifecycle.rect },
      }));

      const s = e2e.staleCleanup || {};
      const zeroResidualCount = sumAfterCounts(s);
      const scroll = s.scroll || {};
      const eventRows = [['blur', s.blur], ['visibility', s.visibility], ['resize', s.resize], ['contextSwitch', s.contextSwitch]];
      const lifecycleAfter = s.lifecycleAfterScroll || {};
      const lifecycleLast = lifecycleAfter.lastClear || {};
      const lifecycleEvents = Array.isArray(s.lifecycleEvents) ? s.lifecycleEvents : [];
      const lifecycleOrder = [['blur', 'blur'], ['visibilitychange', 'visibilitychange'], ['resize', 'resize'], ['popstate', 'context-switch']];
      const lifecycleByKind = new Map(lifecycleEvents.filter((row) => row && typeof row.kind === 'string').map((row) => [row.kind, row]));
      const lifecycleWired = s.lifecycleWired === true && lifecycleAfter.exists === false && lifecycleAfter.visible === false
        && lifecycleAfter.clearCount >= 1 && lifecycleLast.reason === 'scroll'
        && Number.isFinite(lifecycleLast.elapsedMs) && lifecycleLast.elapsedMs <= 16.7
        && lifecycleEvents.length === 4
        && lifecycleOrder.every(([kind, reason]) => {
          const row = lifecycleByKind.get(kind);
          return !!row && row.mounted === true && row.before === 1 && row.after === 0 && row.visible === false
            && row.clearCount >= 1 && row.lastClear && row.lastClear.reason === reason
            && Number.isFinite(row.elapsedMs) && row.elapsedMs >= 0 && row.elapsedMs <= 16.7
            && row.activeId === 'e2e-focus' && row.selectionStart === 2 && row.selectionEnd === 5;
        });
      const stalePass = s.residualNodes === 0 && zeroResidualCount === 0 && lifecycleWired
        && scroll.beforeCount === 4 && scroll.afterCount === 0 && scroll.scrollEvents >= 1
        && scroll.latencyMs >= 0 && scroll.latencyMs <= 16.7
        && eventRows.every(([, row]) => row && row.before === 1 && row.after === 0 && row.elapsedMs >= 0 && row.elapsedMs <= 16.7)
        && s.blur && s.blur.activeId === 'e2e-focus' && s.blur.selectionStart === 2 && s.blur.selectionEnd === 5
        && s.contextSwitch && s.contextSwitch.activeId === 'e2e-focus' && s.contextSwitch.selectionStart === 2 && s.contextSwitch.selectionEnd === 5;
      checks.push(check('stale-cleanup-zero-residual', stalePass, {
        zeroResidualCount, residualNodes: s.residualNodes, scroll, blur: s.blur, visibility: s.visibility,
        resize: s.resize, contextSwitch: s.contextSwitch, frameBudgetMs: s.frameBudgetMs,
        lifecycleWired: s.lifecycleWired, lifecycleAfterScroll: lifecycleAfter,
        lifecycleEventKinds: lifecycleEvents.map((row) => row && row.kind),
      }));

      const typesetRows = Array.isArray(e2e.typeset && e2e.typeset.plans) ? e2e.typeset.plans : [];
      const typesetProbes = (e2e.typeset && e2e.typeset.probes) || {};
      const inlineTargets = Array.isArray(e2e.inlineMaskText && e2e.inlineMaskText.targets) ? e2e.inlineMaskText.targets : [];
      const inlineProbes = (e2e.inlineMaskText && e2e.inlineMaskText.probes) || {};
      const typesetById = new Map(typesetRows.filter((row) => row && typeof row.stepId === 'string').map((row) => [row.stepId, row]));
      const inlineById = new Map(inlineTargets.filter((row) => row && typeof row.stepId === 'string').map((row) => [row.stepId, row]));
      const contrastOk = (c) => !!c && c.minDeltaE >= 0.5 - 1e-9 && c.minDeltaL >= 0.25 - 1e-9 && c.minWcagContrastRatio >= 4.5;
      const contrastInkOk = (c) => !!c && c.minDeltaE >= 0.5 - 1e-9 && c.minDeltaL >= 0.25 - 1e-9;
      const cleanProbe = (p) => !!p && p.found === true && p.overflowX === false && p.overflowY === false && p.textInside === true;
      const multiBlockIds = ['typeset-light', 'typeset-dark'];
      const multiBlockContrast = multiBlockIds.map((stepId) => {
        const plan = typesetById.get(stepId) || null;
        const imt = inlineById.get(stepId) || null;
        return {
          stepId, backgroundRgb: plan && plan.backgroundRgb || null,
          plan: plan ? { fontSize: plan.fontSize, lineHeight: plan.lineHeight, lines: plan.lines, contrast: plan.contrast } : null,
          probe: typesetProbes[stepId] || null,
          inline: imt ? { afterMount: imt.afterMount, contrast: imt.contrast, typeset: imt.typeset } : null,
          inlineProbe: inlineProbes[stepId] || null,
          pass: !!plan && contrastOk(plan.contrast) && cleanProbe(typesetProbes[stepId]) && plan.fontSize >= 10
            && !!imt && contrastInkOk(imt.contrast) && imt.afterMount >= 1 && imt.afterMount <= 18
            && cleanProbe(inlineProbes[stepId]),
        };
      });
      const distinctBackgrounds = new Set(multiBlockContrast.map((row) => JSON.stringify(row.backgroundRgb))).size;
      const multiBlockContrastPass = distinctBackgrounds === 2 && multiBlockContrast.every((row) => row.pass);
      checks.push(check('multi-block-overlay-contrast', multiBlockContrastPass, { blocks: multiBlockContrast }));

      const dr = e2e.dynamicReflow || {};
      const drInit = dr.initial || {};
      const drResize = dr.resize || {};
      const drMutation = dr.mutation || {};
      const sameBox = (a, b) => !!a && !!b && Math.abs(a.x - b.x) <= 0.01 && Math.abs(a.y - b.y) <= 0.01
        && Math.abs(a.width - b.width) <= 0.01 && Math.abs(a.height - b.height) <= 0.01;
      const withinFrame = (r) => Number.isFinite(r.eventToReflowMs) && r.eventToReflowMs >= 0 && r.eventToReflowMs <= 16.7
        && Number.isFinite(r.reflowMs) && r.reflowMs >= 0 && r.reflowMs <= 16.7 && r.withinFrame === true;
      const drInitialPass = dr.protocol === 'newtype.web-mv3.dynamic-reflow.v1' && drInit.reason === 'initial'
        && drInit.placement && drInit.placement.ok === true && drInit.placement.overlapArea === 0
        && drInit.updateCount === 1 && drInit.obstacles === 6
        && drInit.viewport && drInit.viewport.width === 1254 && drInit.viewport.height === 707
        && drInit.rect && Math.abs(drInit.rect.width - 260) < 0.01 && Math.abs(drInit.rect.height - 30) < 0.01;
      const drResizePass = drResize.reason === 'resize' && drResize.updateCount === 2 && drResize.moved === true
        && drResize.overlapArea === 0 && drResize.withinFrame === true && withinFrame(drResize)
        && drResize.viewport && drResize.viewport.width === 900 && drResize.viewport.height === 600
        && drResize.obstacles === 6 && drResize.edge === 'bottom'
        && sameBox(drResize.previousRect, drInit.rect) && sameBox(drResize.noteRect, drResize.rect)
        && drResize.rect && Math.abs(drResize.rect.width - 260) < 0.01 && Math.abs(drResize.rect.height - 30) < 0.01;
      const drMutationPass = drMutation.reason === 'mutation' && drMutation.updateCount === 3 && drMutation.moved === true
        && drMutation.overlapArea === 0 && drMutation.withinFrame === true && withinFrame(drMutation)
        && drMutation.obstacles === 7 && sameBox(drMutation.previousRect, drResize.rect)
        && sameBox(drMutation.noteRect, drMutation.rect)
        && drMutation.loaded && drMutation.loaded.id === 'rf-loaded'
        && drMutation.loaded.rect && Math.abs(drMutation.loaded.rect.width - 300) < 0.01 && Math.abs(drMutation.loaded.rect.height - 50) < 0.01
        && drMutation.rect && drMutation.rect.x >= 0 && drMutation.rect.y >= 0
        && drMutation.rect.x + drMutation.rect.width <= 900 && drMutation.rect.y + drMutation.rect.height <= 600;
      const drPass = drInitialPass && drResizePass && drMutationPass;
      checks.push(check('dynamic-reflow-resize-mutation', drPass, {
        protocol: dr.protocol, initial: drInit, resize: drResize, mutation: drMutation,
        resizeWithinFrame: withinFrame(drResize), mutationWithinFrame: withinFrame(drMutation),
      }));
      const focusMatches = (snapshot) => !!snapshot && snapshot.activeId === 'rf-focus'
        && snapshot.selectionStart === 2 && snapshot.selectionEnd === 5;
      const drFocus = dr.focus || {};
      const drFocusPass = drPass && focusMatches(drFocus.initial) && focusMatches(drFocus.afterResize) && focusMatches(drFocus.afterMutation);
      checks.push(check('dynamic-reflow-focus-selection', e2e.ok === true && drFocusPass, {
        e2eOk: e2e.ok === true, initial: drFocus.initial || null, afterResize: drFocus.afterResize || null,
        afterMutation: drFocus.afterMutation || null, expectedFocus: { activeId: 'rf-focus', selectionStart: 2, selectionEnd: 5 },
      }));
    } else {
      checks.push(check('circle-to-ask-integration', false, null));
      checks.push(check('zero-occlusion-placement', false, null));
      checks.push(check('stale-cleanup-zero-residual', false, null));
      checks.push(check('dynamic-reflow-resize-mutation', false, null));
      checks.push(check('dynamic-reflow-focus-selection', false, null));
    }

    const densePlanner = denseStress && denseStress.planner ? denseStress.planner : null;
    const denseController = denseStress && denseStress.controller ? denseStress.controller : null;
    const denseInitial = denseController && denseController.initial ? denseController.initial : null;
    const denseBurstA = denseController && denseController.burstA ? denseController.burstA : null;
    const denseBurstB = denseController && denseController.burstB ? denseController.burstB : null;
    const denseLatencyOk = (row) => !!row && Number.isFinite(row.reflowMs) && row.reflowMs >= 0 && row.reflowMs <= EXPECTED_DENSE_BUDGET_MS
      && Number.isFinite(row.eventToReflowMs) && row.eventToReflowMs >= 0 && row.eventToReflowMs <= EXPECTED_DENSE_BUDGET_MS && row.withinFrame === true;
    const denseBurstOk = (row, reason, applied) => !!row && row.events === EXPECTED_DENSE_EVENTS && row.reflows === EXPECTED_DENSE_REFLOWS
      && row.reason === reason && row.overlaps === 0 && row.applied === applied && denseLatencyOk(row);
    const densePlannerLatencyOk = !!densePlanner && Number.isFinite(densePlanner.p50Ms) && Number.isFinite(densePlanner.p95Ms)
      && Number.isFinite(densePlanner.maxMs) && densePlanner.p50Ms >= 0 && densePlanner.p95Ms >= 0 && densePlanner.maxMs >= 0
      && densePlanner.p50Ms <= EXPECTED_DENSE_BUDGET_MS && densePlanner.p95Ms <= EXPECTED_DENSE_BUDGET_MS && densePlanner.maxMs <= EXPECTED_DENSE_BUDGET_MS;
    const denseCandidatesOk = !!densePlanner && Number.isInteger(densePlanner.candidatesEvaluated) && densePlanner.candidatesEvaluated > 0
      && densePlanner.candidatesEvaluated <= EXPECTED_DENSE_CANDIDATES_MAX && !!denseInitial && denseInitial.candidatesEvaluated === densePlanner.candidatesEvaluated;
    const denseStressPass = !!denseStress && denseStress.protocol === 'newtype.web-mv3.dynamic-reflow-stress.v1' && denseStress.pass === true
      && denseStress.budgetMs === EXPECTED_DENSE_BUDGET_MS && densePlannerLatencyOk && denseCandidatesOk
      && !!denseStress.scene && denseStress.scene.obstacles === EXPECTED_DENSE_OBSTACLES
      && denseStress.scene.afterMutation === EXPECTED_DENSE_AFTER_MUTATION && Array.isArray(denseStress.scene.kinds) && denseStress.scene.kinds.length === 4
      && !!densePlanner && densePlanner.zeroOverlap === true && densePlanner.viewportOverflow === false
      && !!denseInitial && denseInitial.ok === true && denseInitial.overlaps === 0 && Number.isFinite(denseInitial.reflowMs)
      && denseInitial.reflowMs >= 0 && denseInitial.reflowMs <= EXPECTED_DENSE_BUDGET_MS
      && denseBurstOk(denseBurstA, 'resize', 2) && denseBurstOk(denseBurstB, 'mutation', 3);
    denseEvidence = { protocol: denseStress && denseStress.protocol, pass: denseStress && denseStress.pass, scene: denseStress && denseStress.scene,
      budgetMs: denseStress && denseStress.budgetMs, planner: densePlanner, controller: denseController,
      checks: { plannerLatencyOk: densePlannerLatencyOk, candidatesOk: denseCandidatesOk, candidatesMax: EXPECTED_DENSE_CANDIDATES_MAX,
        burstA: denseBurstOk(denseBurstA, 'resize', 2), burstB: denseBurstOk(denseBurstB, 'mutation', 3), withinFrame: !!(denseBurstA && denseBurstA.withinFrame === true && denseBurstB && denseBurstB.withinFrame === true) },
      note: 'stress benchmark uses compiled planZeroOcclusionPlacement + createDynamicReflowController; zero-overlap/overflow asserted by child' };
    checks.push(check('dense-reflow-stress-evidence', denseStressPass, denseEvidence));
    // #459 / #462 standalone Edge 159 E2Es: export-contract execution evidence.
    hostBorderSamplerChild = runNode('host-border-sampler', 'runtime/scripts/host-border-style-sampler-e2e.mjs', [...(args.browser ? ['--browser', args.browser] : []), '--timeout-ms', '120000'], args.timeoutMs);
    writeFileSync(join(scratch, 'host-border-sampler.stdout.txt'), hostBorderSamplerChild.stdout, 'utf8');
    checks.push(check('host-border-sampler-e2e-process', hostBorderSamplerChild.status === 0 && !hostBorderSamplerChild.timedOut && !hostBorderSamplerChild.spawnError,
      { exit: hostBorderSamplerChild.status, signal: hostBorderSamplerChild.signal, timedOut: hostBorderSamplerChild.timedOut, spawnError: hostBorderSamplerChild.spawnError, durationMs: hostBorderSamplerChild.durationMs }));
    const hostBorderRaw = lastLineWithPrefix(hostBorderSamplerChild.stdout, 'HOST_BORDER_STYLE_SAMPLER_E2E_RESULT=');
    if (hostBorderRaw) { try { hostBorderSampler = JSON.parse(hostBorderRaw); } catch { hostBorderSampler = null; } }
    connectorPrimitiveChild = runNode('connector-primitive-edge', 'runtime/scripts/connector-primitive-edge-e2e.mjs', [...(args.browser ? ['--browser', args.browser] : []), '--timeout-ms', '120000'], args.timeoutMs);
    writeFileSync(join(scratch, 'connector-primitive.stdout.txt'), connectorPrimitiveChild.stdout, 'utf8');
    checks.push(check('connector-primitive-e2e-process', connectorPrimitiveChild.status === 0 && !connectorPrimitiveChild.timedOut && !connectorPrimitiveChild.spawnError,
      { exit: connectorPrimitiveChild.status, signal: connectorPrimitiveChild.signal, timedOut: connectorPrimitiveChild.timedOut, spawnError: connectorPrimitiveChild.spawnError, durationMs: connectorPrimitiveChild.durationMs }));
    const connectorRaw = lastLineWithPrefix(connectorPrimitiveChild.stdout, 'CONNECTOR_PRIMITIVE_EDGE_E2E_RESULT=');
    if (connectorRaw) { try { connectorPrimitive = JSON.parse(connectorRaw); } catch { connectorPrimitive = null; } }

    const hb = hostBorderSampler || {};
    const hbCases = hb.cases || {};
    const hbInput = hbCases.borderedInput || {};
    const hbButton = hbCases.borderedButton || {};
    const hbCard = hbCases.borderCard || {};
    const hbPlain = hbCases.plainText || {};
    const hbAlpha = hbCases.alphaTarget || {};
    const hbGradient = hbCases.gradientChild || {};
    const hbTransparent = hbCases.transparentChild || {};
    const hbFallback = hbCases.fallbackEmpty || {};
    const sameRgb = (a, b) => Array.isArray(a) && a.length === 3 && a.every((v, i) => Number.isFinite(v) && Math.abs(v - b[i]) <= 0.1);
    const hostBorderPass = hb.ok === true && /^Edg\/159\./.test(hb.browserProduct || '')
      && !!hbInput.border && JSON.stringify(hbInput.border.widths) === JSON.stringify({ top: 2, right: 4, bottom: 6, left: 12 })
      && JSON.stringify(hbInput.border.visibleSides) === JSON.stringify(['top', 'right', 'bottom']) && hbInput.border.visibleColors.length === 3
      && hbInput.border.sides && hbInput.border.sides.find((side) => side.side === 'left').visible === false
      && hbInput.border.radius && hbInput.border.radius.topLeft.x === 12 && hbInput.border.radius.topRight.x === 25 && hbInput.border.radius.bottomRight.x === 5 && hbInput.border.radius.bottomLeft.x === 16
      && hbInput.anchor.kind === 'bordered-box' && hbInput.border.contour.length === 20
      && hbButton.border.widths.right === 10 && hbButton.border.radius.topLeft.x === 22 && hbButton.anchor.kind === 'bordered-box'
      && JSON.stringify(hbCard.border.visibleSides) === JSON.stringify(['top', 'bottom', 'left']) && hbCard.border.radius.bottomRight.x === 24
      && hbPlain.border.visible === false && hbPlain.anchor.kind === 'text-line' && hbPlain.textLine && hbPlain.anchor.baselineY > hbPlain.anchor.rect.y
      && hbAlpha.background.kind === 'composited' && sameRgb(hbAlpha.background.opaqueRgb, [95.625, 143.625, 191.25])
      && hbGradient.background.kind === 'gradient-fallback' && hbGradient.background.opaqueRgb === null && hbGradient.background.gradientStops.length === 2
      && hbGradient.background.contrastBackground && hbGradient.background.contrastBackground.kind === 'gradient'
      && hbTransparent.background.kind === 'transparent-fallback' && sameRgb(hbTransparent.background.opaqueRgb, [255, 255, 255])
      && hbFallback.anchor.kind === 'fallback-rect' && hbFallback.anchor.fallbackUsed === true
      && hb.solver && hb.solver.solidOk === true && Number.isFinite(hb.solver.gradientSampleCount) && hb.solver.gradientSampleCount >= 2
      && hb.cleanup && hb.cleanup.browserExited === true && hb.cleanup.profileRemoved === true && hb.cleanup.serverClosed === true;
    hostBorderEvidence = { ok: hostBorderPass, browserProduct: hb.browserProduct, cases: { input: { widths: hbInput.border && hbInput.border.widths, visibleSides: hbInput.border && hbInput.border.visibleSides, anchor: hbInput.anchor && hbInput.anchor.kind }, plain: hbPlain.anchor && hbPlain.anchor.kind, gradient: hbGradient.background && hbGradient.background.kind, alpha: hbAlpha.background && hbAlpha.background.opaqueRgb }, solver: hb.solver, cleanup: hb.cleanup };
    checks.push(check('host-border-sampler-e2e-evidence', hostBorderPass, hostBorderEvidence));

    const cp = connectorPrimitive || {};
    const cpCases = Array.isArray(cp.cases) ? cp.cases : [];
    const cpNames = cpCases.map((item) => item.name).sort();
    const cpPaths = [...new Set(cpCases.map((item) => item.pathKind))].sort();
    const cpStyles = [...new Set(cpCases.map((item) => item.strokeStyle))].sort();
    const connectorPass = cp.ok === true && cp.mode === 'headless-edge' && /^Edg\/159\./.test(cp.browserProduct || '')
      && cp.caseCount >= 5 && cpCases.length === cp.caseCount && cpNames.includes('straight-edge') && cpNames.includes('dashed-bezier') && cpNames.includes('dotted-elbow') && cpNames.includes('bracket-elbow') && cpNames.includes('brush-bezier')
      && cpPaths.includes('straight') && cpPaths.includes('elbow') && cpPaths.includes('bezier')
      && cpStyles.includes('solid') && cpStyles.includes('dashed') && cpStyles.includes('dotted')
      && cpCases.every((item) => item.contentZeroChrome === true) && cpCases.filter((item) => item.targetKind === 'placement').every((item) => item.targetPlacementOk === true)
      && cp.focus && cp.focus.stillFocused === true && cp.focus.after && cp.focus.after.activeId === 'focus-probe' && cp.focus.after.start === 2 && cp.focus.after.end === 5
      && cp.chrome && cp.chrome.chromeOffenders === 0 && cp.chrome.forbiddenEls === 0 && cp.chrome.dialogs === 0 && cp.chrome.interactiveInContent === 0
      && cp.render && cp.render.cases === cp.caseCount && cp.render.contentSlots === cp.caseCount
      && Array.isArray(cp.rendered) && cp.rendered.length === cp.caseCount && Array.isArray(cp.contents) && cp.contents.length === cp.caseCount
      && cp.cleanup && cp.cleanup.browserExited === true && cp.cleanup.profileRemoved === true && cp.cleanup.fixtureServerClosed === true;
    connectorEvidence = { ok: connectorPass, browserProduct: cp.browserProduct, caseCount: cp.caseCount, names: cpNames, pathKinds: cpPaths, strokeStyles: cpStyles, focus: cp.focus, chrome: cp.chrome, render: cp.render, cleanup: cp.cleanup };
    checks.push(check('connector-primitive-e2e-evidence', connectorPass, connectorEvidence));
    if (benchmark && benchmark.gate) {
      const actions = benchmark.gate.actions || {};
      const recomputed = {};
      let samplesConsistent = true;
      for (const name of ['strokeStart', 'circleHitHighlight', 'idiomorphInPlace', 'scrollClear']) {
        const raw = benchmark.measurements && benchmark.measurements.samples && benchmark.measurements.samples[name];
        if (!Array.isArray(raw) || raw.length !== args.samples || raw.some((v) => !Number.isFinite(v) || v < 0)) { samplesConsistent = false; recomputed[name] = null; continue; }
        const sorted = [...raw].sort((a, b) => a - b);
        const p50 = round3(percentile(sorted, 0.5));
        const p95 = round3(percentile(sorted, 0.95));
        const max = round3(sorted[sorted.length - 1]);
        recomputed[name] = { count: raw.length, p50Ms: p50, p95Ms: p95, maxMs: max };
        if (actions[name].count !== raw.length || Math.abs(actions[name].p50Ms - p50) > 0.001
          || Math.abs(actions[name].p95Ms - p95) > 0.001 || Math.abs(actions[name].maxMs - max) > 0.001) samplesConsistent = false;
      }
      const actionPass = ['strokeStart', 'circleHitHighlight', 'idiomorphInPlace', 'scrollClear'].every((name) => actions[name]
        && actions[name].pass === true && actions[name].p95Ms <= EXPECTED_FRAME_BUDGET_MS[name]
        && actions[name].maxMs <= EXPECTED_MAX_BUDGET_MS
        && actions[name].budgetP95Ms === EXPECTED_FRAME_BUDGET_MS[name]
        && actions[name].budgetMaxMs === EXPECTED_MAX_BUDGET_MS);
      const framePass = samplesConsistent && actionPass && benchmark.gate.pass === true
        && benchmark.warmup && benchmark.warmup.samples === args.warmup
        && benchmark.samples && benchmark.samples.perAction === args.samples
        && benchmark.base === base && benchmark.head === head;
      checks.push(check('frame-budget-measurements', framePass, {
        base, head, samplesPerAction: args.samples, warmupExcluded: args.warmup,
        actions, recomputedFromRaw: recomputed, samplesConsistent,
        rawSampleCounts: benchmark.measurements ? Object.fromEntries(Object.entries(benchmark.measurements.samples || {}).map(([k, v]) => [k, Array.isArray(v) ? v.length : null])) : null,
      }));
      checks.push(check('local-first-zero-ghosts', benchmark.structural && benchmark.structural.pass === true
        && benchmark.structural.checks.scrollAllCleared === true && benchmark.structural.checks.scrollRemoved === true
        && benchmark.structural.checks.noRemoteResources === true && benchmark.structural.checks.idiomSameElement === true
        && benchmark.structural.checks.idiomSameTextNode === true, benchmark.structural));
    } else {
      checks.push(check('frame-budget-measurements', false, null));
      checks.push(check('local-first-zero-ghosts', false, null));
    }

    const browser = benchmark && benchmark.browser;
    const browserPass = !!browser && edgeVersionGate(browser.product || '') && browser.headless === true
      && e2e && e2e.browserVersion === browser.product;
    checks.push(check('real-edge-159-headless', browserPass, { benchmark: browser || null, e2eBrowserVersion: e2e && e2e.browserVersion }));
    const provenancePass = !!benchmark && benchmark.base === base && benchmark.head === head;
    checks.push(check('built-head-provenance', provenancePass, { base, head, branch }));

    const failed = checks.filter((c) => c.pass !== true).map((c) => c.name);
    const passed = failed.length === 0;
    const gateSummary = {
      protocol: GATE_PROTOCOL,
      pass: passed,
      generatedAt: new Date().toISOString(),
      repo: { branch, base, head },
      browser: { requested: args.browser || null, product: browser && browser.product, headless: browser && browser.headless,
        viewport: browser ? { width: browser.pageWidth, height: browser.pageHeight, dpr: browser.dpr } : null,
        e2eBrowserVersion: e2e && e2e.browserVersion },
      checks: Object.fromEntries(checks.map((c) => [c.name, c.pass === true])),
      evidence: Object.fromEntries(checks.map((c) => [c.name, c.evidence])),
      latency: benchmark && benchmark.gate ? benchmark.gate.actions : null,
      denseReflow: denseEvidence,
      loopbackBridge: { exportContract: loopbackExportEvidence, security: loopbackSecurityEvidence },
      hostBorderSampler: { exportContract: hostBorderExportEvidence, e2e: hostBorderEvidence },
      connectorPrimitive: { exportContract: connectorExportEvidence, e2e: connectorEvidence },
      dynamicReflow: e2e ? e2e.dynamicReflow : null,
      zeroResidual: e2e ? {
        ghostCount: sumAfterCounts(e2e.staleCleanup), residualNodes: e2e.staleCleanup.residualNodes,
        scrollAfter: e2e.staleCleanup.scroll.afterCount, blurAfter: e2e.staleCleanup.blur.after,
        visibilityAfter: e2e.staleCleanup.visibility.after, resizeAfter: e2e.staleCleanup.resize.after,
        contextSwitchAfter: e2e.staleCleanup.contextSwitch.after,
        zeroOcclusionOverlapArea: e2e.zeroOcclusion.overlapArea,
        zeroOcclusionTargetOverlapArea: e2e.zeroOcclusion.targetOverlapArea,
      } : null,
      artifacts: buildArtifacts,
      children: {
        benchmark: benchmarkChild ? { exit: benchmarkChild.status, durationMs: benchmarkChild.durationMs, stdoutSha256: sha256(Buffer.from(benchmarkChild.stdout, 'utf8')) } : null,
        e2e: e2eChild ? { exit: e2eChild.status, durationMs: e2eChild.durationMs, stdoutSha256: sha256(Buffer.from(e2eChild.stdout, 'utf8')) } : null,
        denseStress: denseStressChild ? { exit: denseStressChild.status, durationMs: denseStressChild.durationMs, stdoutSha256: sha256(Buffer.from(denseStressChild.stdout, 'utf8')) } : null,
        hostBorderSampler: hostBorderSamplerChild ? { exit: hostBorderSamplerChild.status, durationMs: hostBorderSamplerChild.durationMs, stdoutSha256: sha256(Buffer.from(hostBorderSamplerChild.stdout, 'utf8')) } : null,
        connectorPrimitive: connectorPrimitiveChild ? { exit: connectorPrimitiveChild.status, durationMs: connectorPrimitiveChild.durationMs, stdoutSha256: sha256(Buffer.from(connectorPrimitiveChild.stdout, 'utf8')) } : null,
      },
      failures: failed,
    };
    if (args.verbose) {
      console.log('benchmark tail: ' + excerpt(benchmarkChild && benchmarkChild.stderr) + excerpt(benchmarkChild && benchmarkChild.stdout));
      console.log('e2e tail: ' + excerpt(e2eChild && e2eChild.stderr) + excerpt(e2eChild && e2eChild.stdout));
    }
    console.log('cross-PR Web MV3 integration gate (' + GATE_PROTOCOL + ')');
    console.log('base=' + base + ' head=' + head);
    console.log('action                 n    p50 ms   p95 ms   max ms   p95/max budget   pass');
    const latencyRows = benchmark && benchmark.gate ? benchmark.gate.actions : null;
    for (const name of ['strokeStart', 'circleHitHighlight', 'idiomorphInPlace', 'scrollClear']) {
      const row = latencyRows ? latencyRows[name] : null;
      console.log((row ? name : name).padEnd(22) + ' ' + (row ? String(row.count).padStart(3) : '  -') + ' ' + (row ? String(row.p50Ms).padStart(8) : '       -') + ' ' + (row ? String(row.p95Ms).padStart(8) : '       -') + ' ' + (row ? String(row.maxMs).padStart(8) : '       -') + '   ' + (row ? row.budgetP95Ms + '/' + row.budgetMaxMs : '-') + '         ' + (row && row.pass ? 'PASS' : 'FAIL'));
    }
    console.log('zero-ghost-count=' + (e2e ? sumAfterCounts(e2e.staleCleanup) : 'n/a') + ' zero-occlusion-overlap-area=' + (e2e ? e2e.zeroOcclusion.overlapArea : 'n/a') +
      ' zero-occlusion-target-overlap-area=' + (e2e ? e2e.zeroOcclusion.targetOverlapArea : 'n/a'));
    if (denseStress && denseStress.planner) console.log('dense-reflow-stress: obstacles=' + denseStress.scene.obstacles + '->' + denseStress.scene.afterMutation + ' planner p50/p95/max=' + denseStress.planner.p50Ms + '/' + denseStress.planner.p95Ms + '/' + denseStress.planner.maxMs + 'ms candidatesEvaluated=' + denseStress.planner.candidatesEvaluated + ' burstA=' + JSON.stringify(denseStress.controller.burstA) + ' burstB=' + JSON.stringify(denseStress.controller.burstB));
    if (loopbackLifecycle && loopbackLifecycle.ok) console.log('loopback bridge lifecycle: ' + JSON.stringify({ host: loopbackLifecycle.host, port: loopbackLifecycle.port, address: loopbackLifecycle.url, listeningAfterStop: loopbackLifecycle.listeningAfterStop, activeConnectionsAfterStop: loopbackLifecycle.activeConnectionsAfterStop }));
    if (hostBorderEvidence) console.log('host-border-sampler: ' + JSON.stringify({ ok: hostBorderEvidence.ok, browserProduct: hostBorderEvidence.browserProduct, cases: hostBorderEvidence.cases, cleanup: hostBorderEvidence.cleanup }));
    if (connectorEvidence) console.log('connector-primitive: ' + JSON.stringify({ ok: connectorEvidence.ok, browserProduct: connectorEvidence.browserProduct, caseCount: connectorEvidence.caseCount, pathKinds: connectorEvidence.pathKinds, strokeStyles: connectorEvidence.strokeStyles, cleanup: connectorEvidence.cleanup }));
    for (const c of checks) console.log((c.pass ? 'PASS ' : 'FAIL ') + c.name);
    console.log('LOCAL_FIRST_FEEDBACK_GATE=' + (benchmark ? (benchmark.gate.pass ? 'PASS' : 'FAIL') : 'n/a'));
    console.log('MCP_PRIMITIVES=' + (mcp ? mcp.registered.join(',') : 'n/a'));
    console.log('WEB_MV3_CROSS_PR_GATE_RESULT=' + JSON.stringify(gateSummary));
    if (args.jsonOut) {
      const outPath = resolve(args.jsonOut);
      writeFileSync(outPath, JSON.stringify(gateSummary, null, 2) + '\n', 'utf8');
      console.log('json-out=' + outPath);
    }
    process.exitCode = passed ? 0 : 1;
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

main().catch((error) => {
  console.error('WEB_MV3_CROSS_PR_GATE_FAILED: ' + (error && error.stack ? error.stack : String(error)));
  process.exitCode = 1;
});
