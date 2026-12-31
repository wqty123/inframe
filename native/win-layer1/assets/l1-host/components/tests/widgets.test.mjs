import assert from 'node:assert/strict';
import test from 'node:test';
import { default as defaultCatalog } from '../index.mjs';
import { allElements, createFakeDocument, findByAttr, findByPart } from './test-dom.mjs';

function mountActions(document, surfaceId = 'surface-widgets') {
  const actions = [];
  return { actions, context: { document, surfaceId, onAction: (detail) => actions.push(detail) } };
}

function assertActionEnvelope(detail, { surfaceId, componentId, componentType, action }) {
  assert.equal(detail.type, 'newtype.ui-action');
  assert.equal(detail.version, 1);
  assert.equal(detail.surfaceId, surfaceId);
  assert.equal(detail.componentId, componentId);
  assert.equal(detail.componentType, componentType);
  assert.equal(detail.action, action);
  assert.equal(Object.isFrozen(detail), true);
}

test('widgets: all six universal catalog definitions exist with structured schemas', () => {
  assert.deepEqual(defaultCatalog.list().map((definition) => definition.type), [
    'anchored_note', 'comparison_pair', 'inline_mask_text', 'key_value_grid', 'metric_strip', 'step_walkthrough',
  ]);
  for (const type of ['metric_strip', 'step_walkthrough', 'comparison_pair', 'key_value_grid', 'anchored_note']) {
    assert.equal(defaultCatalog.get(type).type, type);
    assert.equal(defaultCatalog.validate(type, {}).ok, false, type + ' should require its content fields');
  }
});

test('metric_strip: emits metric.select and updates its handler/payload in place after a patch', () => {
  const document = createFakeDocument();
  const { actions, context } = mountActions(document, 's-metrics');
  const spec = {
    type: 'metric_strip', id: 'metrics-1',
    props: {
      title: 'Signal monitor',
      metrics: [
        { label: 'Latency', value: '42 ms', detail: 'p95', trend: 'down', tone: 'positive' },
        { label: 'Coverage', value: '80%' },
      ],
    },
  };
  const root = defaultCatalog.render(spec, context);
  assert.equal(root.getAttribute('data-l1-ui-component'), 'metric_strip');
  const cards = findByPart(root, 'metric');
  assert.equal(cards.length, 2);
  assert.match(root.textContent, /Signal monitor/);
  assert.match(cards[0].textContent, /Latency/);
  assert.equal(cards[0].getAttribute('data-ui-action'), 'metric.select');
  assert.equal(cards[0].getAttribute('aria-label'), 'Latency: 42 ms, p95');

  const oldCard = cards[0];
  cards[1].click();
  assert.equal(actions.length, 1);
  assertActionEnvelope(actions[0], { surfaceId: 's-metrics', componentId: 'metrics-1', componentType: 'metric_strip', action: 'metric.select' });
  assert.deepEqual(actions[0].payload, { index: 1, id: null, label: 'Coverage', value: '80%' });

  defaultCatalog.patch(root, {
    ...spec,
    props: { title: 'Signal monitor', metrics: [
      { id: 'lat', label: 'Latency (refreshed)', value: '7 ms', tone: 'accent' },
      { label: 'Coverage', value: '81%' },
    ] },
  }, context);
  const patchedCards = findByPart(root, 'metric');
  assert.equal(patchedCards[0], oldCard, 'metric card DOM node identity is preserved through upsert');
  assert.match(patchedCards[0].textContent, /Latency \(refreshed\)/);
  patchedCards[0].click();
  assert.equal(actions.length, 2);
  assert.equal(actions[1].payload.label, 'Latency (refreshed)', 'patched button handler uses new props');
  assert.equal(actions[1].payload.value, '7 ms');
});

test('step_walkthrough: step body/aria-current update and next/back emit step.change', () => {
  const document = createFakeDocument();
  const { actions, context } = mountActions(document, 's-steps');
  const spec = {
    type: 'step_walkthrough', id: 'steps-1',
    props: {
      title: 'Migration walkthrough',
      steps: [
        { title: 'Choose', body: 'Pick a surface.' },
        { title: 'Design', body: 'Set structured props.', detail: 'No HTML.' },
        { title: 'Ship', body: 'Open the pull request.' },
      ],
      activeStep: 0,
    },
  };
  const root = defaultCatalog.render(spec, context);
  const stepButtons = findByPart(root, 'step');
  assert.equal(stepButtons.length, 3);
  assert.equal(stepButtons[0].getAttribute('aria-current'), 'step');
  assert.equal(stepButtons[1].getAttribute('aria-current'), null);
  assert.equal(findByPart(root, 'step-body').length, 1);
  assert.match(root.textContent, /1 \/ 3/);
  const next = findByPart(root, 'step-next')[0];
  const back = findByPart(root, 'step-back')[0];
  assert.equal(back.hasAttribute('disabled'), true);
  assert.equal(next.hasAttribute('disabled'), false);
  next.click();
  assert.equal(actions.length, 1);
  assertActionEnvelope(actions[0], { surfaceId: 's-steps', componentId: 'steps-1', componentType: 'step_walkthrough', action: 'step.change' });
  assert.deepEqual(actions[0].payload, { from: 0, to: 1, index: 1, title: 'Design' });

  defaultCatalog.patch(root, { ...spec, props: { ...spec.props, activeStep: 1 } }, context);
  const stepButtonsAfter = findByPart(root, 'step');
  assert.equal(stepButtonsAfter[1].getAttribute('aria-current'), 'step');
  assert.match(root.textContent, /2 \/ 3/);
  assert.equal(findByPart(root, 'step-next')[0], next, 'navigation button node identity survives active-step patch');
  findByPart(root, 'step-next')[0].click();
  assert.equal(actions.length, 2);
  assert.equal(actions[1].payload.from, 1);
  assert.equal(actions[1].payload.to, 2);
  assert.equal(findByPart(root, 'step-back')[0], back);
});

test('comparison_pair: renders both sides and emits compare.select for the clicked side', () => {
  const document = createFakeDocument();
  const { actions, context } = mountActions(document, 's-compare');
  const root = defaultCatalog.render({
    type: 'comparison_pair', id: 'compare-1',
    props: {
      title: 'Two approaches',
      preferred: 'right',
      left: { title: 'Option A', summary: 'Local first', points: ['Fast', 'Simple'] },
      right: { title: 'Option B', summary: 'Service backed', points: ['Elastic'], actionLabel: 'Choose B' },
    },
  }, context);
  const buttons = findByPart(root, 'compare-select');
  assert.equal(buttons.length, 2);
  assert.equal(root.textContent.includes('Option A'), true);
  assert.equal(root.textContent.includes('Elastic'), true);
  assert.equal(allElements(root).filter((node) => node.tagName === 'ARTICLE')[1].getAttribute('data-ui-preferred'), 'true');
  buttons[0].click();
  assert.equal(actions.length, 1);
  assertActionEnvelope(actions[0], { surfaceId: 's-compare', componentId: 'compare-1', componentType: 'comparison_pair', action: 'compare.select' });
  assert.deepEqual(actions[0].payload, { side: 'left', index: 0, title: 'Option A', preferred: false });
  buttons[1].click();
  assert.equal(actions[1].payload.side, 'right');
  assert.equal(actions[1].payload.preferred, true);
});

test('key_value_grid: column setting is exposed and each row emits kv.select', () => {
  const document = createFakeDocument();
  const { actions, context } = mountActions(document, 's-kv');
  const root = defaultCatalog.render({
    type: 'key_value_grid', id: 'kv-1',
    props: { title: 'Metadata', columns: 3, rows: [
      { key: 'Path', value: '/docs/report.pdf' },
      { id: 'renderer', key: 'Renderer', value: 'WebView2' },
    ] },
  }, context);
  const grid = allElements(root).find((node) => node.getAttribute('class') === 'l1-ui-kv-grid');
  assert.equal(grid.getAttribute('data-ui-columns'), '3');
  const rows = findByPart(root, 'kv-row');
  assert.equal(rows.length, 2);
  rows[1].click();
  assert.equal(actions.length, 1);
  assertActionEnvelope(actions[0], { surfaceId: 's-kv', componentId: 'kv-1', componentType: 'key_value_grid', action: 'kv.select' });
  assert.deepEqual(actions[0].payload, { index: 1, id: 'renderer', key: 'Renderer', value: 'WebView2' });
});

test('anchored_note: anchor/tone content and action buttons emit note.action', () => {
  const document = createFakeDocument();
  const { actions, context } = mountActions(document, 's-note');
  const spec = {
    type: 'anchored_note', id: 'note-1',
    props: {
      title: 'Citation caveat', body: 'The figure is from a different edition.',
      anchorLabel: 'report.pdf · page 3', tone: 'warning',
      actions: [{ id: 'open', label: 'Open source', kind: 'primary' }, { id: 'dismiss', label: 'Dismiss' }],
    },
  };
  const root = defaultCatalog.render(spec, context);
  assert.equal(root.getAttribute('data-ui-tone'), 'warning');
  assert.match(root.textContent, /report\.pdf/);
  assert.match(root.textContent, /Citation caveat/);
  const buttons = findByPart(root, 'note-action');
  assert.equal(buttons.length, 2);
  buttons[0].click();
  assert.equal(actions.length, 1);
  assertActionEnvelope(actions[0], { surfaceId: 's-note', componentId: 'note-1', componentType: 'anchored_note', action: 'note.action' });
  assert.deepEqual(actions[0].payload, { id: 'open', label: 'Open source', tone: 'warning', anchorLabel: 'report.pdf · page 3' });

  defaultCatalog.patch(root, { ...spec, props: { ...spec.props, actions: [{ id: 'ack', label: 'Acknowledge' }] } }, context);
  const patched = findByPart(root, 'note-action');
  assert.equal(patched.length, 1);
  assert.equal(patched[0], buttons[0], 'reused first action button node');
  patched[0].click();
  assert.equal(actions[1].payload.id, 'ack');
});
