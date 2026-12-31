/**
 * Starter universal UI widgets for the Newtype component catalog (issue #342).
 *
 * Every widget is app-agnostic: it takes compact structured props and works over
 * PDFs, browsers, IDEs, chats or terminals alike. All user/model strings are set
 * with textContent/setAttribute (never innerHTML). Interactive controls emit one
 * unified A2UI-style action detail through catalog.emitComponentAction().
 */
import { schema, defineComponent, emitComponentAction } from './catalog.mjs';

const WIDGET_PREFIX = 'l1-ui-';

function classNameFor(type) {
  return WIDGET_PREFIX + type.replace(/_/g, '-');
}

function documentFor(context) {
  const document = context && context.document;
  if (!document || typeof document.createElement !== 'function') {
    throw new TypeError('component render requires a document in context');
  }
  return document;
}

function createRoot(document, type) {
  const root = document.createElement('div');
  root.setAttribute('class', WIDGET_PREFIX + 'widget ' + classNameFor(type));
  root.setAttribute('data-ui-widget', type);
  return root;
}

function appendTextElement(document, parent, tag, className, text, extraClassName) {
  const node = document.createElement(tag);
  if (className) node.setAttribute('class', className + (extraClassName ? ' ' + extraClassName : ''));
  node.textContent = String(text);
  parent.appendChild(node);
  return node;
}

function appendHeader(document, root, title, type) {
  if (typeof title !== 'string' || title.length === 0) return null;
  const header = document.createElement('div');
  header.setAttribute('class', WIDGET_PREFIX + 'section-header');
  appendTextElement(document, header, 'h2', WIDGET_PREFIX + 'title', title);
  root.appendChild(header);
  return header;
}

function createButton(document, label, className) {
  const button = document.createElement('button');
  button.setAttribute('type', 'button');
  button.setAttribute('class', className);
  button.textContent = String(label);
  return button;
}

/* ------------------------- metric_strip ------------------------- */

const metricItemSchema = schema.object({
  id: schema.string({ optional: true, minLength: 1, maxLength: 80 }),
  label: schema.string({ minLength: 1, maxLength: 80 }),
  value: schema.string({ minLength: 1, maxLength: 80 }),
  detail: schema.string({ maxLength: 160, optional: true }),
  trend: schema.enum(['up', 'down', 'flat'], { optional: true }),
  tone: schema.enum(['neutral', 'accent', 'positive', 'warning', 'danger'], { optional: true }),
});

const metricStripSchema = schema.object({
  title: schema.string({ optional: true, maxLength: 120 }),
  metrics: schema.array(metricItemSchema, { minItems: 1, maxItems: 12 }),
});

const TREND_GLYPHS = { up: '\u25B2', down: '\u25BC', flat: '\u25A0' };

export function renderMetricStrip(props, context) {
  const document = documentFor(context);
  const root = createRoot(document, 'metric_strip');
  appendHeader(document, root, props.title, 'metric_strip');
  const grid = document.createElement('div');
  grid.setAttribute('class', WIDGET_PREFIX + 'metric-grid');
  grid.setAttribute('role', 'group');
  props.metrics.forEach((metric, index) => {
    const button = document.createElement('button');
    button.setAttribute('type', 'button');
    button.setAttribute('class', WIDGET_PREFIX + 'metric-card');
    button.setAttribute('data-ui-part', 'metric');
    button.setAttribute('data-ui-action', 'metric.select');
    button.setAttribute('data-ui-tone', metric.tone || 'neutral');
    button.setAttribute('data-ui-key', 'metric:' + (metric.id || String(index)));
    button.setAttribute('aria-label', metric.label + ': ' + metric.value + (metric.detail ? ', ' + metric.detail : ''));
    const top = document.createElement('span');
    top.setAttribute('class', WIDGET_PREFIX + 'metric-top');
    appendTextElement(document, top, 'span', WIDGET_PREFIX + 'metric-label', metric.label);
    if (metric.trend) {
      const trend = document.createElement('span');
      trend.setAttribute('class', WIDGET_PREFIX + 'metric-trend');
      trend.setAttribute('data-ui-trend', metric.trend);
      trend.setAttribute('aria-hidden', 'true');
      trend.textContent = TREND_GLYPHS[metric.trend];
      top.appendChild(trend);
    }
    button.appendChild(top);
    appendTextElement(document, button, 'span', WIDGET_PREFIX + 'metric-value', metric.value);
    if (metric.detail) appendTextElement(document, button, 'span', WIDGET_PREFIX + 'metric-detail', metric.detail);
    button.onclick = () => emitComponentAction(button, context, 'metric.select', {
      index, id: metric.id || null, label: metric.label, value: metric.value,
      ...(metric.detail ? { detail: metric.detail } : {}),
      ...(metric.trend ? { trend: metric.trend } : {}),
    });
    grid.appendChild(button);
  });
  root.appendChild(grid);
  return root;
}

export const metricStripDefinition = defineComponent({
  type: 'metric_strip',
  summary: 'Compact metric cards with optional trend/tone; click emits metric.select.',
  schema: metricStripSchema,
  render: renderMetricStrip,
});

/* ------------------------- step_walkthrough ------------------------- */

const walkthroughStepSchema = schema.object({
  title: schema.string({ minLength: 1, maxLength: 120 }),
  body: schema.string({ maxLength: 1200, optional: true }),
  detail: schema.string({ maxLength: 240, optional: true }),
});

const stepWalkthroughSchema = schema.object({
  title: schema.string({ optional: true, maxLength: 120 }),
  steps: schema.array(walkthroughStepSchema, { minItems: 1, maxItems: 24 }),
  activeStep: schema.integer({ min: 0, optional: true }),
  backLabel: schema.string({ optional: true, maxLength: 32 }),
  nextLabel: schema.string({ optional: true, maxLength: 32 }),
});

function clampActiveStep(props) {
  const last = props.steps.length - 1;
  const raw = Number.isInteger(props.activeStep) ? props.activeStep : 0;
  return Math.max(0, Math.min(last, raw));
}

export function renderStepWalkthrough(props, context) {
  const document = documentFor(context);
  const root = createRoot(document, 'step_walkthrough');
  appendHeader(document, root, props.title, 'step_walkthrough');
  const active = clampActiveStep(props);
  const progress = document.createElement('div');
  progress.setAttribute('class', WIDGET_PREFIX + 'step-progress');
  progress.setAttribute('role', 'status');
  progress.setAttribute('aria-label', 'Step ' + (active + 1) + ' of ' + props.steps.length);
  progress.textContent = (active + 1) + ' / ' + props.steps.length;
  root.appendChild(progress);
  const emitStep = (from) => (button, to) => {
    if (to === from || to < 0 || to >= props.steps.length) return;
    return emitComponentAction(button, context, 'step.change', {
      from, to, index: to, title: props.steps[to].title,
    });
  };
  const list = document.createElement('ol');
  list.setAttribute('class', WIDGET_PREFIX + 'step-list');
  props.steps.forEach((step, index) => {
    const li = document.createElement('li');
    li.setAttribute('class', WIDGET_PREFIX + 'step-entry');
    const button = document.createElement('button');
    button.setAttribute('type', 'button');
    button.setAttribute('class', WIDGET_PREFIX + 'step-item');
    button.setAttribute('data-ui-part', 'step');
    button.setAttribute('data-ui-action', 'step.change');
    button.setAttribute('data-ui-key', 'step:' + String(index));
    if (index === active) button.setAttribute('aria-current', 'step');
    appendTextElement(document, button, 'span', WIDGET_PREFIX + 'step-index', String(index + 1));
    appendTextElement(document, button, 'span', WIDGET_PREFIX + 'step-title', step.title);
    button.onclick = () => emitStep(active)(button, index);
    li.appendChild(button);
    if (index === active && (step.body || step.detail)) {
      const body = document.createElement('div');
      body.setAttribute('class', WIDGET_PREFIX + 'step-body');
      body.setAttribute('data-ui-part', 'step-body');
      if (step.body) appendTextElement(document, body, 'p', WIDGET_PREFIX + 'step-copy', step.body);
      if (step.detail) appendTextElement(document, body, 'div', WIDGET_PREFIX + 'step-detail', step.detail);
      li.appendChild(body);
    }
    list.appendChild(li);
  });
  root.appendChild(list);
  const nav = document.createElement('div');
  nav.setAttribute('class', WIDGET_PREFIX + 'step-nav');
  const back = createButton(document, props.backLabel || 'Back', WIDGET_PREFIX + 'step-nav-button');
  back.setAttribute('data-ui-part', 'step-back');
  back.setAttribute('data-ui-action', 'step.change');
  back.setAttribute('aria-label', props.backLabel || 'Back');
  if (active <= 0) back.setAttribute('disabled', '');
  else back.onclick = () => emitStep(active)(back, active - 1);
  nav.appendChild(back);
  const next = createButton(document, props.nextLabel || 'Next', WIDGET_PREFIX + 'step-nav-button');
  next.setAttribute('data-ui-part', 'step-next');
  next.setAttribute('data-ui-action', 'step.change');
  next.setAttribute('aria-label', props.nextLabel || 'Next');
  if (active >= props.steps.length - 1) next.setAttribute('disabled', '');
  else next.onclick = () => emitStep(active)(next, active + 1);
  nav.appendChild(next);
  root.appendChild(nav);
  return root;
}

export const stepWalkthroughDefinition = defineComponent({
  type: 'step_walkthrough',
  summary: 'Ordered walkthrough/list with active step body and Back/Next actions.',
  schema: stepWalkthroughSchema,
  render: renderStepWalkthrough,
  validate(props) {
    if (props.activeStep !== undefined && props.activeStep > props.steps.length - 1) {
      return [{ path: 'props.activeStep', message: 'must be within the supplied steps range' }];
    }
    return [];
  },
});

/* ------------------------- comparison_pair ------------------------- */

const comparisonSideSchema = schema.object({
  title: schema.string({ minLength: 1, maxLength: 120 }),
  summary: schema.string({ optional: true, maxLength: 600 }),
  points: schema.array(schema.string({ minLength: 1, maxLength: 240 }), { optional: true, minItems: 1, maxItems: 8 }),
  actionLabel: schema.string({ optional: true, maxLength: 60 }),
});

const comparisonPairSchema = schema.object({
  title: schema.string({ optional: true, maxLength: 120 }),
  left: comparisonSideSchema,
  right: comparisonSideSchema,
  preferred: schema.enum(['left', 'right', 'none'], { optional: true }),
});

export function renderComparisonPair(props, context) {
  const document = documentFor(context);
  const root = createRoot(document, 'comparison_pair');
  appendHeader(document, root, props.title, 'comparison_pair');
  const grid = document.createElement('div');
  grid.setAttribute('class', WIDGET_PREFIX + 'compare-grid');
  const sides = [{ side: 'left', index: 0, value: props.left }, { side: 'right', index: 1, value: props.right }];
  for (const item of sides) {
    const article = document.createElement('article');
    article.setAttribute('class', WIDGET_PREFIX + 'compare-side');
    article.setAttribute('data-ui-side', item.side);
    article.setAttribute('data-ui-key', 'compare:' + item.side);
    if (props.preferred === item.side) article.setAttribute('data-ui-preferred', 'true');
    appendTextElement(document, article, 'h3', WIDGET_PREFIX + 'compare-title', item.value.title);
    if (item.value.summary) appendTextElement(document, article, 'p', WIDGET_PREFIX + 'compare-summary', item.value.summary);
    if (item.value.points && item.value.points.length > 0) {
      const list = document.createElement('ul');
      list.setAttribute('class', WIDGET_PREFIX + 'compare-points');
      for (const point of item.value.points) appendTextElement(document, list, 'li', WIDGET_PREFIX + 'compare-point', point);
      article.appendChild(list);
    }
    const button = createButton(document, item.value.actionLabel || 'Select', WIDGET_PREFIX + 'compare-select');
    button.setAttribute('data-ui-part', 'compare-select');
    button.setAttribute('data-ui-action', 'compare.select');
    button.setAttribute('aria-label', (item.value.actionLabel || 'Select') + ' ' + item.side + ': ' + item.value.title);
    button.onclick = () => emitComponentAction(button, context, 'compare.select', {
      side: item.side, index: item.index, title: item.value.title, preferred: props.preferred === item.side,
    });
    article.appendChild(button);
    grid.appendChild(article);
  }
  root.appendChild(grid);
  return root;
}

export const comparisonPairDefinition = defineComponent({
  type: 'comparison_pair',
  summary: 'Side-by-side option comparison; each side emits compare.select.',
  schema: comparisonPairSchema,
  render: renderComparisonPair,
});

/* ------------------------- key_value_grid ------------------------- */

const keyValueRowSchema = schema.object({
  id: schema.string({ optional: true, minLength: 1, maxLength: 80 }),
  key: schema.string({ minLength: 1, maxLength: 120 }),
  value: schema.string({ maxLength: 800 }),
});

const keyValueGridSchema = schema.object({
  title: schema.string({ optional: true, maxLength: 120 }),
  columns: schema.enum([1, 2, 3], { optional: true }),
  rows: schema.array(keyValueRowSchema, { minItems: 1, maxItems: 64 }),
});

export function renderKeyValueGrid(props, context) {
  const document = documentFor(context);
  const root = createRoot(document, 'key_value_grid');
  appendHeader(document, root, props.title, 'key_value_grid');
  const columns = props.columns || 2;
  const grid = document.createElement('div');
  grid.setAttribute('class', WIDGET_PREFIX + 'kv-grid');
  grid.setAttribute('data-ui-columns', String(columns));
  props.rows.forEach((row, index) => {
    const button = document.createElement('button');
    button.setAttribute('type', 'button');
    button.setAttribute('class', WIDGET_PREFIX + 'kv-row');
    button.setAttribute('data-ui-part', 'kv-row');
    button.setAttribute('data-ui-action', 'kv.select');
    button.setAttribute('data-ui-key', 'kv:' + (row.id || String(index)));
    button.setAttribute('aria-label', row.key + ': ' + row.value);
    appendTextElement(document, button, 'span', WIDGET_PREFIX + 'kv-key', row.key);
    appendTextElement(document, button, 'span', WIDGET_PREFIX + 'kv-value', row.value);
    button.onclick = () => emitComponentAction(button, context, 'kv.select', {
      index, id: row.id || null, key: row.key, value: row.value,
    });
    grid.appendChild(button);
  });
  root.appendChild(grid);
  return root;
}

export const keyValueGridDefinition = defineComponent({
  type: 'key_value_grid',
  summary: 'Compact key/value grid; each row emits kv.select.',
  schema: keyValueGridSchema,
  render: renderKeyValueGrid,
});

/* ------------------------- anchored_note ------------------------- */

const anchoredNoteActionSchema = schema.object({
  id: schema.string({ minLength: 1, maxLength: 64 }),
  label: schema.string({ minLength: 1, maxLength: 60 }),
  kind: schema.enum(['primary', 'secondary', 'ghost'], { optional: true }),
});

const anchoredNoteSchema = schema.object({
  title: schema.string({ optional: true, maxLength: 120 }),
  body: schema.string({ minLength: 1, maxLength: 4000 }),
  anchorLabel: schema.string({ optional: true, maxLength: 160 }),
  tone: schema.enum(['info', 'success', 'warning', 'danger'], { optional: true }),
  actions: schema.array(anchoredNoteActionSchema, { optional: true, maxItems: 4 }),
});

export function renderAnchoredNote(props, context) {
  const document = documentFor(context);
  const root = createRoot(document, 'anchored_note');
  const tone = props.tone || 'info';
  root.setAttribute('data-ui-tone', tone);
  if (props.anchorLabel) {
    const anchor = document.createElement('span');
    anchor.setAttribute('class', WIDGET_PREFIX + 'anchor-label');
    anchor.textContent = '\u25C8 ' + props.anchorLabel;
    root.appendChild(anchor);
  }
  if (props.title) appendTextElement(document, root, 'h2', WIDGET_PREFIX + 'title', props.title);
  appendTextElement(document, root, 'p', WIDGET_PREFIX + 'note-body', props.body);
  if (props.actions && props.actions.length > 0) {
    const actions = document.createElement('div');
    actions.setAttribute('class', WIDGET_PREFIX + 'note-actions');
    for (const action of props.actions) {
      const button = createButton(document, action.label, WIDGET_PREFIX + 'note-action');
      button.setAttribute('data-ui-part', 'note-action');
      button.setAttribute('data-ui-action', 'note.action');
      button.setAttribute('data-ui-kind', action.kind || 'secondary');
      button.setAttribute('aria-label', action.label);
      button.onclick = () => emitComponentAction(button, context, 'note.action', {
        id: action.id, label: action.label, tone, anchorLabel: props.anchorLabel || null,
      });
      actions.appendChild(button);
    }
    root.appendChild(actions);
  }
  return root;
}

export const anchoredNoteDefinition = defineComponent({
  type: 'anchored_note',
  summary: 'Document-anchored note with optional tone and action buttons; emits note.action.',
  schema: anchoredNoteSchema,
  render: renderAnchoredNote,
});

export const widgetDefinitions = Object.freeze([
  metricStripDefinition,
  stepWalkthroughDefinition,
  comparisonPairDefinition,
  keyValueGridDefinition,
  anchoredNoteDefinition,
]);
