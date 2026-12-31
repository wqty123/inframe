# Newtype Universal UI Component Catalog (issue #342)

A dependency-free, hot-reloadable ES module catalog for L1 WebView2 surfaces. Models emit compact structured JSON props (component type + content fields), never hand-written HTML, CSS or SVG. The same bundle works over PDFs, browsers, IDEs, chats or terminals because it knows only OS-level pixel/surface vocabulary.

> Status: wired into the L1 WebView2 host (issue #342): index.html links `components.css`, host.js dynamically imports `index.mjs` before `host_ready`, routes `diagram.format:"ui_catalog"` (or a catalog type as format) through `defaultCatalog.render`, and uses `patchElement` to keep node identity across streaming upserts. Widget actions flow through `newtype:ui-action` into the existing interaction route; see `../protocol.md` for the wire envelope.

## Files

| File | Responsibility |
|---|---|
| `catalog.mjs` | schema DSL + validator, component registry, unified action boundary, `patchElement()` morph |
| `inline_mask_text.mjs` | sharp borderless printed-ink text replacement, rich inline spans, autoFit |
| `widgets.mjs` | universal starter widgets: metric_strip, step_walkthrough, comparison_pair, key_value_grid, anchored_note |
| `components.css` | crisp, theme-aware, high-contrast styles (reduced-motion and forced-colors aware) |
| `index.mjs` | default catalog + definitions, hot-reloadable import point |
| `tests/` | dependency-free Node tests and a minimal DOM helper |
| `README.md` | this contract |

## Quick use

```js
import catalog, { createDefaultCatalog } from './components/index.mjs';

const context = {
  document,
  surfaceId: 'surface-1',
  componentId: 'replacement-1',
  onAction(detail) { host.postMessage({ type: 'component_action', detail }); },
};
const spec = {
  type: 'inline_mask_text',
  id: 'replacement-1',
  props: {
    text: 'The original clause is replaced: **consider**, *review*, H~2~O, x^2^.',
    backgroundColor: '#f8f1da', textColor: '#111827', padding: 10,
    lineHeight: 1.2, letterSpacing: 0.2, textAlign: 'left', fontSize: 18,
    autoFit: false, borderRadius: 0,
  },
};
const root = catalog.render(spec, context);
container.appendChild(root);
catalog.afterMount(root, spec, context); // optional: runs autoFit once connected

// Token-by-token streaming: build the next desired subtree and morph in place.
const nextSpec = { ...spec, props: { ...spec.props, text: spec.props.text + ' More tokens.' } };
catalog.patch(root, nextSpec, context); // root and text leaf node identities survive
```

`catalog.render(spec, context)` validates props (throws `CatalogValidationError` with `{ path, message }` issues) and returns one DOM element with `data-l1-ui-component`, optional `data-l1-ui-id` and `data-l1-ui-surface` attributes.

## Schema DSL

`schema` (alias `s`) offers `string`, `color`, `number`, `integer`, `boolean`, `literal`, `enum`, `array`, `object`, `union`, `nullable` and `optional`. Every field is required unless marked `{ optional: true }`; unknown props are rejected by default. This is intentionally lightweight, not full JSON Schema.

Definitions can add `validate(props)` for cross-field rules (e.g. step active range). `catalog.validate(type, props)` returns `{ ok, errors }`; unknown types fail closed.

## Zero-flicker patchElement

`catalog.patch(element, nextSpec, context)` renders a fresh desired tree and calls `patchElement(element, nextTree)`. It:

- keeps the existing root element identity (never outerHTML replaces the host mount);
- copies only changed attributes, removes stale attributes, and updates inline event handler properties;
- morphs children in place; `data-ui-key` matches keyed children across reordering;
- for text leaves updates only `nodeValue`, so token-by-token streaming never flashes or recreates text nodes;
- reuses compatible element children and removes only unmatched trailing nodes.

## A2UI-style action boundary

```js
action detail = {
  type: 'newtype.ui-action', version: 1,
  surfaceId, componentId, componentType,
  action, payload,
}
```

Every interactive control calls `emitComponentAction(node, context, action, payload)`. If the render context provides `onAction`, that callback receives the immutable detail. Otherwise the widget dispatches the bubbling DOM event `newtype:ui-action` with the same `detail`. This is the only event channel: adding a widget never adds an MCP primitive.

## inline_mask_text props

`text` is required. All listed style options are optional explicit props:

| Prop | Type | Default | Notes |
|---|---|---|---|
| `backgroundColor` | safe CSS color | `transparent` | direct background fill |
| `textColor` | safe CSS color | `currentColor` | direct ink color |
| `padding` | number px or CSS shorthand string | `0` | 0..256 px / up to 4 safe lengths |
| `lineHeight` | number | `1.25` | 0.8..4 |
| `letterSpacing` | number px | `0` | -4..16 |
| `textAlign` | left/center/right/justify | `left` | |
| `fontSize` | number px | `16` | 4..256 |
| `autoFit` | boolean | `false` | shrink until overflow stops, min 8px |
| `borderRadius` | number px | `0` | 0 yields sharp corners |
| `fontWeight` | integer | `400` | 100..900 |
| `ariaLabel` | string | absent | accessible label |

The root always gets explicit inline styles for background, color, padding, line-height, letter-spacing, text-align, font-size, font-weight and radius; base `border: 0`, `box-shadow: none`, `outline: none`, `text-shadow: none`, `mix-blend-mode: normal`. There is no border, shadow or card chrome: it reads as ink printed directly onto the underlying document/window.

Inline markup is intentionally tiny and safe: `**bold**`, `*italic*`, `~sub~`, `^sup^` (backslash escape works). Parser output becomes plain DOM text nodes and `span.l1-ui-imt-*` elements; there is no innerHTML, no links, no attributes from model text, and unclosed markers remain literal. Hostile `<script>`/`<img>` strings stay text.

`fitInlineMaskText(element, props, options)` is exported for direct autoFit calls; `options.measure(element, fontSize)` can be injected for deterministic tests. `catalog.afterMount(element, spec, context)` invokes it for `autoFit: true`.

## Widgets (all universal — no PDF/app-specific logic)

| type | Required props | Interaction action |
|---|---|---|
| `metric_strip` | `metrics[{label,value,detail?,trend?,tone?}]` + optional `title` | click metric → `metric.select` |
| `step_walkthrough` | `steps[{title,body?,detail?}]` + optional `activeStep`/`title`/`backLabel`/`nextLabel` | step/Back/Next → `step.change` |
| `comparison_pair` | `left`, `right` sides with title + optional summary/points/actionLabel; optional `preferred` | select → `compare.select` |
| `key_value_grid` | `rows[{key,value,id?}]` + optional `title`, `columns` 1/2/3 | row → `kv.select` |
| `anchored_note` | `body` + optional title/anchorLabel/tone/actions | action button → `note.action` |

Each widget uses `textContent` for all model strings. Widgets never use innerHTML. Styles in `components.css` consume the host's theme variables (`--l1-ink-rgb`, `--l1-accent-rgb`, `--host-bg-rgb`, `--l1-good-rgb`, etc.) with safe fallbacks, handle `prefers-reduced-motion: reduce`, and switch to system Canvas/CanvasText/Highlight colours under `forced-colors: active`.

## Tests

```powershell
node --test --test-concurrency=1 native/win-layer1/assets/l1-host/components/tests/*.test.mjs
node --check native/win-layer1/assets/l1-host/components/catalog.mjs
```

The fake DOM helper in `tests/test-dom.mjs` is dependency-free and preserves node identity/childNodes, so tests can assert zero replacement across streaming patches, XSS escaping, schema rejection paths, all layout props and unified action details.

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
