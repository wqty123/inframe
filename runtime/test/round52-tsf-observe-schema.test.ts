import assert from 'node:assert/strict';
import test from 'node:test';
import { NewtypeRuntime, createNewtypeMcpServer } from '../src/index.js';

// Round52: the merged Round50 `newtype.observe` optional diagnostics contract
// must stay strict without adding any fifth MCP primitive or touching the wire
// shape when TSF is healthy/idle (the field is absent).

function observeOutputSchema() {
  const runtime = new NewtypeRuntime();
  const server = createNewtypeMcpServer(runtime, {});
  return (server as any)._registeredTools['newtype.observe'].outputSchema;
}

function validObserve(tsfHost?: Record<string, unknown>) {
  return {
    ts: 100,
    rev: 7,
    viewMode: 'spotlight' as const,
    ...(tsfHost === undefined ? {} : { tsfHost }),
  };
}

test('round52: tsfHost is optional and healthy idle observe stays field-free', () => {
  const schema = observeOutputSchema();
  const idle = validObserve();
  const parsed = schema.safeParse(idle);
  assert.equal(parsed.success, true);
  if (parsed.success) {
    assert.equal('tsfHost' in parsed.data, false, 'idle healthy observe must not gain a tsfHost field');
    assert.equal(JSON.stringify(parsed.data).includes('tsfHost'), false);
  }
  // Absent field must not be required by the generated JSON schema either.
  const json = schema['~standard'].jsonSchema.output({ target: 'draft-2020-12' });
  assert.equal(json.required?.includes('tsfHost') ?? false, false);
  assert.deepEqual(
    Object.keys((createNewtypeMcpServer(new NewtypeRuntime(), {}) as any)._registeredTools),
    ['newtype.observe', 'newtype.paint', 'newtype.act', 'newtype.recall'],
    'Round52 must not change the four top-level MCP primitives',
  );
});

test('round52: complete valid tsfHost diagnostics parse and survive', () => {
  const schema = observeOutputSchema();
  const tsfHost = {
    routingActive: true,
    candidateVisible: true,
    candidateSeen: 2,
    commitSeen: 1,
    queueDrops: 0,
    keyConsumed: true,
    unavailableReason: 'callbacks: advise KeyEventSink E_INVALIDARG',
    keySinkDegradedReason: 'advise KeyEventSink: E_INVALIDARG',
  };
  const parsed = schema.safeParse(validObserve(tsfHost));
  assert.equal(parsed.success, true);
  if (parsed.success) {
    assert.deepEqual(parsed.data.tsfHost, tsfHost);
  }
  // The optional unhealthy-path string is also valid when all numeric fields are 0.
  const minimal = schema.safeParse(validObserve({ routingActive: false, candidateVisible: false }));
  assert.equal(minimal.success, true);
});

test('round52: negative counters, invalid values and extra fields are rejected strictly', () => {
  const schema = observeOutputSchema();
  for (const field of ['candidateSeen', 'commitSeen', 'queueDrops']) {
    const parsed = schema.safeParse(validObserve({
      routingActive: true,
      candidateVisible: false,
      [field]: -1,
    }));
    assert.equal(parsed.success, false, `${field} must reject negative values`);
  }
  assert.equal(schema.safeParse(validObserve({ routingActive: true, candidateVisible: false, candidateSeen: 1.5 })).success, false);
  assert.equal(schema.safeParse(validObserve({ routingActive: true, candidateVisible: false, candidateSeen: '2' })).success, false);
  assert.equal(
    schema.safeParse(validObserve({ routingActive: true, candidateVisible: false, unexpectedTsfField: true })).success,
    false,
    'tsfHost object must be .strict() and reject unknown fields',
  );
  assert.equal(
    schema.safeParse({ ...validObserve({ routingActive: true, candidateVisible: false }), unexpectedObserveField: true }).success,
    false,
    'observe envelope must stay .strict()',
  );
  assert.equal(schema.safeParse(validObserve({ candidateVisible: false })).success, false, 'routingActive is required when tsfHost is present');
  assert.equal(schema.safeParse(validObserve({ routingActive: true })).success, false, 'candidateVisible is required when tsfHost is present');
});
