/**
 * inline_mask_text (issue #342, A2/A3 L1 foundation).
 *
 * A sharp, borderless, in-place text replacement widget: CSS styles make the
 * replacement read like ink printed directly onto the document/window underneath.
 * The model sends a compact structured props object (never HTML/CSS/SVG); all rich
 * text is parsed into safe DOM text/span nodes with no innerHTML and no event
 * attributes. The zero-flicker patch path reuses its root and text nodes while
 * streaming token updates only change textContent/nodeValue.
 */
import { schema, defineComponent } from './catalog.mjs';

export const INLINE_MASK_TEXT_TYPE = 'inline_mask_text';
export const INLINE_MASK_TEXT_AUTO_FIT_MIN_FONT_SIZE = 8;

export const INLINE_MASK_TEXT_DEFAULTS = Object.freeze({
  backgroundColor: 'transparent',
  textColor: 'currentColor',
  padding: 0,
  lineHeight: 1.25,
  letterSpacing: 0,
  textAlign: 'left',
  fontSize: 16,
  autoFit: false,
  borderRadius: 0,
  fontWeight: 400,
});

const INLINE_MASK_TEXT_MARKS = [
  { token: '**', mark: 'bold' },
  { token: '*', mark: 'italic' },
  { token: '~', mark: 'sub' },
  { token: '^', mark: 'sup' },
];
const INLINE_ESCAPABLE = new Set(['\\', '*', '~', '^']);
const PADDING_CSS_SOURCE = '^(?:0|\\d+(?:\\.\\d+)?(?:px|em|rem))(?: (?:0|\\d+(?:\\.\\d+)?(?:px|em|rem)){0,3})$';

function normalizeMarkState(marks) {
  return {
    bold: marks.bold === true,
    italic: marks.italic === true,
    sub: marks.sub === true,
    sup: marks.sup === true,
  };
}

function sameMarkState(a, b) {
  return a.bold === b.bold && a.italic === b.italic && a.sub === b.sub && a.sup === b.sup;
}

/**
 * Parse the deliberately tiny safe inline markup:
 *   **bold**, *italic*, ~sub~, ^sup^, with backslash escapes.
 * No HTML, no link/attribute syntax, no code execution. Unclosed markers stay
 * literal text. Returns frozen runs with boolean marks.
 */
export function parseInlineMaskText(text) {
  const source = String(text ?? '');
  const runs = [];
  const parseSegment = (segment, inherited) => {
    let buffer = '';
    let index = 0;
    const flush = () => {
      if (!buffer) return;
      runs.push({ text: buffer, ...normalizeMarkState(inherited) });
      buffer = '';
    };
    while (index < segment.length) {
      if (segment[index] === '\\' && index + 1 < segment.length && INLINE_ESCAPABLE.has(segment[index + 1])) {
        buffer += segment[index + 1];
        index += 2;
        continue;
      }
      let matched = false;
      for (const spec of INLINE_MASK_TEXT_MARKS) {
        if (!segment.startsWith(spec.token, index)) continue;
        const end = segment.indexOf(spec.token, index + spec.token.length);
        if (end > index + spec.token.length) {
          flush();
          const nextMarks = { ...inherited, [spec.mark]: true };
          parseSegment(segment.slice(index + spec.token.length, end), nextMarks);
          index = end + spec.token.length;
          matched = true;
          break;
        }
      }
      if (!matched) {
        buffer += segment[index];
        index += 1;
      }
    }
    flush();
  };
  parseSegment(source, {});
  const merged = [];
  for (const run of runs) {
    const previous = merged[merged.length - 1];
    if (previous && sameMarkState(previous, run)) previous.text += run.text;
    else merged.push(run);
  }
  return Object.freeze(merged.map((run) => Object.freeze(run)));
}

function cssPaddingValue(value) {
  return typeof value === 'number' ? String(value) + 'px' : String(value).trim();
}

function normalizedInlineMaskTextProps(props) {
  const merged = { ...INLINE_MASK_TEXT_DEFAULTS };
  for (const [key, value] of Object.entries(props || {})) {
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}

/**
 * Build the complete inline CSS declaration for an inline_mask_text root. The
 * layout properties are explicit inline declarations so the printed-ink look is
 * independent of any host stylesheet; components.css adds the same defaults plus
 * rich-text and reduced-motion/forced-colors fallbacks.
 */
export function inlineMaskTextStyleString(props, fontSizeOverride) {
  const merged = normalizedInlineMaskTextProps(props);
  const fontSize = fontSizeOverride === undefined ? merged.fontSize : fontSizeOverride;
  const padding = cssPaddingValue(merged.padding);
  return [
    'display: block',
    'box-sizing: border-box',
    'width: 100%',
    'height: 100%',
    'min-width: 0',
    'margin: 0',
    'border: 0',
    'outline: none',
    'box-shadow: none',
    'text-shadow: none',
    'mix-blend-mode: normal',
    'font-family: inherit',
    'white-space: pre-wrap',
    'overflow-wrap: anywhere',
    'overflow: hidden',
    'background-color: ' + merged.backgroundColor,
    'color: ' + merged.textColor,
    'padding: ' + padding,
    'line-height: ' + merged.lineHeight,
    'letter-spacing: ' + merged.letterSpacing + 'px',
    'text-align: ' + merged.textAlign,
    'font-size: ' + fontSize + 'px',
    'font-weight: ' + merged.fontWeight,
    'border-radius: ' + merged.borderRadius + 'px',
  ].join('; ') + ';';
}

/** Apply explicit layout/style options to one root element. */
export function applyInlineMaskTextStyle(element, props, fontSizeOverride) {
  element.setAttribute('style', inlineMaskTextStyleString(props, fontSizeOverride));
}

function richRunNode(document, run) {
  const classes = [];
  if (run.bold) classes.push('l1-ui-imt-bold');
  if (run.italic) classes.push('l1-ui-imt-italic');
  if (run.sub) classes.push('l1-ui-imt-sub');
  if (run.sup) classes.push('l1-ui-imt-sup');
  if (classes.length === 0) return document.createTextNode(run.text);
  const span = document.createElement('span');
  span.setAttribute('class', ['l1-ui-imt-mark', ...classes].join(' '));
  span.textContent = run.text;
  return span;
}

/** Parse and append safe rich-text nodes into a container (used for fresh renders). */
export function appendInlineMaskText(document, parent, text) {
  const runs = parseInlineMaskText(text);
  for (const run of runs) parent.appendChild(richRunNode(document, run));
}

/** Render a fresh inline_mask_text root. Catalog.render validates props first. */
export function renderInlineMaskText(props, context = {}) {
  const document = context.document || globalThis.document;
  if (!document || typeof document.createElement !== 'function') {
    throw new TypeError('inline_mask_text needs a document in render context');
  }
  const root = document.createElement('div');
  root.setAttribute('class', 'l1-ui-imt l1-ui-widget');
  root.setAttribute('data-ui-widget', INLINE_MASK_TEXT_TYPE);
  if (props && typeof props.ariaLabel === 'string' && props.ariaLabel.length > 0) {
    root.setAttribute('aria-label', props.ariaLabel);
  }
  applyInlineMaskTextStyle(root, props);
  appendInlineMaskText(document, root, props ? props.text : '');
  return root;
}

/**
 * Deterministically shrink font-size until the element's content fits its
 * client box. No timers/RAF: the host calls after insertion (catalog.afterMount
 * or directly), and a measure function can be injected for unit tests.
 */
export function fitInlineMaskText(element, props, options = {}) {
  const merged = normalizedInlineMaskTextProps(props);
  const initial = Number.isFinite(merged.fontSize) ? merged.fontSize : INLINE_MASK_TEXT_DEFAULTS.fontSize;
  if (!merged.autoFit) {
    applyInlineMaskTextStyle(element, props, initial);
    return initial;
  }
  const minFontSize = Math.min(initial, Number.isFinite(options.minFontSize) ? options.minFontSize : INLINE_MASK_TEXT_AUTO_FIT_MIN_FONT_SIZE);
  const step = Number.isFinite(options.step) && options.step > 0 ? options.step : 1;
  const measure = typeof options.measure === 'function'
    ? options.measure
    : (node, size) => ({
      clientWidth: Number(node.clientWidth) || 0,
      clientHeight: Number(node.clientHeight) || 0,
      scrollWidth: Number(node.scrollWidth) || 0,
      scrollHeight: Number(node.scrollHeight) || 0,
    });
  let size = initial;
  for (;;) {
    applyInlineMaskTextStyle(element, props, size);
    const metrics = measure(element, size) || {};
    const overflowX = Number(metrics.clientWidth) > 0 && Number(metrics.scrollWidth) > Number(metrics.clientWidth) + 0.5;
    const overflowY = Number(metrics.clientHeight) > 0 && Number(metrics.scrollHeight) > Number(metrics.clientHeight) + 0.5;
    if (!overflowX && !overflowY) return size;
    const next = Math.max(minFontSize, size - step);
    if (next === size) return size;
    size = next;
  }
}

export const inlineMaskTextSchema = schema.object({
  text: schema.string({ minLength: 0, maxLength: 20000 }),
  backgroundColor: schema.color({ optional: true }),
  textColor: schema.color({ optional: true }),
  padding: schema.union([
    schema.number({ min: 0, max: 256 }),
    schema.string({ pattern: PADDING_CSS_SOURCE, maxLength: 48 }),
  ], { optional: true }),
  lineHeight: schema.number({ min: 0.8, max: 4, optional: true }),
  letterSpacing: schema.number({ min: -4, max: 16, optional: true }),
  textAlign: schema.enum(['left', 'center', 'right', 'justify'], { optional: true }),
  fontSize: schema.number({ min: 4, max: 256, optional: true }),
  autoFit: schema.boolean({ optional: true }),
  borderRadius: schema.number({ min: 0, max: 96, optional: true }),
  fontWeight: schema.integer({ min: 100, max: 900, optional: true }),
  ariaLabel: schema.string({ maxLength: 240, optional: true }),
});

export const inlineMaskTextDefinition = defineComponent({
  type: INLINE_MASK_TEXT_TYPE,
  summary: 'Sharp borderless in-place text replacement with safe inline bold/italic/sub/sup spans.',
  schema: inlineMaskTextSchema,
  render: renderInlineMaskText,
  // Host wiring can call this explicit lifecycle hook after appendChild:
  // catalog.afterMount(element, spec, context) => fitInlineMaskText when autoFit.
  afterMount(element, props) {
    if (props && props.autoFit) return fitInlineMaskText(element, props);
    return undefined;
  },
});
