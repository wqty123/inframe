import assert from 'node:assert/strict';
import test from 'node:test';
import { default as defaultCatalog, inlineMaskTextDefinition, parseInlineMaskText } from '../index.mjs';
import { fitInlineMaskText, inlineMaskTextStyleString } from '../inline_mask_text.mjs';
import { createFakeDocument, allElements, styleMap } from './test-dom.mjs';

test('inline_mask_text: explicit layout/styles are applied verbatim as sharp borderless ink', () => {
  const document = createFakeDocument();
  const spec = {
    type: 'inline_mask_text',
    props: {
      text: 'Replace this sentence', backgroundColor: '#f7f1de', textColor: '#111827',
      padding: 12, lineHeight: 1.15, letterSpacing: 0.4, textAlign: 'justify', fontSize: 22,
      borderRadius: 0, autoFit: false, fontWeight: 600, ariaLabel: 'Printed sentence replacement',
    },
  };
  const root = defaultCatalog.render(spec, { document, surfaceId: 'doc-surface' });
  const css = styleMap(root);
  assert.equal(css['background-color'], '#f7f1de');
  assert.equal(css['color'], '#111827');
  assert.equal(css['padding'], '12px');
  assert.equal(css['line-height'], '1.15');
  assert.equal(css['letter-spacing'], '0.4px');
  assert.equal(css['text-align'], 'justify');
  assert.equal(css['font-size'], '22px');
  assert.equal(css['border-radius'], '0px');
  assert.equal(css['border'], '0');
  assert.equal(css['box-shadow'], 'none');
  assert.equal(css['font-weight'], '600');
  assert.equal(root.getAttribute('aria-label'), 'Printed sentence replacement');
  assert.match(root.getAttribute('class'), /l1-ui-imt/);
  assert.equal(root.textContent, 'Replace this sentence');
  // The explicit style builder is importable for host-side hot style updates.
  assert.match(inlineMaskTextStyleString(spec.props), /font-size: 22px/);
});

test('inline_mask_text: defaults are sharp (zero radius, no border/shadow), padding accepts safe shorthand strings', () => {
  const document = createFakeDocument();
  const root = defaultCatalog.render({ type: 'inline_mask_text', props: { text: 'ink', padding: '6px 14px' } }, { document });
  const css = styleMap(root);
  assert.equal(css['border-radius'], '0px');
  assert.equal(css['border'], '0');
  assert.equal(css['box-shadow'], 'none');
  assert.equal(css['background-color'], 'transparent');
  assert.equal(css['padding'], '6px 14px');
  assert.equal(css['text-align'], 'left');
  assert.equal(root.getAttribute('style').includes('height: 100%'), true);
});

test('inline_mask_text: safe inline rich text parsing emits italic/bold/sub/sup spans only', () => {
  const runs = parseInlineMaskText('Normal *italic* **bold** H~2~O x^2^');
  assert.ok(runs.some((run) => run.text === 'italic' && run.italic));
  assert.ok(runs.some((run) => run.text === 'bold' && run.bold));
  assert.ok(runs.some((run) => run.text === '2' && run.sub));
  assert.ok(runs.some((run) => run.text === '2' && run.sup));
  assert.equal(runs.some((run) => run.text.includes('*') || run.text.includes('~')), false);
  assert.deepEqual(parseInlineMaskText('literal \\*star\\* and 2 * 3'), [{ text: 'literal *star* and 2 * 3', bold: false, italic: false, sub: false, sup: false }]);

  const document = createFakeDocument();
  const root = defaultCatalog.render({ type: 'inline_mask_text', props: { text: 'Normal *italic* **bold** H~2~O x^2^' } }, { document });
  const spans = allElements(root).filter((node) => node.tagName === 'SPAN');
  const classes = spans.flatMap((node) => node.getAttribute('class').split(' '));
  assert.ok(classes.includes('l1-ui-imt-italic'));
  assert.ok(classes.includes('l1-ui-imt-bold'));
  assert.ok(classes.includes('l1-ui-imt-sub'));
  assert.ok(classes.includes('l1-ui-imt-sup'));
  assert.equal(spans.every((node) => node.nodeType === 1 && node.tagName === 'SPAN'), true);
});

test('inline_mask_text: hostile HTML is escaped as text and never creates script/img/onerror nodes', () => {
  const document = createFakeDocument();
  const hostile = '<img src=x onerror=alert(1)><script>alert(1)</script> **<b onmouseover=alert(2)>bold</b>**';
  const root = defaultCatalog.render({ type: 'inline_mask_text', props: { text: hostile } }, { document });
  const tags = allElements(root).map((node) => node.tagName);
  assert.equal(tags.includes('IMG'), false);
  assert.equal(tags.includes('SCRIPT'), false);
  assert.equal(tags.includes('B'), false);
  assert.equal(tags.every((tag) => tag === 'SPAN'), true);
  assert.equal(root.textContent, '<img src=x onerror=alert(1)><script>alert(1)</script> <b onmouseover=alert(2)>bold</b>');
  for (const node of allElements(root)) {
    assert.equal(node.getAttributeNames().every((name) => name === 'class' || name === 'role' || name === 'aria-label'), true);
  }
});

test('inline_mask_text: autoFit shrinks to fit without replacing root or text nodes, then stops at min', () => {
  const document = createFakeDocument();
  const spec = { type: 'inline_mask_text', props: { text: 'Fit this caption', fontSize: 30, autoFit: true } };
  const root = defaultCatalog.render(spec, { document });
  const textNode = root.firstChild;
  const shrunk = fitInlineMaskText(root, spec.props, {
    measure: (_element, size) => ({ clientWidth: 200, clientHeight: 120, scrollWidth: 8 * size, scrollHeight: size }),
  });
  assert.equal(shrunk, 25);
  assert.equal(styleMap(root)['font-size'], '25px');
  assert.equal(root.firstChild, textNode, 'autoFit never recreates the text leaf');
  assert.equal(fitInlineMaskText(root, { text: 'always too wide', fontSize: 28, autoFit: true }, {
    measure: () => ({ clientWidth: 50, clientHeight: 50, scrollWidth: 999, scrollHeight: 999 }),
  }), 8);
  assert.equal(styleMap(root)['font-size'], '8px', 'autoFit stops at the minimum font size');
  assert.equal(fitInlineMaskText(root, { text: 'fixed', fontSize: 21, autoFit: false }), 21);
  assert.equal(styleMap(root)['font-size'], '21px');
  assert.equal(inlineMaskTextDefinition.type, 'inline_mask_text');
});
