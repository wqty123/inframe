import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const HOST = path.join(ROOT, 'assets', 'l1-host');
const JS_PATH = path.join(HOST, 'host.js');
const CSS_PATH = path.join(HOST, 'host.css');
const PROTOCOL_PATH = path.join(HOST, 'protocol.md');
const checks = {};
const details = {};
const failed = [];
function check(name, ok, detail) {
  checks[name] = Boolean(ok);
  if (!ok) {
    failed.push(name);
    if (detail !== undefined) details[name] = String(detail).slice(0, 500);
  }
}
function finish() {
  const output = { pass: failed.length === 0, failed, checks, details };
  process.stdout.write(JSON.stringify(output, null, 2) + '\n');
  process.exitCode = failed.length === 0 ? 0 : 1;
}

const filesOk = [JS_PATH, CSS_PATH, PROTOCOL_PATH].every((file) => existsSync(file));
check('required_files_exist', filesOk);
if (!filesOk) { finish(); } else {
  const js = readFileSync(JS_PATH, 'utf8');
  const css = readFileSync(CSS_PATH, 'utf8');
  const protocol = readFileSync(PROTOCOL_PATH, 'utf8');

  checks.protocol_6_1_contract = ['table_edit', 'overlayId', 'editId', 'cell.value', 'previousValue', '4096', 'CRLF', 'nextRev'].every((token) => protocol.includes(token));
  if (!checks.protocol_6_1_contract) failed.push('protocol_6_1_contract');

  const pureStart = js.indexOf('// <l1-table-edit-pure>');
  const pureEndMarker = '// </l1-table-edit-pure>';
  const pureEnd = js.indexOf(pureEndMarker, pureStart);
  const pure = pureStart >= 0 && pureEnd > pureStart ? js.slice(pureStart, pureEnd + pureEndMarker.length) : '';
  check('table_edit_pure_block_present', pure.length > 0 && [
    'function buildTableEditPayload(',
    'function evaluateTableEditCommit(',
    'function tableEditCommitFingerprint(',
    'function resolveTableEditCancel(',
    'function normalizeTableEditValue(',
    'TABLE_EDIT_DEDUPE_WINDOW_MS',
  ].every((token) => pure.includes(token)));

  const wiringTokens = [
    'evaluateTableEditCommit({',
    'resolveTableEditCancel(editingBase)',
    'td.addEventListener(\'blur\'',
    'td.addEventListener(\'focus\'',
    'td.addEventListener(\'compositionstart\'',
    'td.addEventListener(\'compositionend\'',
    'event.isComposing',
    "event.key === 'Enter'",
    "event.key === 'Escape'",
    "td.dataset.editState = 'editing'",
    "td.dataset.editState = 'invalid'",
    "td.setAttribute('aria-invalid', 'true')",
    'delete td.dataset.editState',
    'spec.editable',
    "sendUiEvent(component.id, 'table_edit'",
  ];
  check('table_edit_static_wiring', wiringTokens.every((token) => js.includes(token)));
  check('table_edit_single_emit_path', (js.match(/sendUiEvent\(component\.id, 'table_edit'/g) || []).length === 1, 'exactly one table_edit emit site');
  check('table_edit_cell_text_xss_safe', !js.includes('td.innerHTML') && js.includes('td.textContent = initialValue') && js.includes('td.textContent = value'));

  const forbiddenPreemption = /SetForegroundWindow|SetCursorPos|SendInput|window\.focus|\.focus\s*\(|window\.open|alert\s*\(|confirm\s*\(|prompt\s*\(/;
  check('zero_extra_preemption_contract', !forbiddenPreemption.test(js), forbiddenPreemption.exec(js)?.toString());

  const cssTokens = [
    '.l1-table [contenteditable="true"]',
    '.l1-table [contenteditable="true"][data-edit-state="editing"]',
    '.l1-table [contenteditable="true"][data-edit-state="invalid"]',
    '.l1-table [contenteditable="true"][aria-invalid="true"]',
    'font-family: inherit',
    '--l1-bad-rgb',
    '--l1-accent-rgb',
    ':lang(en)',
    ':lang(ja)',
    ':lang(zh-CN)',
    ':lang(zh-TW)',
    'border-bottom: 1px solid transparent',
    'border-bottom-color: rgba(var(--l1-accent-rgb)',
    'border-bottom-color: rgba(var(--l1-bad-rgb)',
    'box-shadow: none',
    'outline-width: 0',
    'background: transparent',
  ];
  check('table_edit_css_states_frameless_multilingual', cssTokens.every((token) => css.includes(token)));
  check('table_edit_css_no_box_shadow_or_fill', !/\[data-edit-state="editing"\][\s\S]{0,500}?box-shadow:\s*inset/.test(css) && /\[data-edit-state="editing"\][\s\S]{0,400}?background:\s*transparent/.test(css));
  check('table_edit_invalid_state_no_hard_border', /\[data-edit-state="invalid"\][\s\S]{0,400}?\n}/.test(css) && !/\[data-edit-state="invalid"\][\s\S]{0,400}?border:\s*[1-9]/d.test(css));

  let behaviorOk = true;
  const behaviorFailures = [];
  if (!pure) {
    behaviorOk = false;
    behaviorFailures.push('missing pure block');
  } else {
    const ctx = {};
    vm.createContext(ctx);
    const api = 'buildTableEditPayload, evaluateTableEditCommit, resolveTableEditCancel, normalizeTableEditValue, isValidTableOverlayId, tableEditId, TABLE_EDIT_MAX_VALUE_CHARS, TABLE_EDIT_DEDUPE_WINDOW_MS';
    vm.runInContext(pure + `\n;globalThis.__l1Tables = { ${api} };`, ctx, { filename: 'host.js#l1-table-edit-pure' });
    const {
      buildTableEditPayload: build,
      evaluateTableEditCommit: evaluate,
      resolveTableEditCancel: cancel,
      normalizeTableEditValue: normalize,
      isValidTableOverlayId: validId,
      tableEditId,
      TABLE_EDIT_MAX_VALUE_CHARS: maxValue,
      TABLE_EDIT_DEDUPE_WINDOW_MS: dedupeWindow,
    } = ctx.__l1Tables;
    const checkBehavior = (condition, message) => { if (!condition) behaviorFailures.push(message); };
    try {
      const base = { overlayId: 'pdf-table-1', rev: 3, row: 2, col: 1, rowCount: 4, columnCount: 3, value: '42', previousValue: '41', editSeq: 7 };
      const normal = evaluate(base, null, 1000);
      checkBehavior(normal.kind === 'commit' && normal.payload, 'normal edit must commit');
      const p = normal.payload;
      checkBehavior(p && Object.keys(p).sort().join(',') === 'cell,editId,overlayId,previousValue,rev,source', 'payload keys must be strict §6.1 fields');
      checkBehavior(p && p.overlayId === 'pdf-table-1' && p.rev === 3 && p.cell.row === 2 && p.cell.col === 1 && p.cell.value === '42', 'normal payload values');
      checkBehavior(p && p.previousValue === '41' && p.source === 'contenteditable' && p.editId.length <= 128 && p.editId.length > 0, 'normal payload id/meta');
      checkBehavior(p && !Object.prototype.hasOwnProperty.call(p, 'rowIndex') && !Object.prototype.hasOwnProperty.call(p, 'columnIndex'), 'no legacy rowIndex/columnIndex fields');

      const emptyClear = evaluate({ ...base, value: '', previousValue: '41' }, null, 1000);
      checkBehavior(emptyClear.kind === 'commit' && emptyClear.payload && emptyClear.payload.cell.value === '', 'empty string must be a valid clear edit');
      const emptyNoop = evaluate({ ...base, value: '', previousValue: '' }, null, 1000);
      checkBehavior(emptyNoop.kind === 'noop' && emptyNoop.payload === null, 'empty-to-empty must be no-op');
      const unchanged = evaluate({ ...base, value: '42', previousValue: '42' }, null, 1000);
      checkBehavior(unchanged.kind === 'noop' && unchanged.payload === null, 'same value must be no-op');
      const controlValue = evaluate({ ...base, value: 'a\r\nb\u0000\tc', previousValue: '41' }, null, 1000);
      checkBehavior(controlValue.kind === 'commit' && controlValue.payload.cell.value === 'a\nb\tc', 'CRLF/C0 normalization');
      const tooLong = evaluate({ ...base, value: 'x'.repeat(maxValue + 1) }, null, 1000);
      checkBehavior(tooLong.kind === 'invalid' && tooLong.payload === null, 'oversized value must fail closed');
      const nonString = evaluate({ ...base, value: 42 }, null, 1000);
      checkBehavior(nonString.kind === 'invalid' && nonString.payload === null, 'non-string value must fail closed');
      checkBehavior(evaluate({ ...base, row: 4 }, null, 1000).kind === 'invalid', 'row out of bounds');
      checkBehavior(evaluate({ ...base, col: 3 }, null, 1000).kind === 'invalid', 'col out of bounds');
      checkBehavior(evaluate({ ...base, row: -1 }, null, 1000).kind === 'invalid', 'negative row');
      checkBehavior(evaluate({ ...base, col: 1.5 }, null, 1000).kind === 'invalid', 'fractional col');
      checkBehavior(evaluate({ ...base, rowCount: 0 }, null, 1000).kind === 'invalid', 'empty table bounds');
      checkBehavior(evaluate({ ...base, rev: -1 }, null, 1000).kind === 'invalid', 'negative rev');
      checkBehavior(evaluate({ ...base, overlayId: 'x'.repeat(129) }, null, 1000).kind === 'invalid', 'overlayId bound');

      const first = evaluate(base, null, 2000);
      checkBehavior(first.kind === 'commit', 'dedupe baseline commit');
      const duplicate = evaluate(base, first.next, 2000 + Math.min(100, dedupeWindow - 1));
      checkBehavior(duplicate.kind === 'duplicate' && duplicate.payload === null, 'identical re-commit inside dedupe window');
      const afterWindow = evaluate(base, first.next, 2000 + dedupeWindow);
      checkBehavior(afterWindow.kind === 'commit', 'identical edit allowed after dedupe window');
      const otherCell = evaluate({ ...base, col: 2 }, first.next, 2050);
      checkBehavior(otherCell.kind === 'commit', 'different cell not suppressed by dedupe');
      const otherValue = evaluate({ ...base, value: '43' }, first.next, 2050);
      checkBehavior(otherValue.kind === 'commit', 'different value not suppressed by dedupe');

      const escaped = cancel('a\r\nb\u0000c');
      checkBehavior(escaped.kind === 'cancel' && escaped.value === 'a\nbc' && escaped.payload === null, 'Escape cancel restores normalized base without payload');
      checkBehavior(normalize('a\r\nb\u0000\tc') === 'a\nb\tc', 'normalize helper');
      checkBehavior(validId('pdf-table-1') && !validId('') && !validId('bad\nid') && !validId('x'.repeat(129)), 'overlayId validator');
      checkBehavior(tableEditId('x'.repeat(127), 3, 2, 1, 7).length === 128, 'editId bound');
      checkBehavior(build({ ...base, editSeq: 8 }).editId !== build(base).editId, 'editId per attempt');
    } catch (error) {
      behaviorOk = false;
      behaviorFailures.push(error instanceof Error ? error.message : String(error));
    }
    behaviorOk = behaviorOk && behaviorFailures.length === 0;
  }
  check('table_edit_behavior', behaviorOk, behaviorFailures.join('; '));
  if (behaviorFailures.length > 0) details.tableEditBehavior = behaviorFailures.join('; ').slice(0, 500);
  finish();
}
