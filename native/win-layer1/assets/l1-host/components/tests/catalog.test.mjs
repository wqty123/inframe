import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CatalogValidationError,
  COMPONENT_ACTION_EVENT,
  COMPONENT_ROOT_ATTRIBUTE,
  PATCH_KEY_ATTRIBUTE,
  createCatalog,
  createComponentAction,
  defineComponent,
  emitComponentAction,
  patchElement,
  schema,
  validateProps,
  validateValue,
} from '../catalog.mjs';
import { default as defaultCatalog, inlineMaskTextDefinition } from '../index.mjs';
import { createFakeDocument, allElements, allNodes, styleMap } from './test-dom.mjs';

const builtInTypes = ['anchored_note', 'comparison_pair', 'inline_mask_text', 'key_value_grid', 'metric_strip', 'step_walkthrough'];

test('catalog: registers all built-ins once and rejects duplicate component types', () => {
  assert.deepEqual(defaultCatalog.list().map((definition) => definition.type), builtInTypes);
  assert.throws(() => createCatalog([inlineMaskTextDefinition, inlineMaskTextDefinition]), /duplicate component type/);
  assert.equal(defaultCatalog.get('inline_mask_text').type, 'inline_mask_text');
  assert.equal(defaultCatalog.has('inline_mask_text'), true);
});

test('schema: validates required, optional, nested, bounds and unknown props with paths', () => {
  let result = defaultCatalog.validate('inline_mask_text', {});
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((issue) => issue.path === 'props.text' && /required/.test(issue.message)));

  result = defaultCatalog.validate('inline_mask_text', { text: 'ok', textAlign: 'middle' });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((issue) => issue.path === 'props.textAlign'));

  result = defaultCatalog.validate('inline_mask_text', { text: 'ok', bogusProp: true });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((issue) => issue.path === 'props.bogusProp'));

  result = defaultCatalog.validate('inline_mask_text', { text: 'ok', fontSize: 2 });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((issue) => issue.path === 'props.fontSize'));

  result = defaultCatalog.validate('inline_mask_text', { text: 'ok', backgroundColor: 'red; background-image:url(x)' });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((issue) => issue.path === 'props.backgroundColor'));

  result = defaultCatalog.validate('inline_mask_text', { text: 'ok', padding: [1, 2] });
  assert.equal(result.ok, false);

  result = defaultCatalog.validate('inline_mask_text', {
    text: 'ok', textAlign: 'center', backgroundColor: '#fff', textColor: 'rgba(0, 0, 0, .8)',
    padding: '8px 12px', lineHeight: 1.4, letterSpacing: 0.5, fontSize: 20,
    autoFit: true, borderRadius: 0, fontWeight: 600, ariaLabel: 'Replacement text',
  });
  assert.deepEqual(result, { ok: true, errors: [] });

  result = defaultCatalog.validate('step_walkthrough', { steps: [{ title: 'One' }], activeStep: 3 });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((issue) => issue.path === 'props.activeStep'));

  result = defaultCatalog.validate('definitely_missing_type', {});
  assert.equal(result.ok, false);
  assert.equal(result.errors[0].path, 'type');
});

test('schema: raw validateValue reports array item paths and union failures', () => {
  const arraySchema = schema.object({ items: schema.array(schema.number({ min: 1, max: 3 }), { minItems: 1 }) });
  const issues = validateValue({ items: [1, 4, 0] }, arraySchema, 'props');
  assert.ok(issues.some((issue) => issue.path === 'props.items[1]'));
  assert.ok(issues.some((issue) => issue.path === 'props.items[2]'));
  const unionIssues = validateValue('not-a-number', schema.union([schema.number(), schema.boolean()]), 'x');
  assert.equal(unionIssues.length, 1);
  assert.match(unionIssues[0].message, /allowed schema/);
  const direct = validateProps(inlineMaskTextDefinition, { text: 'ok' });
  assert.equal(direct.ok, true);
  assert.throws(() => defineComponent({ type: 'Bad Type', schema: schema.any(), render() {} }), /lowercase identifier/);
});

test('render + patchElement: streaming text updates mutate text in place and never replace nodes', () => {
  const document = createFakeDocument();
  const context = { document, surfaceId: 'surface-7' };
  const props = { text: 'Hel', fontSize: 20, backgroundColor: '#101820', textColor: '#ffffff' };
  const spec = { type: 'inline_mask_text', id: 'mask-1', props };
  const root = defaultCatalog.render(spec, context);
  const textNode = root.firstChild;
  assert.equal(textNode.nodeType, 3);
  assert.equal(textNode.nodeValue, 'Hel');
  assert.equal(root.getAttribute(COMPONENT_ROOT_ATTRIBUTE), 'inline_mask_text');
  assert.equal(root.getAttribute('data-l1-ui-id'), 'mask-1');
  assert.equal(root.getAttribute('data-l1-ui-surface'), 'surface-7');

  const originalStyle = root.getAttribute('style');
  for (const nextText of ['Hello', 'Hello world', 'Hello world, streaming safely']) {
    defaultCatalog.patch(root, { ...spec, props: { ...props, text: nextText } }, context);
    assert.equal(root.firstChild, textNode, 'text leaf identity is preserved across token updates');
    assert.equal(root.childNodes.length, 1);
    assert.equal(textNode.nodeValue, nextText);
    assert.equal(root.getAttribute('style'), originalStyle, 'unchanged style is not rewritten');
  }
});

test('render + patchElement: new bold mark appears without disabling the root/text identity; following tokens reuse the span', () => {
  const document = createFakeDocument();
  const context = { document, surfaceId: 'surface-8' };
  const spec = { type: 'inline_mask_text', props: { text: 'alpha beta', fontSize: 18 } };
  const root = defaultCatalog.render(spec, context);
  const plainText = root.firstChild;
  defaultCatalog.patch(root, { ...spec, props: { text: 'alpha **beta**', fontSize: 18 } }, context);
  assert.equal(root.firstChild, plainText, 'existing text leaf reused when rich marks arrive');
  assert.equal(plainText.nodeValue, 'alpha ');
  const bold = allElements(root).find((element) => element.getAttribute('class')?.includes('l1-ui-imt-bold'));
  assert.ok(bold);
  const boldText = bold.firstChild;
  assert.equal(bold.textContent, 'beta');
  assert.equal(allElements(root).filter((element) => element.tagName === 'SPAN').length, 1);

  defaultCatalog.patch(root, { ...spec, props: { text: 'alpha **beta gamma**', fontSize: 18 } }, context);
  const boldAfter = allElements(root).find((element) => element.getAttribute('class')?.includes('l1-ui-imt-bold'));
  assert.equal(boldAfter, bold, 'bold span identity survives token-by-token streaming');
  assert.equal(boldAfter.firstChild, boldText, 'bold text leaf identity survives token streaming');
  assert.equal(boldText.nodeValue, 'beta gamma');
  assert.equal(root.childNodes.length, 2);
});

test('patchElement: keyed children reorder without replacing them; unmatched text is removed', () => {
  const document = createFakeDocument();
  const oldRoot = document.createElement('div');
  const nextRoot = document.createElement('div');
  const make = (key, text, className) => {
    const node = document.createElement('span');
    node.setAttribute(PATCH_KEY_ATTRIBUTE, key);
    node.setAttribute('class', className);
    node.textContent = text;
    return node;
  };
  const oldA = make('a', 'A', 'old-class');
  const oldB = make('b', 'B', 'shared');
  oldRoot.appendChild(oldA); oldRoot.appendChild(oldB);
  const nextB = make('b', 'B2', 'shared');
  const nextA = make('a', 'A2', 'new-class');
  const nextC = make('c', 'C', 'new');
  nextRoot.appendChild(nextB); nextRoot.appendChild(nextA); nextRoot.appendChild(nextC);

  const result = patchElement(oldRoot, nextRoot);
  assert.equal(result, oldRoot);
  assert.deepEqual(oldRoot.childNodes.map((node) => node.getAttribute(PATCH_KEY_ATTRIBUTE)), ['b', 'a', 'c']);
  assert.equal(oldRoot.childNodes[0], oldB, 'keyed b kept its node identity');
  assert.equal(oldRoot.childNodes[1], oldA, 'keyed a kept its node identity');
  assert.equal(oldB.textContent, 'B2');
  assert.equal(oldA.getAttribute('class'), 'new-class');
  assert.equal(oldRoot.children.length, 3);
});

test('action boundary: unified detail and CustomEvent fallback use the same shape', () => {
  const document = createFakeDocument();
  const button = document.createElement('button');
  const detail = createComponentAction(
    { surfaceId: 's1', componentId: 'c1', componentType: 'metric_strip' },
    'metric.select',
    { index: 0, value: '42' },
  );
  assert.deepEqual(detail, {
    type: 'newtype.ui-action', version: 1, surfaceId: 's1', componentId: 'c1', componentType: 'metric_strip',
    action: 'metric.select', payload: { index: 0, value: '42' },
  });
  const seen = [];
  button.addEventListener(COMPONENT_ACTION_EVENT, (event) => seen.push(event.detail));
  emitComponentAction(button, { surfaceId: 's1', componentId: 'c1', componentType: 'metric_strip' }, 'metric.select', { index: 0 });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].type, 'newtype.ui-action');
  assert.equal(seen[0].componentId, 'c1');
  assert.throws(() => createComponentAction({}, 'not an action', null), /identifier/);

  let callbackDetail = null;
  const callback = (value) => { callbackDetail = value; };
  emitComponentAction(null, { surfaceId: 's', componentId: 'c', componentType: 'test', onAction: callback }, 'go', { ok: true });
  assert.equal(callbackDetail.action, 'go');
  assert.equal(callbackDetail.payload.ok, true);
});
