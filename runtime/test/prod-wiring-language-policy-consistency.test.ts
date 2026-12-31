import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ConsistencyLens,
  NewtypeRuntime,
  LANGUAGE_POLICY_DEFAULT_EXCLUDES,
  UNIVERSAL_MCP_TOOL_NAMES,
  compileLanguagePolicyPrompt,
  normalizeGlobalLanguagePolicy,
  startNewtypeMcpHttpServer,
  type ClaimRecord,
} from '../src/index.js';

function claim(overrides: Partial<ClaimRecord> & Pick<ClaimRecord, 'claimId'>): ClaimRecord {
  return {
    hwnd: 7,
    bounds: { x: 10, y: 10, width: 120, height: 20 },
    subjectKey: 'invoice.total',
    normalizedText: '100',
    sourceRef: 'test:' + overrides.claimId,
    qpcTick: 1,
    ...overrides,
  };
}

async function postMcp(url: string, body: unknown): Promise<any> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  assert.equal(res.status, 200, text.slice(0, 200));
  const line = text.split('\n').find((item) => item.startsWith('data: '));
  return JSON.parse(line === undefined ? text : line.slice('data: '.length));
}

async function callTool(url: string, id: number, name: string, args: unknown): Promise<any> {
  const json = await postMcp(url, { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
  assert.equal(json.error, undefined, json.error === undefined ? '' : JSON.stringify(json.error).slice(0, 300));
  return json.result;
}

test('natural-language policy compiler parses EN/JA/ZH targets deterministically and always carries the default exclusions', () => {
  const cases: Array<[string, string, string]> = [
    ['Translate all interface text into Japanese; never translate code, terminals, passwords or formulas.', 'ja', 'ja'],
    ['把界面文字翻译成繁体中文，代码、终端、密码和公式都不要翻译', 'zh', 'zh-TW'],
    ['请把所有文字翻译成简体中文', 'zh', 'zh-CN'],
    ['英語から日本語に翻訳して', 'ja', 'ja'],
    ['Use English for all labels now', 'en', 'en'],
  ];
  for (const [prompt, targetLanguage, targetLocale] of cases) {
    const input = compileLanguagePolicyPrompt(prompt);
    assert.ok(input, prompt);
    assert.equal(input?.enabled, true);
    assert.deepEqual([...(input?.exclude ?? [])], [...LANGUAGE_POLICY_DEFAULT_EXCLUDES]);
    const policy = normalizeGlobalLanguagePolicy(input);
    assert.equal(policy?.targetLanguage, targetLanguage, prompt);
    assert.equal(policy?.targetLocale, targetLocale, prompt);
    for (const kind of ['code_block', 'terminal', 'password_field', 'math_formula', 'editable_input', 'ide_editor']) {
      assert.equal(policy?.exclude.includes(kind as never), true, prompt + ' ' + kind);
    }
  }
  assert.equal(compileLanguagePolicyPrompt('hello world'), null);
  assert.equal(compileLanguagePolicyPrompt('translate to French please'), null);
  assert.equal(compileLanguagePolicyPrompt(''), null);
  assert.equal(compileLanguagePolicyPrompt('   '), null);
  assert.equal(compileLanguagePolicyPrompt(null as never), null);
  assert.equal(compileLanguagePolicyPrompt(42 as never), null);
});

test('runtime defaults to a consistency lens and its string/prompt language policy is applied across observe and paint', async () => {
  const runtime = new NewtypeRuntime({
    permissionMode: 'full_access',
    languagePolicy: 'Translate all interface text to Japanese; never translate code, terminals, passwords or formulas.',
  });
  assert.ok(runtime.consistencyLens instanceof ConsistencyLens, 'consistency lens is wired by default');
  await runtime.start();
  try {
    const policy = runtime.getLanguagePolicy();
    assert.equal(policy?.enabled, true);
    assert.equal(policy?.targetLanguage, 'ja');
    assert.equal(policy?.targetLocale, 'ja');
    assert.deepEqual([...policy!.exclude].sort(), [...LANGUAGE_POLICY_DEFAULT_EXCLUDES].sort());

    const candidates = [
      { id: 'text', kind: 'uia.text', label: 'Hello', box: { x: 0, y: 0, width: 100, height: 20 } },
      { id: 'code', kind: 'uia.text', label: 'const x = 1', box: { x: 0, y: 20, width: 100, height: 20 }, surfaceKind: 'code_block' },
      { id: 'terminal', kind: 'uia.text', label: '> ls', box: { x: 0, y: 40, width: 100, height: 20 }, surfaceKind: 'terminal' },
      { id: 'password', kind: 'uia.password', label: '••••', box: { x: 0, y: 60, width: 100, height: 20 } },
      { id: 'formula', kind: 'uia.text', label: 'E=mc^2', box: { x: 0, y: 80, width: 100, height: 20 }, surfaceKind: 'math_formula' },
      { id: 'mystery', kind: 'uia.text', label: '?', box: { x: 0, y: 100, width: 100, height: 20 }, surfaceKind: 'mystery_surface' },
    ];
    const viewed = runtime.observe({ candidates }, 1_000);
    const observedPolicy = viewed.spotlight?.languagePolicy;
    assert.ok(observedPolicy);
    assert.equal(observedPolicy?.targetLanguage, 'ja');
    assert.equal(observedPolicy?.targetLocale, 'ja');
    assert.equal(observedPolicy?.candidateCount, 6);
    assert.equal(observedPolicy?.applicableCount, 1);
    assert.equal(observedPolicy?.excludedCount, 4);
    assert.equal(observedPolicy?.unknownCount, 1);
    const decisions = new Map(observedPolicy?.decisions.map((item) => [item.candidateId, item]));
    assert.equal(decisions.get('text')?.apply, true);
    for (const id of ['code', 'terminal', 'password', 'formula']) {
      assert.equal(decisions.get(id)?.apply, false, id + ' must be excluded');
      assert.equal(decisions.get(id)?.reason, 'excluded', id);
    }
    assert.equal(decisions.get('mystery')?.reason, 'unknown_surface');
    assert.equal(viewed.spotlight?.consistency, undefined, 'no consistency claims -> no extra field');

    runtime.paint({
      op: 'upsert', id: 'plain-text', rect: { x: 1, y: 1, width: 100, height: 30 }, kind: 'text', content: 'Hello',
      semantics: { role: 'annotation', parameters: {} },
    }, 1_000);
    const plain = runtime.overlay.get('plain-text');
    assert.equal(plain?.semantics?.parameters?.targetLocale, 'ja-JP');
    assert.equal(plain?.semantics?.parameters?.remapLocale, 'ja-JP');

    for (const surfaceKind of ['code_block', 'terminal', 'password_field', 'math_formula', 'editable_input']) {
      const id = 'excluded-' + surfaceKind;
      runtime.paint({
        op: 'upsert', id, rect: { x: 1, y: 40, width: 100, height: 30 }, kind: 'text', content: 'Do not translate',
        semantics: { role: 'annotation', parameters: { surfaceKind, targetLocale: 'ja-JP', remapLocale: 'ja-JP' } },
      }, 1_000);
      const parameters = runtime.overlay.get(id)?.semantics?.parameters ?? {};
      assert.equal(parameters.targetLocale, undefined, surfaceKind + ' locale metadata is stripped fail-closed');
      assert.equal(parameters.remapLocale, undefined, surfaceKind);
      assert.equal(parameters.surfaceKind, surfaceKind);
    }

    // Switching the target locale via natural language updates both observe and later paints.
    const switched = runtime.setLanguagePolicyFromPrompt('把界面文字翻译成繁体中文');
    assert.equal(switched?.targetLocale, 'zh-TW');
    assert.equal(runtime.observe({ candidates: [candidates[0]!] }, 1_001).spotlight?.languagePolicy?.targetLocale, 'zh-TW');
    runtime.paint({ op: 'upsert', id: 'tw-text', rect: { x: 1, y: 80, width: 100, height: 30 }, kind: 'text', content: 'Hello' }, 1_001);
    assert.equal(runtime.overlay.get('tw-text')?.semantics?.parameters?.targetLocale, 'zh-TW');

    // Clearing the policy turns the production gates off again without leaving stale metadata.
    runtime.setLanguagePolicy(null);
    assert.equal(runtime.getLanguagePolicy(), null);
    assert.equal(runtime.observe({}, 1_002).spotlight?.languagePolicy, undefined);
    runtime.paint({ op: 'upsert', id: 'after-clear', rect: { x: 1, y: 120, width: 100, height: 30 }, kind: 'text', content: 'Hello' }, 1_002);
    assert.equal(runtime.overlay.get('after-clear')?.semantics?.parameters?.targetLocale, undefined);
  } finally {
    await runtime.stop();
  }
});

test('disabled language policy stays inert and the default consistency lens passes conflicts plus annotation ops through observe', async () => {
  const disabled = new NewtypeRuntime({ languagePolicy: { targetLanguage: 'ja' } });
  await disabled.start();
  try {
    assert.equal(disabled.getLanguagePolicy()?.enabled, false);
    assert.equal(disabled.observe({ candidates: [{ id: 't', kind: 'uia.text', label: 'Hi', box: { x: 0, y: 0, width: 20, height: 20 } }] }, 1_000).spotlight?.languagePolicy, undefined);
    disabled.paint({ op: 'upsert', id: 'inert', rect: { x: 0, y: 0, width: 50, height: 20 }, kind: 'text', content: 'Hi' }, 1_000);
    assert.equal(disabled.overlay.get('inert')?.semantics?.parameters?.targetLocale, undefined);
  } finally {
    await disabled.stop();
  }

  const runtime = new NewtypeRuntime();
  await runtime.start();
  try {
    const lens = runtime.consistencyLens;
    assert.ok(lens instanceof ConsistencyLens);
    assert.equal(runtime.observe({}, 1_000).spotlight?.consistency, undefined, 'empty lens adds no idle field');
    lens.addClaim(claim({ claimId: 'a', numericValue: 10, normalizedText: '10', qpcTick: 1 }));
    lens.addClaim(claim({ claimId: 'b', numericValue: 20, normalizedText: '20', qpcTick: 2 }));
    assert.equal(lens.validate().length, 1);
    const viewed = runtime.observe({}, 1_001);
    const consistency = viewed.spotlight?.consistency;
    assert.ok(consistency, 'conflicts pass through the default observe spotlight');
    assert.equal(consistency?.conflictCount, 1);
    assert.equal(consistency?.conflicts[0]?.kind, 'numeric-deviation');
    assert.deepEqual(consistency?.conflicts[0]?.claimIds, ['a', 'b']);
    assert.match(consistency?.conflicts[0]?.message ?? '', /Numeric deviation/);
    assert.ok((consistency?.annotations.length ?? 0) > 0, 'conflict annotations are emitted as PaintUpsertOps');
    assert.equal(consistency?.annotations.some((op) => op.op === 'upsert' && op.id.startsWith('consistency:underline:')), true);
    assert.equal(consistency?.annotations.some((op) => op.op === 'upsert' && op.semantics?.parameters?.hoverEvidence !== undefined), true);
    assert.ok(JSON.stringify(consistency).length < 20_000, 'observation metadata is bounded');

    // Resolving the conflicting value removes the field on the next observe.
    lens.addClaim(claim({ claimId: 'b', numericValue: 10, normalizedText: '10', qpcTick: 3 }));
    assert.equal(runtime.observe({}, 1_002).spotlight?.consistency, undefined);
    const off = new NewtypeRuntime({ consistencyLens: false });
    assert.equal(off.consistencyLens, null, 'explicit false remains an opt-out');
  } finally {
    await runtime.stop();
  }
});

test('MCP exposes exactly four primitives with unchanged input schemas and carries policy/consistency metadata through spotlight', async () => {
  const runtime = new NewtypeRuntime({
    permissionMode: 'full_access',
    languagePolicy: 'Translate UI text to Japanese; do not translate code, terminal or passwords.',
  });
  runtime.consistencyLens!.addClaim(claim({ claimId: 'mcp-a', numericValue: 10, normalizedText: '10' }));
  runtime.consistencyLens!.addClaim(claim({ claimId: 'mcp-b', numericValue: 20, normalizedText: '20' }));
  const handle = await startNewtypeMcpHttpServer(runtime);
  try {
    const list = await postMcp(handle.url, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    const tools = list.result.tools as Array<{ name: string; inputSchema: { properties?: Record<string, unknown>; required?: string[] } }>;
    assert.deepEqual(tools.map((tool) => tool.name), [...UNIVERSAL_MCP_TOOL_NAMES]);
    assert.equal(tools.length, 4);
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    assert.deepEqual(byName.get('newtype.paint')?.inputSchema.required, ['op']);
    for (const name of ['newtype.observe', 'newtype.act', 'newtype.recall']) {
      assert.equal(byName.get(name)?.inputSchema.required, undefined, name + ' keeps no new required fields');
    }
    assert.ok(byName.get('newtype.observe')?.inputSchema.properties?.sinceRev !== undefined);
    assert.ok(byName.get('newtype.observe')?.inputSchema.properties?.tokenBudget !== undefined);
    assert.ok(byName.get('newtype.act')?.inputSchema.properties?.pipeline !== undefined);
    assert.ok(byName.get('newtype.recall')?.inputSchema.properties?.limit !== undefined);
    for (const tool of tools) {
      const properties = tool.inputSchema.properties ?? {};
      assert.equal('languagePolicy' in properties, false, 'no new policy input on ' + tool.name);
      assert.equal('consistencyLens' in properties, false, 'no new consistency input on ' + tool.name);
    }

    const observed = await callTool(handle.url, 2, 'newtype.observe', {});
    assert.equal(observed.isError, undefined, 'output schema validation accepts policy/consistency inside spotlight');
    const structured = observed.structuredContent;
    assert.equal(structured.spotlight.languagePolicy.targetLanguage, 'ja');
    assert.equal(structured.spotlight.consistency.conflictCount, 1);
    assert.ok(structured.spotlight.consistency.annotations.length > 0);

    const painted = await callTool(handle.url, 3, 'newtype.paint', {
      op: {
        op: 'upsert', id: 'mcp-plain', rect: { x: 1, y: 1, width: 100, height: 30 }, kind: 'text', content: 'Hello',
        semantics: { role: 'annotation', parameters: {} },
      },
    });
    assert.equal(painted.isError, undefined);
    assert.equal(runtime.overlay.get('mcp-plain')?.semantics?.parameters?.targetLocale, 'ja-JP');
    const excluded = await callTool(handle.url, 4, 'newtype.paint', {
      op: {
        op: 'upsert', id: 'mcp-code', rect: { x: 1, y: 40, width: 100, height: 30 }, kind: 'text', content: 'let x = 1',
        semantics: { role: 'annotation', parameters: { surfaceKind: 'code_block', targetLocale: 'ja-JP' } },
      },
    });
    assert.equal(excluded.isError, undefined);
    assert.equal(runtime.overlay.get('mcp-code')?.semantics?.parameters?.targetLocale, undefined);
  } finally {
    await handle.close();
  }
});
