(() => {
  'use strict';

  const PROTOCOL_VERSION = 1;
  const root = document.getElementById('l1-root');
  const state = {
    components: new Map(),
    quiz: new Map(),
    table: new Map(),
    chart: new Map(),
    theme: {
      hostBgRgb: [18, 22, 30],
      polarity: 'dark',
      accentRgb: [112, 196, 255],
      fontScale: 1,
      lang: 'en',
      // #237/#251/#255: optional APCA optical theme, resolved per host/component.
      apca: { inkRgb: null, scrimRgb: null, scrimAlpha: 0, contrastLc: null, blendMode: null },
    },
  };

  const interactiveTypes = new Set(['quiz_card', 'chart', 'table', 'live_surface']);
  let mermaidSerial = 0;

  // #342 universal UI component catalog: hot-reloadable ES modules loaded from
  // ./components/index.mjs before host_ready (so the first paint never races the
  // catalog import). defaultCatalog.render builds the declared component tree;
  // patchElement morphs it in place on later upserts/deltas (zero-flicker).
  let defaultCatalog = null;
  let patchElement = null;
  let catalogLoadPromise = null;

  // #323 Spatial Ink freehand: optional local ES module built on the vendored
  // steveruizok/perfect-freehand. Loaded together with the catalog so the first
  // ink_stroke message cannot race its outline generator; failure is fail-open
  // for all legacy host paths and just disables freehand drawing.
  let spatialInkFreehandModule = null;
  let spatialInkFreehandLoadPromise = null;

  function loadSpatialInkFreehandModule() {
    if (!spatialInkFreehandLoadPromise) {
      spatialInkFreehandLoadPromise = import('./spatial_ink_freehand.mjs').then((module) => {
        spatialInkFreehandModule = module;
        return module;
      }).catch(() => {
        spatialInkFreehandModule = null;
        return null;
      });
    }
    return spatialInkFreehandLoadPromise;
  }

  function loadCatalogModule() {
    if (!catalogLoadPromise) {
      catalogLoadPromise = import('./components/index.mjs').then((module) => {
        defaultCatalog = module.default || module.catalog || null;
        patchElement = typeof module.patchElement === 'function' ? module.patchElement : null;
        return loadSpatialInkFreehandModule().then(() => defaultCatalog);
      }).catch(() => {
        defaultCatalog = null;
        patchElement = null;
        return loadSpatialInkFreehandModule().then(() => null, () => null);
      });
    }
    return catalogLoadPromise;
  }

  // Payload ceilings (issue #97): model/content-controlled markup is bounded both
  // in bytes and in node count so a hostile or runaway payload cannot stall the
  // L1 compositor or exhaust WebView memory.
  const SANITIZE_LIMITS = {
    htmlChars: 256 * 1024,
    svgChars: 512 * 1024,
    maxNodes: 2000,
    textChars: 512 * 1024,
    mermaidChars: 64 * 1024,
    imageChars: 8 * 1024 * 1024,
    katexChars: 256 * 1024,
    katexNodes: 6000,
  };
  // Strict allow-lists for html_fragment (issue #97). Anything outside is dropped
  // by DOMPurify instead of relying on a blacklist.
  const HTML_ALLOWED_TAGS = ['a', 'abbr', 'b', 'blockquote', 'br', 'caption', 'code', 'dd', 'del', 'details', 'div', 'dl', 'dt', 'em', 'figcaption', 'figure', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'img', 'ins', 'kbd', 'li', 'mark', 'ol', 'p', 'pre', 'q', 's', 'small', 'span', 'strong', 'sub', 'summary', 'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'u', 'ul'];
  // No href/target: a fragment link must not navigate the overlay WebView away
  // from the host page. Anchor tags remain as inline text.
  const HTML_ALLOWED_ATTR = ['title', 'alt', 'class', 'colspan', 'rowspan', 'start', 'lang', 'dir', 'src', 'width', 'height'];
  const SVG_ALLOWED_TAGS = ['svg', 'g', 'defs', 'marker', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'text', 'tspan', 'title', 'desc', 'linearGradient', 'radialGradient', 'stop', 'clipPath', 'mask', 'pattern', 'use', 'symbol', 'image', 'style'];
  const SVG_ALLOWED_ATTR = ['xmlns', 'viewBox', 'width', 'height', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'r', 'rx', 'ry', 'd', 'points', 'fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width', 'stroke-opacity', 'stroke-linecap', 'stroke-linejoin', 'stroke-dasharray', 'stroke-dashoffset', 'stroke-miterlimit', 'transform', 'opacity', 'class', 'id', 'text-anchor', 'font-size', 'font-family', 'font-weight', 'font-style', 'dominant-baseline', 'alignment-baseline', 'dx', 'dy', 'preserveAspectRatio', 'marker-end', 'marker-start', 'marker-mid', 'markerWidth', 'markerHeight', 'markerUnits', 'refX', 'refY', 'orient', 'clip-path', 'mask', 'offset', 'stop-color', 'stop-opacity', 'gradientUnits', 'gradientTransform', 'patternUnits', 'visibility', 'display', 'shape-rendering', 'paint-order', 'aria-hidden', 'role', 'focusable', 'style'];
  // Inline CSS that may survive sanitization (SVG/Mermaid presentation only).
  // Position/z-index/cursor/etc. are intentionally absent: a payload must never
  // escape its declared rect with position:fixed (issue #97).
  const SAFE_CSS_PROPERTIES = new Set(['fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width', 'stroke-opacity', 'stroke-linecap', 'stroke-linejoin', 'stroke-dasharray', 'stroke-dashoffset', 'stroke-miterlimit', 'opacity', 'color', 'font-size', 'font-family', 'font-weight', 'font-style', 'text-anchor', 'dominant-baseline', 'marker-start', 'marker-mid', 'marker-end', 'shape-rendering', 'paint-order', 'stop-color', 'stop-opacity', 'visibility', 'display', 'background-color', 'border-color', 'border-width', 'border-style']);


  // <l1-svg-pure>
  // #323 Mermaid SVG sanitization policy. Mermaid emits presentation <style>
  // rules, local marker/gradient ids and url(#...) fragment references. This
  // block keeps only presentation CSS with local-fragment URLs and scopes every
  // id/reference/selector to one SVG instance so styles cannot escape the SVG
  // or collide across multiple rendered diagrams.
  const SVG_SAFE_CSS_PROPERTIES = new Set([
    'fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width', 'stroke-opacity',
    'stroke-linecap', 'stroke-linejoin', 'stroke-dasharray', 'stroke-dashoffset',
    'stroke-miterlimit', 'opacity', 'color', 'font', 'font-size', 'font-family',
    'font-weight', 'font-style', 'font-variant', 'font-stretch', 'letter-spacing',
    'word-spacing', 'line-height', 'text-anchor', 'dominant-baseline', 'alignment-baseline',
    'text-align', 'text-decoration',
    'text-rendering', 'shape-rendering', 'paint-order', 'stop-color', 'stop-opacity',
    'visibility', 'display', 'marker-start', 'marker-mid', 'marker-end', 'clip-rule',
    'clip-path', 'mask', 'white-space',
  ]);
  const SVG_SAFE_CSS_CUSTOM_PROPERTY_RE = /^--mermaid-[a-z0-9-]+$/;
  const SVG_CSS_LOCAL_URL_RE = /url\s*\(\s*(?:(["'])#([A-Za-z_][A-Za-z0-9_.:-]*)\1|#([A-Za-z_][A-Za-z0-9_.:-]*))\s*\)/gi;
  const SVG_CSS_FORBIDDEN_TOKEN_RE = /(?:expression\(|javascript:|@import|behavior:|-moz-binding|https?:|data:|\/\/|@)/;

  function svgScopePrefix(serial, scopeId) {
    const safeId = String(scopeId ?? '').replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 48);
    const numeric = Number.isFinite(serial) ? Math.max(1, Math.floor(serial)) : 1;
    return 'l1svg-' + numeric + '-' + (safeId ? safeId + '-' : '');
  }

  function isSafeSvgId(value) {
    return typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_.:-]{0,127}$/.test(value);
  }

  function svgScopedId(id, scopePrefix) {
    return isSafeSvgId(id) ? scopePrefix + id : '';
  }

  function splitCssTopLevel(input, separator) {
    const parts = [];
    let start = 0;
    let quote = '';
    let paren = 0;
    let bracket = 0;
    for (let index = 0; index < input.length; index += 1) {
      const ch = input[index];
      if (quote) {
        if (ch === '\\') { index += 1; continue; }
        if (ch === quote) quote = '';
        continue;
      }
      if (ch === '"' || ch === "'") { quote = ch; continue; }
      if (ch === '(') paren += 1;
      else if (ch === ')' && paren > 0) paren -= 1;
      else if (ch === '[') bracket += 1;
      else if (ch === ']' && bracket > 0) bracket -= 1;
      else if (ch === separator && paren === 0 && bracket === 0) {
        parts.push(input.slice(start, index));
        start = index + 1;
      }
    }
    parts.push(input.slice(start));
    return parts;
  }

  function stripSvgCssComments(input) {
    let output = '';
    let quote = '';
    for (let index = 0; index < input.length; index += 1) {
      const ch = input[index];
      if (quote) {
        output += ch;
        if (ch === '\\') { output += input[index + 1] ?? ''; index += 1; continue; }
        if (ch === quote) quote = '';
        continue;
      }
      if (ch === '"' || ch === "'") { quote = ch; output += ch; continue; }
      if (ch === '/' && input[index + 1] === '*') {
        const end = input.indexOf('*/', index + 2);
        if (end < 0) return null;
        index = end + 1;
        continue;
      }
      output += ch;
    }
    return output;
  }

  function findSvgCssBlockClose(input, openIndex) {
    let depth = 0;
    let quote = '';
    for (let index = openIndex; index < input.length; index += 1) {
      const ch = input[index];
      if (quote) {
        if (ch === '\\') { index += 1; continue; }
        if (ch === quote) quote = '';
        continue;
      }
      if (ch === '"' || ch === "'") { quote = ch; continue; }
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) return index;
      }
    }
    return -1;
  }

  function findSvgCssOpenBrace(input, from) {
    let quote = '';
    for (let index = from; index < input.length; index += 1) {
      const ch = input[index];
      if (quote) {
        if (ch === '\\') { index += 1; continue; }
        if (ch === quote) quote = '';
        continue;
      }
      if (ch === '"' || ch === "'") { quote = ch; continue; }
      if (ch === '{') return index;
      if (ch === '}') return -1;
    }
    return -1;
  }

  /** Validate one CSS value while allowing only local #id url() fragments. */
  function scopeSvgCssValue(raw, scopePrefix = '') {
    const value = String(raw ?? '').trim();
    if (!value || value.length > 4096) return null;
    if (/[\\<>\x60{}\x00-\x1f\x7f]/.test(value)) return null;
    if (value.includes('/*') || value.includes('*/')) return null;
    const compact = value.replace(/\s+/g, '').toLowerCase();
    if (SVG_CSS_FORBIDDEN_TOKEN_RE.test(compact)) return null;
    const withoutUrls = value.replace(SVG_CSS_LOCAL_URL_RE, '');
    const compactWithout = withoutUrls.replace(/\s+/g, '').toLowerCase();
    if (compactWithout.includes('url(')) return null;
    if (/(?:var|calc|attr)\s*\(/i.test(withoutUrls)) return null;
    return value.replace(SVG_CSS_LOCAL_URL_RE, (_match, _quote, bareId, unquotedId) => {
      const id = bareId || unquotedId;
      return 'url(#' + scopePrefix + id + ')';
    }).trim();
  }

  /** Sanitize declarations for a style attribute or a CSS rule body. */
  function sanitizeSvgCssDeclarations(declarationText, scopePrefix = '') {
    const kept = [];
    for (const part of splitCssTopLevel(String(declarationText ?? ''), ';')) {
      const declaration = part.trim();
      if (!declaration) continue;
      const colon = declaration.indexOf(':');
      if (colon <= 0) continue;
      const prop = declaration.slice(0, colon).trim().toLowerCase();
      if (!SVG_SAFE_CSS_PROPERTIES.has(prop) && !SVG_SAFE_CSS_CUSTOM_PROPERTY_RE.test(prop)) continue;
      let value = declaration.slice(colon + 1).trim();
      value = value.replace(/\s*!important\s*$/i, '');
      if (!value) continue;
      const safeValue = scopeSvgCssValue(value, scopePrefix);
      if (safeValue === null) continue;
      kept.push(prop + ': ' + safeValue);
    }
    return kept.join('; ');
  }

  /** Rewrite local marker/clip/mask url(#...) references with this SVG's ID scope. */
  function scopeSvgFragmentUrls(raw, scopePrefix = '') {
    const value = String(raw ?? '');
    if (value.length > 8192) return null;
    if (/[\x00-\x1f\x7f]/.test(value)) return null;
    const withoutUrls = value.replace(SVG_CSS_LOCAL_URL_RE, '');
    const compact = withoutUrls.replace(/\s+/g, '').toLowerCase();
    if (SVG_CSS_FORBIDDEN_TOKEN_RE.test(compact)) return null;
    if (compact.includes('url(')) return null;
    return value.replace(SVG_CSS_LOCAL_URL_RE, (_match, _quote, bareId, unquotedId) => {
      const id = bareId || unquotedId;
      return 'url(#' + scopePrefix + id + ')';
    });
  }

  /** Scope and validate a CSS selector list; every selector stays under the root svg. */
  function scopeSvgCssSelectorList(selectorText, scopePrefix, rootScopedId) {
    const kept = [];
    const rootSelector = '#' + rootScopedId;
    for (const rawPart of splitCssTopLevel(String(selectorText ?? ''), ',')) {
      const part = rawPart.trim();
      if (!part) continue;
      if (/[\\<>\x60{};@\x00-\x1f\x7f]/.test(part)) continue;
      if (part.includes('/*') || part.includes('*/')) continue;
      const compact = part.replace(/\s+/g, '').toLowerCase();
      if (SVG_CSS_FORBIDDEN_TOKEN_RE.test(compact)) continue;
      if (compact.includes('url(')) continue;
      const mapped = part.replace(/#([A-Za-z_][A-Za-z0-9_.:-]*)/g, (_match, id) => '#' + scopePrefix + id);
      const afterRoot = mapped.slice(rootSelector.length);
      const startsWithRoot = mapped.startsWith(rootSelector)
        && (afterRoot.length === 0 || !/[A-Za-z0-9_-]/.test(afterRoot[0]));
      kept.push(startsWithRoot ? mapped : rootSelector + ' ' + mapped);
    }
    return kept.join(', ');
  }

  /**
   * Parse top-level Mermaid <style> CSS into allowlisted presentation rules.
   * At-rules (@import/@keyframes/@media/...) are dropped; each selector is scoped
   * to rootScopedId and each local url(#...) is prefixed with scopePrefix.
   */
  function scopeSvgStyleText(cssText, scopePrefix, rootScopedId) {
    if (!scopePrefix || !rootScopedId) return '';
    const source = String(cssText ?? '');
    if (!source || source.length > 200000) return '';
    const stripped = stripSvgCssComments(source);
    if (stripped === null || !stripped.trim()) return '';
    const rules = [];
    let index = 0;
    while (index < stripped.length) {
      while (index < stripped.length && /\s/.test(stripped[index])) index += 1;
      if (index >= stripped.length) break;
      if (stripped[index] === '@') {
        // Drop both statement at-rules (@import ...;) and block at-rules
        // (@keyframes/@media ... { ... }, including nested blocks).
        let cursor = index + 1;
        let quote = '';
        let paren = 0;
        for (; cursor < stripped.length; cursor += 1) {
          const ch = stripped[cursor];
          if (quote) {
            if (ch === '\\') { cursor += 1; continue; }
            if (ch === quote) quote = '';
            continue;
          }
          if (ch === '"' || ch === "'") { quote = ch; continue; }
          if (ch === '(') paren += 1;
          else if (ch === ')' && paren > 0) paren -= 1;
          if (paren === 0 && ch === ';') { cursor += 1; break; }
          if (paren === 0 && ch === '{') {
            const close = findSvgCssBlockClose(stripped, cursor);
            cursor = close < 0 ? stripped.length : close + 1;
            break;
          }
          if (paren === 0 && ch === '}') { cursor += 1; break; }
        }
        index = cursor;
        continue;
      }
      const brace = findSvgCssOpenBrace(stripped, index);
      if (brace < 0) break;
      const close = findSvgCssBlockClose(stripped, brace);
      if (close < 0) break;
      const selectorText = stripped.slice(index, brace).trim();
      const declarationText = stripped.slice(brace + 1, close);
      index = close + 1;
      if (!selectorText || selectorText.includes(';')) continue;
      const safeSelector = scopeSvgCssSelectorList(selectorText, scopePrefix, rootScopedId);
      if (!safeSelector) continue;
      const safeDeclarations = sanitizeSvgCssDeclarations(declarationText, scopePrefix);
      if (!safeDeclarations) continue;
      rules.push(safeSelector + ' { ' + safeDeclarations + ' }');
    }
    return rules.join('\n');
  }
  // </l1-svg-pure>

  const vendorLoads = new Map();

  // <l1-katex-pure>
  // Round72: offline-testable KaTeX math contracts. Delimiters and safety checks
  // live here so validate-l1-katex.mjs can execute them without a browser or CDN.
  const KATEX_MAX_TEX_CHARS = 4096;
  const KATEX_CACHE_MAX = 128;
  const KATEX_CACHE_MAX_HTML_CHARS = 64 * 1024;
  const KATEX_FALLBACK_CLASS = 'l1-math-fallback';
  const KATEX_FALLBACK_MAX_CHARS = 512;
  // Strict pre-render deny list: trust:false already blocks these in KaTeX, but
  // blocking them before render keeps fallback plain text deterministic and
  // prevents any future option regression from reaching raw HTML/CSS sinks.
  const KATEX_FORBIDDEN_COMMAND_RE = /\\(?:htmlClass|htmlData|htmlId|htmlStyle|html@[A-Za-z]+|href|url|includegraphics|style|class|cssId|def|gdef|edef|xdef|newcommand|renewcommand|providecommand|let|futurelet|write|read|openin|openout|closein|closeout|input|include|includeonly|InputIfFileExists|special|catcode|expandafter|noexpand|csname|endcsname)(?![A-Za-z@])/i;
  const KATEX_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/;
  const KATEX_ALLOWED_TAGS = [
    'span', 'math', 'semantics', 'annotation', 'mrow', 'msup', 'msub', 'msubsup',
    'mi', 'mn', 'mo', 'ms', 'mtext', 'mspace', 'mfrac', 'msqrt', 'mroot', 'mtable',
    'mtr', 'mtd', 'mstyle', 'mover', 'munder', 'munderover', 'mpadded', 'mphantom',
    'menclose', 'mglyph', 'mmultiscripts', 'mprescripts', 'none', 'merror',
    'svg', 'g', 'defs', 'path', 'rect', 'line', 'polyline', 'polygon', 'circle',
    'ellipse', 'text', 'tspan', 'title', 'desc', 'use', 'symbol', 'marker',
    'clipPath', 'mask', 'pattern', 'linearGradient', 'radialGradient', 'stop',
  ];
  const KATEX_ALLOWED_ATTR = [
    'class', 'style', 'aria-hidden', 'role', 'xmlns', 'encoding', 'accent',
    'columnalign', 'columnspacing', 'displaystyle', 'fence', 'lspace', 'mathbackground',
    'mathcolor', 'mathvariant', 'minsize', 'notation', 'rowspacing', 'scriptlevel',
    'stretchy', 'voffset', 'width', 'height', 'viewBox', 'preserveAspectRatio', 'd',
    'fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width', 'stroke-opacity',
    'stroke-linecap', 'stroke-linejoin', 'stroke-dasharray', 'stroke-dashoffset',
    'stroke-miterlimit', 'transform', 'opacity', 'x', 'y', 'x1', 'y1', 'x2', 'y2',
    'cx', 'cy', 'r', 'rx', 'ry', 'points', 'clip-path', 'mask', 'offset', 'stop-color',
    'stop-opacity', 'gradientUnits', 'gradientTransform', 'patternUnits', 'visibility',
    'display', 'shape-rendering', 'paint-order', 'focusable', 'mathvariant',
  ];
  const KATEX_FORBID_TAGS = [
    'script', 'style', 'iframe', 'object', 'embed', 'link', 'meta', 'base', 'form',
    'input', 'textarea', 'select', 'button', 'audio', 'video', 'source', 'track',
    'canvas', 'template', 'noscript', 'foreignObject', 'a', 'img', 'command', 'keygen',
  ];
  const KATEX_FORBID_ATTR = [
    'href', 'xlink:href', 'src', 'srcset', 'srcdoc', 'formaction', 'action', 'target',
    'id', 'name', 'onerror', 'onload', 'onclick', 'onmouseover', 'onmouseenter',
    'onmouseleave', 'onmousedown', 'onmouseup', 'onpointerdown', 'onpointerup',
    'onfocus', 'onblur', 'oninput', 'onchange', 'onwheel', 'oncontextmenu',
    'onkeydown', 'onkeyup', 'onkeypress', 'onanimationstart', 'ontransitionend',
  ];
  // Only presentation/layout declarations KaTeX itself emits are retained; values
  // cannot reference URLs, CSS variables, calc(), or escape this component.
  const KATEX_SAFE_CSS_PROPERTIES = new Set([
    'height', 'width', 'min-width', 'max-width', 'top', 'bottom', 'left', 'right',
    'vertical-align', 'margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
    'padding', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
    'border-width', 'border-style', 'border-color', 'border-top-width', 'border-right-width',
    'border-bottom-width', 'border-left-width', 'border-top-style', 'border-right-style',
    'border-bottom-style', 'border-left-style', 'border-top-color', 'border-right-color',
    'border-bottom-color', 'border-left-color', 'color', 'background-color', 'line-height',
    'letter-spacing', 'white-space', 'display', 'overflow', 'position', 'font-size',
    'font-family', 'font-weight', 'font-style', 'text-align', 'text-indent',
  ]);
  const katexRenderCache = new Map();

  function katexDelimiterIssue(raw) {
    const source = String(raw ?? '').trim();
    if (!source) return null;
    const pairs = [
      ['$$', '$$', false],
      ['\\[', '\\]', false],
      ['\\(', '\\)', true],
      ['$', '$', true],
    ];
    for (const [open, close, stopAtNewline] of pairs) {
      if (!source.startsWith(open)) continue;
      const end = findKatexClosing(source, open.length, close, stopAtNewline);
      if (end !== source.length - close.length) return 'delimiter';
      return hasUnescapedSingleDollar(source.slice(open.length, end)) ? 'delimiter' : null;
    }
    for (const close of ['$$', '\\]', '\\)', '$']) {
      if (source.endsWith(close)) return 'delimiter';
    }
    if (hasUnescapedSingleDollar(source)) return 'delimiter';
    return null;
  }

  function katexSourceRejectReason(tex) {
    const source = String(tex ?? '');
    if (source.length > KATEX_MAX_TEX_CHARS) return 'oversized';
    if (KATEX_CONTROL_RE.test(source)) return 'control';
    if (KATEX_FORBIDDEN_COMMAND_RE.test(source)) return 'forbidden';
    if (katexDelimiterIssue(source) !== null) return 'delimiter';
    return null;
  }

  function isUnsafeKatexSource(tex) {
    return katexSourceRejectReason(tex) !== null;
  }

  function katexRenderOptions(displayMode) {
    return {
      throwOnError: true,
      displayMode: displayMode === true,
      strict: 'ignore',
      trust: false,
      maxSize: 20,
      maxExpand: 200,
    };
  }

  function findKatexClosing(source, start, needle, stopAtNewline) {
    for (let i = start; i < source.length; i += 1) {
      if (stopAtNewline && source[i] === '\n') return -1;
      if (source.startsWith(needle, i)) return i;
      if (source[i] === '\\') { i += 1; continue; }
    }
    return -1;
  }

  function hasUnescapedSingleDollar(text) {
    for (let i = 0; i < text.length; i += 1) {
      if (text[i] === '\\') { i += 1; continue; }
      if (text[i] === '$') return true;
    }
    return false;
  }

  // Split mixed text into text/math segments. Unclosed, nested or escaped
  // delimiters stay literal text (fail-open); $$...$$ and \[...\] are blocks,
  // $...$ and \(...\) are inline. Currency forms like $100 / \$19.99 / US$9
  // never open math, and a single $ never crosses a newline.
  function parseMathSegments(text) {
    const source = String(text ?? '');
    const segments = [];
    const pushText = (value) => {
      if (!value) return;
      const last = segments[segments.length - 1];
      if (last && last.kind === 'text') last.text += value;
      else segments.push({ kind: 'text', text: value });
    };
    let cursor = 0;
    let search = 0;
    const pushToken = (token) => {
      pushText(source.slice(cursor, search));
      const tex = token.tex.trim();
      if (tex) segments.push({ kind: 'math', displayMode: token.displayMode, tex, raw: token.raw });
      else pushText(token.raw);
      cursor = search + token.raw.length;
      search = cursor;
    };
    while (search < source.length) {
      const ch = source[search];
      if (ch === '\\') {
        if (source.startsWith('\\(', search)) {
          const end = findKatexClosing(source, search + 2, '\\)', true);
          if (end >= search + 2) {
            pushToken({ displayMode: false, tex: source.slice(search + 2, end), raw: source.slice(search, end + 2) });
            continue;
          }
          // Unclosed inline \(...\): keep the rest of this line literal, never reinterpret inner $.
          const newline = source.indexOf('\n', search + 2);
          search = newline < 0 ? source.length : newline + 1;
          continue;
        }
        if (source.startsWith('\\[', search)) {
          const end = findKatexClosing(source, search + 2, '\\]', false);
          if (end >= search + 2) {
            pushToken({ displayMode: true, tex: source.slice(search + 2, end), raw: source.slice(search, end + 2) });
            continue;
          }
          // Unclosed block \[...\]: everything after is literal fallback text.
          search = source.length;
          break;
        }
        search += 2;
        continue;
      }
      if (ch === '$') {
        if (source.startsWith('$$', search)) {
          const end = findKatexClosing(source, search + 2, '$$', false);
          if (end < search + 2) { search = source.length; break; }
          const raw = source.slice(search, end + 2);
          const inner = source.slice(search + 2, end);
          // Nested single-dollar delimiters inside a block are a syntax error; keep literal.
          if (hasUnescapedSingleDollar(inner)) { search = end + 2; continue; }
          pushToken({ displayMode: true, tex: inner, raw });
          continue;
        }
        const prev = search > 0 ? source[search - 1] : '';
        const next = source[search + 1];
        // Currency: US$100 or $ followed by whitespace is never an opener.
        if (/[A-Za-z0-9]/.test(prev) || next === undefined || /\s/.test(next)) { search += 1; continue; }
        let scan = search + 1;
        let matched = -1;
        let abortAt = -1;
        while (scan < source.length && source[scan] !== '\n') {
          if (source[scan] === '\\') { scan += 2; continue; }
          if (source[scan] === '$') {
            const before = source[scan - 1];
            const after = source[scan + 1];
            // A closing $ cannot follow whitespace or precede a digit/$ (currency pair guard).
            if (scan > search + 1 && !/\s/.test(before) && !(after !== undefined && /[0-9$]/.test(after))) {
              matched = scan;
              break;
            }
            // A digit-leading opener is likely currency: leave later real math pairs alone.
            abortAt = /[0-9]/.test(next) ? search + 1 : scan + (after === '$' ? 2 : 1);
            break;
          }
          scan += 1;
        }
        if (matched > search + 1) {
          pushToken({ displayMode: false, tex: source.slice(search + 1, matched), raw: source.slice(search, matched + 1) });
          continue;
        }
        if (abortAt > search) { search = abortAt; continue; }
        search += 1;
        continue;
      }
      search += 1;
    }
    pushText(source.slice(cursor));
    return segments;
  }

  function katexCacheKey(tex, displayMode) {
    return `${displayMode === true ? 'D' : 'I'}\u001f${tex}`;
  }

  function katexCacheGet(key) {
    const hit = katexRenderCache.get(key);
    if (hit === undefined) return undefined;
    katexRenderCache.delete(key);
    katexRenderCache.set(key, hit);
    return hit;
  }

  function katexCacheSet(key, value) {
    if (value && typeof value.html === 'string' && value.html.length > KATEX_CACHE_MAX_HTML_CHARS) return;
    katexRenderCache.delete(key);
    katexRenderCache.set(key, value);
    while (katexRenderCache.size > KATEX_CACHE_MAX) {
      const oldest = katexRenderCache.keys().next().value;
      if (oldest === undefined) break;
      katexRenderCache.delete(oldest);
    }
  }

  function katexCacheSize() {
    return katexRenderCache.size;
  }

  function renderKatexSource(katex, tex, displayMode) {
    const source = String(tex ?? '');
    const rejectReason = katexSourceRejectReason(source);
    if (rejectReason === 'oversized') return { ok: false, reason: 'oversized' };
    if (rejectReason === 'control') return { ok: false, reason: 'control' };
    if (rejectReason !== null) return { ok: false, reason: rejectReason === 'forbidden' ? 'unsafe' : rejectReason };
    if (!katex || typeof katex.renderToString !== 'function') return { ok: false, reason: 'unavailable' };
    try {
      const html = katex.renderToString(source, katexRenderOptions(displayMode === true));
      if (typeof html !== 'string' || !html) return { ok: false, reason: 'empty' };
      return { ok: true, html };
    } catch (error) {
      return { ok: false, reason: 'malformed', detail: String(error && error.message ? error.message : error).slice(0, 160) };
    }
  }

  // Dedicated math component payload: tolerate optional $...$, $$...$$, \(...\)
  // or \[...\] wrappers while preserving the legacy displayMode default (block).
  function normalizeMathPayload(raw, displayModeSetting) {
    const text = String(raw ?? '');
    const trimmed = text.trim();
    const requested = displayModeSetting === undefined ? null : displayModeSetting !== false;
    const block = /^\$\$([\s\S]*)\$\$$/.exec(trimmed) || /^\\\[([\s\S]*)\\\]$/.exec(trimmed);
    if (block) return { tex: block[1].trim(), displayMode: requested === null ? true : requested };
    const inline = /^\$([^$\n]*)\$$/.exec(trimmed) || /^\\\(([\s\S]*)\\\)$/.exec(trimmed);
    if (inline) return { tex: inline[1].trim(), displayMode: requested === null ? false : requested };
    return { tex: text, displayMode: requested === null ? true : requested };
  }

  /**
   * Bounded plain-text fallback for malformed / oversized / unsafe TeX. It only
   * ever returns a string for textContent (never HTML), caps memory to
   * KATEX_FALLBACK_MAX_CHARS code units and marks control/bidi characters.
   */
  function katexFallbackText(raw) {
    const source = String(raw ?? '');
    let end = Math.min(source.length, KATEX_FALLBACK_MAX_CHARS);
    if (end < source.length && end > 0) {
      const last = source.charCodeAt(end - 1);
      if (last >= 0xd800 && last <= 0xdbff) end -= 1;
    }
    let text = source.slice(0, end)
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '\uFFFD');
    if (source.length > end) text += '…';
    return text;
  }

  function katexPurifyConfig() {
    return {
      ALLOWED_TAGS: KATEX_ALLOWED_TAGS,
      ALLOWED_ATTR: KATEX_ALLOWED_ATTR,
      FORBID_TAGS: KATEX_FORBID_TAGS,
      FORBID_ATTR: KATEX_FORBID_ATTR,
      ALLOW_DATA_ATTR: false,
      ALLOW_ARIA_ATTR: true,
      SAFE_FOR_TEMPLATES: true,
      KEEP_CONTENT: true,
    };
  }

  function sanitizeKatexCssValue(value) {
    const input = String(value ?? '');
    if (/url\s*\(|expression\s*\(|javascript:|@import|behavior\s*:|-moz-binding|var\s*\(|calc\s*\(|!important|[<>]/i.test(input)) return null;
    const kept = [];
    for (const declaration of input.split(';')) {
      const colon = declaration.indexOf(':');
      if (colon < 0) continue;
      const prop = declaration.slice(0, colon).trim().toLowerCase();
      const val = declaration.slice(colon + 1).trim();
      if (!prop || !val || !KATEX_SAFE_CSS_PROPERTIES.has(prop)) continue;
      if (prop === 'position' && !/^relative$/i.test(val)) continue;
      if (/expression|javascript|url|calc|var/i.test(val)) continue;
      kept.push(`${prop}: ${val}`);
    }
    return kept.join('; ');
  }
  function clearMathRenderArtifacts(root) {
    if (!root || typeof root !== 'object') return;
    const nodes = [root];
    if (typeof root.querySelectorAll === 'function') {
      try {
        const descendants = root.querySelectorAll('*');
        if (descendants) for (const node of descendants) nodes.push(node);
      } catch {}
    }
    for (const node of nodes) {
      if (!node || typeof node !== 'object') continue;
      if (node.dataset) { try { delete node.dataset.mathStatus; } catch {} }
      if (typeof node.removeAttribute === 'function') {
        try { node.removeAttribute('data-math-status'); } catch {}
        try { node.removeAttribute('style'); } catch {}
      }
      if (node.style && typeof node.removeAttribute !== 'function') {
        try { node.style.cssText = ''; } catch {}
      }
      if (node.classList && typeof node.classList.remove === 'function') {
        try { node.classList.remove('l1-math-fallback'); } catch {}
      }
    }
  }

  function ensureMathDispose(wrap) {
    if (!wrap || (typeof wrap.__l1Dispose === 'function' && wrap.__l1Dispose.__l1MathCleanup === true)) return;
    const dispose = () => {
      wrap.__l1MathDisposed = true;
      wrap.__l1MathGeneration = (Number(wrap.__l1MathGeneration) || 0) + 1;
      clearMathRenderArtifacts(wrap);
      wrap.textContent = '';
      if (wrap.dataset) { try { delete wrap.dataset.mathStatus; } catch {} }
      if (wrap.__l1Dispose === dispose) wrap.__l1Dispose = null;
    };
    dispose.__l1MathCleanup = true;
    wrap.__l1Dispose = dispose;
  }
  // </l1-katex-pure>

  function bridge() {
    return window.chrome && window.chrome.webview ? window.chrome.webview : null;
  }

  function post(message) {
    const target = bridge();
    if (!target) return;
    try {
      target.postMessage({ protocolVersion: PROTOCOL_VERSION, ...message });
    } catch {
      // A closing WebView must never throw into page logic.
    }
  }

  function tsMs() {
    return Date.now();
  }

  function sendUiEvent(cardId, action, details = {}) {
    const base = {
      cardId,
      action,
      tsMs: tsMs(),
      ...details,
    };
    post({
      ...base,
      kind: action === 'quiz_submit' ? 'quiz_submit' : 'interaction',
    });
  }

  /** Forward one catalog widget newtype:ui-action detail through the existing interaction path. */
  function forwardCatalogUiAction(detail) {
    const forward = catalogActionForwardPayload(detail);
    if (!forward) return false;
    sendUiEvent(forward.cardId, forward.action, {
      ...detail,
      data: forward.data,
      event: forward.action,
    });
    return true;
  }

  function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function finiteNumber(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  // <l1-contrast-pure>
  // WCAG relative luminance is computed in linear-light sRGB. Comparing raw
  // gamma-encoded channels against 0.52 misclassified mid-grays (133..185) as
  // light and flipped ink/optical blending on normal paper backgrounds.
  function srgbChannelToLinear(channel) {
    const srgb = Math.max(0, Math.min(255, Number(channel) || 0)) / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : Math.pow((srgb + 0.055) / 1.055, 2.4);
  }

  // Audited invariant (Refs #373): `0.52` linear-light relative luminance (~sRGB 190/191)
  // is the shared 3-layer host polarity boundary (`overlay.rs` + `optical-blend-policy.ts`
  // + `host.js`). Paper whites (`[246,241,231]` Y=0.88, `[220,212,196]` Y=0.68) classify
  // as `'light'`, while mid-gray ink legibility (`[128..190]`) is governed independently
  // by APCA `suggestInkAndScrim` (`--l1-apca-ink-rgb` + minimal translucent scrim).
  function polarityForRgb(rgb) {
    const [r, g, b] = rgb;
    const luminance =
      0.2126 * srgbChannelToLinear(r) +
      0.7152 * srgbChannelToLinear(g) +
      0.0722 * srgbChannelToLinear(b);
    return luminance > 0.52 ? 'light' : 'dark';
  }

  // #374 Spatial Ink pure-contrast switch: exact equal-WCAG-contrast point for
  // #ffffff vs #0a0a0a (linear-light luminance ~0.186, neutral sRGB ~120). This
  // is distinct from the 0.52 host panel polarity threshold. Dark backgrounds
  // get pure white ink; light backgrounds get near-black #0a0a0a ink.
  const SPATIAL_INK_LUMINANCE_SWITCH = 0.18598100204733176;
  const SPATIAL_INK_ON_DARK_RGB = [255, 255, 255];
  const SPATIAL_INK_ON_LIGHT_RGB = [10, 10, 10];
  function spatialInkRgbForBackground(rgb) {
    const safe = normalizeRgb(rgb, [18, 22, 30]);
    const luminance = 0.2126 * srgbChannelToLinear(safe[0])
      + 0.7152 * srgbChannelToLinear(safe[1])
      + 0.0722 * srgbChannelToLinear(safe[2]);
    return luminance > SPATIAL_INK_LUMINANCE_SWITCH
      ? [...SPATIAL_INK_ON_LIGHT_RGB]
      : [...SPATIAL_INK_ON_DARK_RGB];
  }

  /** Only the two known polarity tokens are trusted; malformed metadata is null. */
  function validHostPolarity(value) {
    return value === 'light' || value === 'dark' ? value : null;
  }

  /** Strict RGB parser: malformed samples return null instead of becoming black. */
  function parseRgb(value) {
    let parts = null;
    if (Array.isArray(value) && value.length === 3) {
      parts = value;
    } else if (typeof value === 'string') {
      const split = value.split(',').map((part) => part.trim());
      if (split.length === 3) parts = split;
    } else if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      if ('a' in value || 'alpha' in value || 'opacity' in value) return null;
      parts = [value.r, value.g, value.b];
    }
    if (parts === null || parts.length < 3) return null;
    const channels = [];
    for (const part of parts) {
      if (part === null || part === undefined || part === '' || typeof part === 'boolean') return null;
      const number = Number(part);
      if (!Number.isFinite(number) || number < 0 || number > 255) return null;
      channels.push(Math.round(number));
    }
    return channels;
  }

  function normalizeRgb(value, fallback) {
    return parseRgb(value) ?? [...fallback];
  }

  /**
   * Resolves optional per-patch layout_sync theme fields. A malformed
   * hostBgRgb is ignored (null) rather than overwriting the valid sampled
   * paper colour with black. Without an explicit hostPolarity, polarity is
   * inferred from the linearised background luminance.
   */
  function resolveHostThemePatch(patch) {
    const source = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {};
    const rgb = source.hostBgRgb === undefined ? null : parseRgb(source.hostBgRgb);
    let polarity = validHostPolarity(source.hostPolarity);
    if (polarity === null && rgb !== null) polarity = polarityForRgb(rgb);
    return { rgb, polarity };
  }
  // #237/#251/#255: optional APCA host ink/scrim theme fields. They are
  // advisory (a malformed value is ignored, never a black overwrite) and a
  // patch carrying any APCA field replaces the whole APCA snapshot; omitted
  // scrim fields mean "no scrim" as in the Rust layout_sync payload.
  const APCA_BLEND_MODES = ['multiply', 'screen', 'normal'];
  const APCA_SCRIM_MAX_ALPHA = 0.55;
  // APCA Lc is a bounded scale (roughly -108 .. +106). A finite but wildly
  // out-of-range number is malformed metadata, not a contrast value.
  const APCA_CONTRAST_MIN_LC = -108;
  // Admit the exact APCA 0.1.9 golden maximum (+106.04067); 107+ is malformed.
  const APCA_CONTRAST_MAX_LC = 106.05;
  const HOST_APCA_CSS_KEYS = [
    '--l1-apca-ink-rgb',
    '--l1-apca-scrim',
    '--l1-apca-scrim-rgb',
    '--l1-apca-scrim-alpha',
    '--l1-optical-blend-mode',
    '--l1-apca-contrast-lc',
  ];

  function parseApcaRgb(value) {
    let parts = null;
    if (Array.isArray(value) && value.length === 3) parts = value;
    else if (typeof value === 'string') {
      const split = value.split(',').map((part) => part.trim());
      if (split.length === 3) parts = split;
    } else if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      if ('a' in value || 'alpha' in value || 'opacity' in value) return null;
      parts = [value.r, value.g, value.b];
    }
    if (parts === null || parts.length < 3) return null;
    const channels = [];
    for (const part of parts) {
      const number = typeof part === 'number' ? part : (typeof part === 'string' && part.trim() !== '' ? Number(part) : Number.NaN);
      if (!Number.isFinite(number) || number < 0 || number > 255) return null;
      channels.push(Math.round(number));
    }
    return channels;
  }

  function parseApcaAlpha(value) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
    return Math.min(APCA_SCRIM_MAX_ALPHA, value);
  }

  function parseApcaContrastLc(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    if (value < APCA_CONTRAST_MIN_LC || value > APCA_CONTRAST_MAX_LC) return null;
    return value;
  }

  function hostApcaPatchPresent(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return false;
    return patch.hostInkRgb !== undefined
      || patch.hostScrimRgb !== undefined
      || patch.hostScrimAlpha !== undefined
      || patch.hostScrim !== undefined
      || patch.hostContrastLc !== undefined
      || patch.hostOpticalBlendMode !== undefined;
  }

  function resolveHostApcaThemePatch(patch) {
    const source = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {};
    const inkRgb = source.hostInkRgb === undefined ? null : parseApcaRgb(source.hostInkRgb);
    let scrimRgb = source.hostScrimRgb === undefined ? null : parseApcaRgb(source.hostScrimRgb);
    let scrimAlpha = source.hostScrimAlpha === undefined ? null : parseApcaAlpha(source.hostScrimAlpha);
    // Accept the compact token (#255 map) as well as the flattened #251 fields.
    if (source.hostScrim !== undefined && source.hostScrim !== null) {
      const raw = source.hostScrim;
      let candidateRgb = null;
      let candidateAlpha = null;
      if (Array.isArray(raw) && raw.length >= 4) {
        candidateRgb = parseApcaRgb(raw.slice(0, 3));
        candidateAlpha = parseApcaAlpha(raw[3]);
      } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        candidateRgb = parseApcaRgb(raw.rgb ?? raw.color ?? raw);
        candidateAlpha = parseApcaAlpha(raw.alpha ?? raw.opacity);
      }
      if (scrimRgb === null) scrimRgb = candidateRgb;
      if (scrimAlpha === null) scrimAlpha = candidateAlpha;
    }
    const scrim = scrimRgb !== null && scrimAlpha !== null && scrimAlpha > 0
      ? { rgb: scrimRgb, alpha: scrimAlpha }
      : null;
    const contrastLc = parseApcaContrastLc(source.hostContrastLc);
    let blendMode = APCA_BLEND_MODES.includes(source.hostOpticalBlendMode) ? source.hostOpticalBlendMode : null;
    if (blendMode === null && inkRgb !== null) {
      if (contrastLc !== null && contrastLc !== 0) {
        blendMode = contrastLc > 0 ? 'multiply' : 'screen';
      } else {
        let polarity = source.hostPolarity === 'light' || source.hostPolarity === 'dark' ? source.hostPolarity : null;
        if (polarity === null && source.hostBgRgb !== undefined) {
          const background = parseRgb(source.hostBgRgb);
          if (background !== null) polarity = polarityForRgb(background);
        }
        if (polarity === 'light') blendMode = 'multiply';
        else if (polarity === 'dark') blendMode = 'screen';
      }
    }
    return {
      inkRgb: inkRgb,
      contrastLc: contrastLc,
      scrimRgb: scrim ? scrim.rgb : null,
      scrimAlpha: scrim ? scrim.alpha : 0,
      blendMode: blendMode,
    };
  }

  function hostApcaCssVariables(apca) {
    const vars = {};
    // #237 edge: this is the final style-injection gate. Revalidate every
    // field here (not only when parsing wire input) so malformed/NaN/out-of-range
    // snapshots fail open to absent vars instead of emitting invalid CSS.
    if (!apca || typeof apca !== 'object' || Array.isArray(apca)) return vars;
    const inkRgb = parseApcaRgb(apca.inkRgb);
    if (inkRgb) vars['--l1-apca-ink-rgb'] = inkRgb.join(', ');
    const scrimRgb = parseApcaRgb(apca.scrimRgb);
    const scrimAlpha = parseApcaAlpha(apca.scrimAlpha);
    if (scrimRgb && scrimAlpha !== null && scrimAlpha > 0) {
      vars['--l1-apca-scrim'] = 'rgba(' + scrimRgb.join(', ') + ', ' + scrimAlpha + ')';
      vars['--l1-apca-scrim-rgb'] = scrimRgb.join(', ');
      vars['--l1-apca-scrim-alpha'] = String(scrimAlpha);
    }
    const contrastLc = parseApcaContrastLc(apca.contrastLc);
    if (contrastLc !== null) vars['--l1-apca-contrast-lc'] = String(contrastLc);
    // A bare blend mode without any sampled ink/scrim/contrast metadata is not
    // evidence for mixing; omit the mode so CSS falls back to its 'normal'.
    const hasSampleSignal = Boolean(inkRgb)
      || Boolean(scrimRgb && scrimAlpha !== null && scrimAlpha > 0)
      || contrastLc !== null;
    if (hasSampleSignal && APCA_BLEND_MODES.includes(apca.blendMode)) {
      vars['--l1-optical-blend-mode'] = apca.blendMode;
    }
    return vars;
  }

  function applyHostApcaThemeVars(style, apca) {
    if (!style || typeof style.setProperty !== 'function') return;
    const vars = hostApcaCssVariables(apca);
    for (const key of HOST_APCA_CSS_KEYS) {
      if (Object.prototype.hasOwnProperty.call(vars, key)) style.setProperty(key, vars[key]);
      else if (typeof style.removeProperty === 'function') style.removeProperty(key);
      else style.setProperty(key, '');
    }
  }

  // #237/#257: normalized paint/layout_sync optical tokens arrive top-level on
  // a component (hostOpticalBlendMode/hostMotion/hostForcedColors and the APCA
  // host fields). Merge them without mutating the incoming host object.
  const HOST_OPTICAL_COMPONENT_KEYS = [
    'hostBgRgb', 'hostPolarity', 'hostInkRgb', 'hostContrastLc', 'hostContrastTargetLc',
    'hostScrimRgb', 'hostScrimAlpha', 'hostScrim', 'hostOpticalBlendMode',
    'hostGlow', 'hostMotion', 'hostForcedColors',
  ];

  function hostApcaStateHasValues(apca) {
    if (!apca || typeof apca !== 'object' || Array.isArray(apca)) return false;
    return Boolean(parseApcaRgb(apca.inkRgb)
      || (parseApcaRgb(apca.scrimRgb) && (parseApcaAlpha(apca.scrimAlpha) ?? 0) > 0)
      || APCA_BLEND_MODES.includes(apca.blendMode)
      || parseApcaContrastLc(apca.contrastLc) !== null);
  }

  /** Validated optical-mode fail-open: invalid token / forcedColors / reduced token -> normal. */
  function effectiveHostOpticalBlendMode(source, fallbackMode) {
    const safeFallback = fallbackMode === null || fallbackMode === undefined
      ? null
      : (APCA_BLEND_MODES.includes(fallbackMode) ? fallbackMode : 'normal');
    if (!source || typeof source !== 'object' || Array.isArray(source)) return safeFallback;
    if (source.hostForcedColors === true || source.hostMotion === 'none') return 'normal';
    // Malformed accessibility flags must fail open too, never leave blending on.
    if (source.hostForcedColors !== undefined && typeof source.hostForcedColors !== 'boolean') return 'normal';
    if (source.hostMotion !== undefined && source.hostMotion !== 'full') return 'normal';
    if (source.hostOpticalBlendMode !== undefined) {
      return APCA_BLEND_MODES.includes(source.hostOpticalBlendMode) ? source.hostOpticalBlendMode : 'normal';
    }
    return safeFallback;
  }

  /**
   * Build the host theme source for a component from its persisted host object
   * (layout_sync snapshot wins) plus normalized #257 top-level optical tokens.
   * Invalid modes and token-declared forced-colors/reduced-motion fail open to
   * the single allowed 'normal' value instead of deriving a blend.
   */
  function hostThemeSource(component) {
    const record = component && typeof component === 'object' && !Array.isArray(component) ? component : {};
    const base = record.host && typeof record.host === 'object' && !Array.isArray(record.host) ? record.host : {};
    const source = { ...base };
    for (const key of HOST_OPTICAL_COMPONENT_KEYS) {
      if (source[key] === undefined && record[key] !== undefined) source[key] = record[key];
    }
    const mode = effectiveHostOpticalBlendMode(source, source.hostOpticalBlendMode === undefined ? null : source.hostOpticalBlendMode);
    if (mode === 'normal') source.hostOpticalBlendMode = 'normal';
    return source;
  }
  // </l1-contrast-pure>
  // <l1-stream-status-pure>
  // #237 hard gate 6: a begin/skeleton word may paint a frameless ink-only
  // first frame (<300ms) before any body delta/ready arrives. The skeleton is
  // purely decorative rows driven by --l1-apca-ink-rgb. After the first body
  // delta (or ready) it is replaced by the real content with no residual node.
  const STREAM_SKELETON_ROWS = 3;
  const STREAM_STATUS_LABEL_MAX_CHARS = 80;
  const STREAM_STATUS_SOURCES = ['degraded', 'backgroundJob', 'background_job'];

  function streamPhaseOf(component) {
    if (!component || typeof component !== 'object') return '';
    const semantics = component.semantics;
    if (!semantics || typeof semantics !== 'object') return '';
    const parameters = semantics.parameters;
    if (!parameters || typeof parameters !== 'object') return '';
    const raw = parameters.phase ?? parameters.streamPhase ?? parameters.stream_phase;
    return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  }

  function streamFlagActive(component) {
    if (!component || typeof component !== 'object') return false;
    if (component.streaming === true || component.pending === true) return true;
    const state = String(component.streamState ?? component.stream_state ?? '').trim().toLowerCase();
    return state === 'streaming' || state === 'pending' || state === 'skeleton';
  }

  /**
   * Returns true while the component is the pre-body streaming skeleton.
   * Precedence: explicit internal mirror -> semantics phase -> op code ->
   * streaming/pending flags. delta/ready always end the skeleton unless the
   * incoming semantics explicitly still say skeleton (a projection update).
   */
  function streamSkeletonActive(component) {
    if (!component || typeof component !== 'object') return false;
    if (component.__l1StreamSkeleton === true) return true;
    if (component.__l1StreamSkeleton === false) return false;
    const phase = streamPhaseOf(component);
    if (phase === 'skeleton' || phase === 'pending') return true;
    if (phase === 'streaming' || phase === 'ready') return false;
    const op = String(component.op ?? '').trim().toLowerCase();
    if (op === 'begin') return true;
    if (op === 'delta' || op === 'ready') return false;
    return streamFlagActive(component);
  }

  /** Pure state transition for one incoming render/layout message. */
  function streamSkeletonNext(previous, incoming) {
    const op = String(incoming && typeof incoming === 'object' ? incoming.op ?? 'upsert' : '').trim().toLowerCase();
    if (op === 'begin') return true;
    if (op === 'ready') return false;
    if (op === 'delta') {
      const phase = streamPhaseOf(incoming);
      if (phase === 'skeleton' || phase === 'pending') return true;
      return false;
    }
    if (op === 'upsert') {
      const phase = streamPhaseOf(incoming);
      if (phase === 'skeleton' || phase === 'pending') return true;
      if (phase === 'streaming' || phase === 'ready') return false;
      return streamFlagActive(incoming);
    }
    return streamSkeletonActive(previous);
  }

  function streamStatusState(value) {
    if (typeof value !== 'string') return '';
    const state = value.trim().toLowerCase();
    return state === 'background' || state === 'degraded' ? state : '';
  }

  function streamStatusLabel(value) {
    if (typeof value !== 'string') return '';
    let text = value;
    if (typeof text.normalize === 'function') text = text.normalize('NFC');
    text = text
      .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!text) return '';
    return text.length > STREAM_STATUS_LABEL_MAX_CHARS
      ? text.slice(0, STREAM_STATUS_LABEL_MAX_CHARS - 1) + '…'
      : text;
  }

  function streamStatusEtaMs(value) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
    return value;
  }

  function streamStatusEtaText(etaMs) {
    if (typeof etaMs !== 'number' || !Number.isFinite(etaMs) || etaMs <= 0) return '';
    const seconds = Math.ceil(etaMs / 1000);
    if (seconds < 60) return '~' + seconds + 's';
    const minutes = Math.ceil(seconds / 60);
    if (minutes < 60) return '~' + minutes + 'm';
    const hours = Math.ceil(minutes / 60);
    if (hours <= 24) return '~' + hours + 'h';
    return '>24h';
  }

  /**
   * Normalizes degraded / backgroundJob metadata into one lightweight hint.
   * Missing/false/invalid metadata returns null (callers must write no DOM).
   * Shape: { state: 'background' | 'degraded', label?, etaMs? }.
   */
  function normalizeBackgroundStatus(component) {
    if (!component || typeof component !== 'object') return null;
    let source = null;
    let state = '';
    let labelValue;
    let etaValue;
    for (const key of STREAM_STATUS_SOURCES) {
      const candidate = component[key];
      if (candidate === undefined || candidate === null || candidate === false) continue;
      if (candidate === true) {
        state = key === 'degraded' ? 'degraded' : 'background';
        source = key;
        break;
      }
      if (typeof candidate === 'string') {
        state = streamStatusState(candidate);
        if (state) { source = key; break; }
        continue;
      }
      if (typeof candidate === 'object' && !Array.isArray(candidate)) {
        const rawState = candidate.state ?? candidate.status;
        if (rawState !== undefined) {
          state = streamStatusState(rawState);
          if (!state) continue; // invalid explicit state -> ignore this metadata source
        } else {
          state = key === 'degraded' ? 'degraded' : 'background';
        }
        source = key;
        labelValue = candidate.label ?? candidate.message ?? candidate.title;
        etaValue = candidate.etaMs ?? candidate.eta_ms;
        break;
      }
    }
    if (!source || !state) return null;
    // A label/eta on backgroundJob may still be useful when degraded is the
    // boolean fallback; only fill blanks from later metadata sources.
    if (labelValue === undefined || etaValue === undefined) {
      for (const key of STREAM_STATUS_SOURCES) {
        const candidate = component[key];
        if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue;
        if (labelValue === undefined) labelValue = candidate.label ?? candidate.message ?? candidate.title;
        if (etaValue === undefined) etaValue = candidate.etaMs ?? candidate.eta_ms;
      }
    }
    const label = streamStatusLabel(labelValue);
    const etaMs = streamStatusEtaMs(etaValue);
    const prefix = state === 'degraded' ? 'Degraded mode' : 'Background';
    const text = [prefix, label, streamStatusEtaText(etaMs)].filter(Boolean).join(' · ');
    return { state, label, etaMs, text };
  }

  // </l1-stream-status-pure>

  // <l1-idiomorph-stream-pure>
  // #342 A2: after the initial skeleton-to-body settle, body-to-body stream deltas
  // morph the already-painted section in place instead of replacing the whole
  // block. Keep lifecycle-bound/interactive renderers on the remount path: their
  // event listeners and observers are attached per fresh node by buildContent().
  const IDIOMORPH_UNSAFE_STREAM_SELECTOR = 'button, input, textarea, select, a[href], canvas, svg, img, [contenteditable="true"], [data-hit-action], [data-l1-ui-component], [data-ui-key], .l1-math, .l1-math-inline, .l1-mermaid, .l1-live-surface, .l1-stream-skeleton';

  function streamMorphAllowed(component) {
    return Boolean(component && component.__l1StreamMorph === true && component.__l1StreamSkeleton !== true);
  }

  function streamMorphHasManagedState(scope) {
    if (!scope || typeof scope !== 'object') return true;
    if (typeof scope.__l1Dispose === 'function') return true;
    if (typeof scope.querySelector === 'function' && scope.querySelector(IDIOMORPH_UNSAFE_STREAM_SELECTOR)) return true;
    if (typeof scope.querySelectorAll === 'function') {
      for (const node of scope.querySelectorAll('*')) {
        if (node && typeof node.__l1Dispose === 'function') return true;
      }
    }
    return false;
  }

  function streamMorphSafe(existing, nextNode) {
    if (!existing || !nextNode) return false;
    if (existing.dataset && existing.dataset.streamState === 'skeleton') return false;
    if (streamMorphHasManagedState(existing) || streamMorphHasManagedState(nextNode)) return false;
    return true;
  }

  function morphStreamingSection(existing, nextNode) {
    if (typeof Idiomorph === 'undefined' || !Idiomorph || typeof Idiomorph.morph !== 'function') return false;
    try {
      Idiomorph.morph(existing, nextNode, {
        morphStyle: 'outerHTML',
        restoreFocus: true,
        ignoreActiveValue: true,
      });
      return true;
    } catch (error) {
      return false;
    }
  }
  // </l1-idiomorph-stream-pure>


  function hostLanguageTag(value) {
    if (typeof value !== 'string') return undefined;
    const tag = value.trim().replace(/_/g, '-');
    if (!tag || tag.length > 64 || !/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/.test(tag)) return undefined;
    return tag;
  }

  function applyTheme(theme = {}, options = {}) {
    const styleTheme = isPlainObject(theme.style) ? theme.style : {};
    const rgbInput = theme.hostBgRgb ?? theme.hostBackgroundRgb ?? theme.backgroundRgb ?? styleTheme.backgroundRgb ?? state.theme.hostBgRgb;
    const hostBgRgb = normalizeRgb(rgbInput, state.theme.hostBgRgb);
    const polarity = validHostPolarity(theme.hostPolarity) ?? validHostPolarity(theme.polarity) ?? polarityForRgb(hostBgRgb);
    const accentRgb = normalizeRgb(theme.accentRgb ?? styleTheme.accentRgb ?? state.theme.accentRgb, state.theme.accentRgb);
    const fontScale = clamp(Number(theme.fontScale ?? state.theme.fontScale) || 1, 0.75, 1.5);
    const language = hostLanguageTag(theme.lang ?? theme.language ?? theme.locale) ?? state.theme.lang;
    // #237/#251/#255: a theme with APCA fields replaces the APCA snapshot; a
    // new sampled background without them must not keep a stale ink/scrim.
    const apcaSource = [theme, styleTheme, isPlainObject(theme.tokens) ? theme.tokens : null]
      .find((candidate) => candidate && hostApcaPatchPresent(candidate));
    const backgroundThemeChanged = theme.hostBgRgb !== undefined || theme.hostBackgroundRgb !== undefined
      || theme.backgroundRgb !== undefined || styleTheme.backgroundRgb !== undefined
      || theme.hostPolarity !== undefined || theme.polarity !== undefined;
    let apca = state.theme.apca;
    const previousApcaHadValues = hostApcaStateHasValues(apca);
    if (apcaSource) {
      const resolvedApca = resolveHostApcaThemePatch(apcaSource);
      resolvedApca.blendMode = effectiveHostOpticalBlendMode(apcaSource, resolvedApca.blendMode);
      apca = {
        inkRgb: resolvedApca.inkRgb,
        scrimRgb: resolvedApca.scrimRgb,
        scrimAlpha: resolvedApca.scrimAlpha,
        contrastLc: resolvedApca.contrastLc,
        blendMode: resolvedApca.blendMode,
      };
    } else if (backgroundThemeChanged) {
      apca = { inkRgb: null, scrimRgb: null, scrimAlpha: 0, contrastLc: null, blendMode: null };
    }
    state.theme = {
      hostBgRgb,
      polarity: polarity === 'light' ? 'light' : 'dark',
      accentRgb,
      fontScale,
      lang: language,
      apca,
    };
    const rootEl = document.documentElement;
    if (language) rootEl.lang = language;
    rootEl.style.setProperty('--host-bg-rgb', hostBgRgb.join(', '));
    rootEl.style.setProperty('--host-polarity', state.theme.polarity);
    rootEl.style.setProperty('--l1-accent-rgb', accentRgb.join(', '));
    rootEl.style.setProperty('--l1-font-scale', String(fontScale));
    rootEl.style.setProperty('--l1-spatial-ink-rgb', spatialInkRgbForBackground(hostBgRgb).join(', '));
    // #257 zero-DOM change: no APCA/optical tokens before or after means never touch the style.
    if (previousApcaHadValues || hostApcaStateHasValues(state.theme.apca)) {
      applyHostApcaThemeVars(rootEl.style, state.theme.apca);
    }
    rootEl.dataset.polarity = state.theme.polarity;
    if (options.rerender) renderAll();
  }

  function applyComponentTheme(element, component) {
    const componentLang = hostLanguageTag(component.lang ?? component.language ?? component.locale
      ?? component.semantics?.parameters?.targetLocale ?? component.semantics?.parameters?.remapLocale);
    if (componentLang) element.lang = componentLang;
    else element.removeAttribute('lang');
    const style = isPlainObject(component.style) ? component.style : {};
    const host = hostThemeSource(component);
    const rgbInput = host.hostBgRgb ?? host.hostBackgroundRgb ?? host.backgroundRgb ?? style.backgroundRgb;
    const explicitPolarity = validHostPolarity(host.hostPolarity) ?? validHostPolarity(host.polarity)
      ?? validHostPolarity(style.polarity);
    if (rgbInput !== undefined) {
      const hostBgRgb = normalizeRgb(rgbInput, state.theme.hostBgRgb);
      const polarity = (explicitPolarity ?? polarityForRgb(hostBgRgb)) === 'light' ? 'light' : 'dark';
      element.style.setProperty('--host-bg-rgb', hostBgRgb.join(', '));
      element.style.setProperty('--host-polarity', polarity);
      element.dataset.polarity = polarity;
    } else {
      const polarity = explicitPolarity ?? state.theme.polarity;
      element.dataset.polarity = polarity;
      // Tokenless components keep zero style writes; an explicit per-component
      // polarity token still mirrors the root CSS-variable contract.
      if (explicitPolarity && element.style && typeof element.style.setProperty === 'function') {
        element.style.setProperty('--host-polarity', explicitPolarity);
      }
    }
    if (style.accentRgb !== undefined || host.accentRgb !== undefined) {
      const accentRgb = normalizeRgb(host.accentRgb ?? style.accentRgb, state.theme.accentRgb);
      element.style.setProperty('--l1-accent-rgb', accentRgb.join(', '));
    }
    // Live Surface (issue #91 gap 1): replace_in_place erases the dead pixels
    // underneath with an opaque paper-matched backdrop + feathered edges.
    const surfaceMode = String(component.surfaceMode ?? component.surface_mode ?? style.surfaceMode ?? 'margin');
    element.classList.toggle('l1-replace-in-place', surfaceMode === 'replace_in_place');
    if (style.textRgb !== undefined) {
      element.style.setProperty('--l1-ink-rgb', normalizeRgb(style.textRgb, state.theme.polarity === 'light' ? [22, 28, 38] : [242, 247, 255]).join(', '));
    }
    // #237/#251/#255/#257: re-render keeps the per-component APCA snapshot
    // persisted by layout_sync and consumes top-level normalized #257 optical
    // tokens via hostThemeSource(). Zero optical/APCA tokens means zero style
    // writes; a previous snapshot is explicitly cleared when tokens disappear.
    const hostApca = resolveHostApcaThemePatch(host);
    if (hostApcaStateHasValues(hostApca) || element.__l1ApcaApplied === true) {
      applyHostApcaThemeVars(element.style, resolveHostApcaThemePatch(host));
      element.__l1ApcaApplied = hostApcaStateHasValues(hostApca);
    }
    const fontScale = Number(host.fontScale ?? component.fontScale);
    if (Number.isFinite(fontScale)) element.style.setProperty('--l1-font-scale', String(clamp(fontScale, 0.75, 1.5)));
  }

  // Per-component polarity/accent (issue #124): a left-dark/right-light desktop can
  // show different host backgrounds in one frame, so optical blending, canvas
  // colors and selected states read the owning component's sampled theme.
  function componentPolarity(component) {
    const style = isPlainObject(component?.style) ? component.style : {};
    // #237/#257: normalized top-level host tokens are a valid per-component
    // theme source (hostThemeSource also merges them). Reading only
    // component.host here made figure/Mermaid themes fall back to the global
    // polarity, flipping the ink/images on a light/dark mixed desktop.
    const host = hostThemeSource(component);
    const rgbInput = host.hostBgRgb ?? host.hostBackgroundRgb ?? host.backgroundRgb ?? style.backgroundRgb;
    const explicit = validHostPolarity(host.hostPolarity) ?? validHostPolarity(host.polarity)
      ?? validHostPolarity(style.polarity);
    if (rgbInput !== undefined) {
      const hostBgRgb = normalizeRgb(rgbInput, state.theme.hostBgRgb);
      return (explicit ?? polarityForRgb(hostBgRgb)) === 'light' ? 'light' : 'dark';
    }
    return explicit ?? state.theme.polarity;
  }

  function componentAccentRgb(component) {
    const style = isPlainObject(component?.style) ? component.style : {};
    const host = isPlainObject(component?.host) ? component.host : {};
    return normalizeRgb(host.accentRgb ?? style.accentRgb ?? state.theme.accentRgb, state.theme.accentRgb);
  }

  // <l1-presence-pure>
  const PRESENCE_STATE_NAMES = ['idle', 'active', 'listening', 'processing'];

  /** Normalises external presence toggles (state names, booleans, common aliases). */
  function normalizePresenceState(value) {
    if (value === true) return 'active';
    if (value === false || value === null || value === undefined) return 'idle';
    const state = String(value).trim().toLowerCase();
    if (state === 'on' || state === 'true') return 'active';
    if (state === 'off' || state === 'false' || state === 'none') return 'idle';
    return PRESENCE_STATE_NAMES.includes(state) ? state : 'idle';
  }
  // </l1-presence-pure>

  let ambientPresenceState = 'idle';
  let ambientPresenceEnabled = true;

  /** Applies the ambient presence state to #l1-root's class/data hooks. */
  function applyAmbientPresence() {
    const activeState = ambientPresenceEnabled && ambientPresenceState !== 'idle' ? ambientPresenceState : '';
    for (const state of PRESENCE_STATE_NAMES) {
      root.classList.toggle('l1-presence-' + state, state === activeState);
    }
    if (activeState) root.dataset.presence = activeState;
    else delete root.dataset.presence;
    return { enabled: ambientPresenceEnabled, state: ambientPresenceState };
  }

  /** State hook for /settings: set('listening'), set(false), etc. */
  function setAmbientPresence(state, options = {}) {
    ambientPresenceState = normalizePresenceState(state);
    if (options && options.enabled !== undefined) ambientPresenceEnabled = Boolean(options.enabled);
    return applyAmbientPresence();
  }

  /** Config hook for /settings: { enabled?: boolean, state?: presence state }. */
  function configureAmbientPresence(options = {}) {
    if (options && options.enabled !== undefined) ambientPresenceEnabled = Boolean(options.enabled);
    if (options && options.state !== undefined) ambientPresenceState = normalizePresenceState(options.state);
    return applyAmbientPresence();
  }

  // <l1-motion-pure>
  // #237 accessibility: one MediaQueryList binding owns the reduced-motion
  // state. It mirrors the preference to the host root class + data-motion
  // attribute (used by the CSS motion gates) and is disposable so a new
  // initialization never leaves the old query listener behind.
  const REDUCED_MOTION_MEDIA_QUERY = '(prefers-reduced-motion: reduce)';

  let reducedMotionBinding = null;

  function createReducedMotionBinding(matchMediaFn, hostRoot, htmlRoot) {
    let query = null;
    if (typeof matchMediaFn === 'function') {
      try { query = matchMediaFn(REDUCED_MOTION_MEDIA_QUERY); } catch {}
    }
    let active = false;
    let listener = null;
    let listenerMode = '';
    let disposed = false;
    const apply = (matches) => {
      active = matches === true;
      if (hostRoot && hostRoot.classList) hostRoot.classList.toggle('l1-reduced-motion', active);
      if (hostRoot && hostRoot.dataset) hostRoot.dataset.motion = active ? 'reduced' : 'full';
      if (htmlRoot && htmlRoot !== hostRoot && htmlRoot.classList) {
        htmlRoot.classList.toggle('l1-reduced-motion', active);
      }
      return active;
    };
    const read = (event) => apply(event && typeof event.matches === 'boolean'
      ? event.matches
      : Boolean(query && query.matches === true));
    read(null);
    if (query) {
      if (typeof query.addEventListener === 'function') {
        listener = (event) => read(event);
        try {
          query.addEventListener('change', listener);
          listenerMode = 'event';
        } catch {
          listener = null;
        }
      }
      if (!listener && typeof query.addListener === 'function') {
        listener = (event) => read(event);
        try {
          query.addListener(listener);
          listenerMode = 'legacy';
        } catch {
          listener = null;
        }
      }
    }
    return {
      get active() { return active; },
      get mediaQuery() { return query; },
      dispose() {
        if (disposed) return;
        disposed = true;
        if (!listener || !query) return;
        try {
          if (listenerMode === 'event' && typeof query.removeEventListener === 'function') {
            query.removeEventListener('change', listener);
          } else if (listenerMode === 'legacy' && typeof query.removeListener === 'function') {
            query.removeListener(listener);
          }
        } catch {}
        listener = null;
        listenerMode = '';
      },
    };
  }

  function initializeReducedMotionPreference() {
    if (reducedMotionBinding) {
      try { reducedMotionBinding.dispose(); } catch {}
      reducedMotionBinding = null;
    }
    const matcher = typeof window.matchMedia === 'function'
      ? (query) => window.matchMedia(query)
      : null;
    reducedMotionBinding = createReducedMotionBinding(matcher, root, document.documentElement);
    return reducedMotionBinding;
  }

  function prefersReducedMotion() {
    return Boolean(reducedMotionBinding && reducedMotionBinding.active);
  }

  // #237 edge: preferences-contrast is a separate media feature from
  // forced-colors/reduced-motion. Mirror it to a root class + data contrast
  // hook so the host can raise APCA ink contrast without adding any panel or
  // border. Like the reduced-motion binding, the query listener is disposable
  // so re-initialization never leaks a previous MediaQueryList listener.
  const PREFERS_CONTRAST_MEDIA_QUERY = '(prefers-contrast: more)';
  let contrastPreferenceBinding = null;

  function createContrastPreferenceBinding(matchMediaFn, hostRoot, htmlRoot) {
    let query = null;
    if (typeof matchMediaFn === 'function') {
      try { query = matchMediaFn(PREFERS_CONTRAST_MEDIA_QUERY); } catch {}
    }
    let active = false;
    let listener = null;
    let listenerMode = '';
    let disposed = false;
    const apply = (matches) => {
      active = matches === true;
      if (hostRoot && hostRoot.classList) hostRoot.classList.toggle('l1-contrast-more', active);
      if (hostRoot && hostRoot.dataset) hostRoot.dataset.contrast = active ? 'more' : 'normal';
      if (htmlRoot && htmlRoot !== hostRoot && htmlRoot.classList) {
        htmlRoot.classList.toggle('l1-contrast-more', active);
      }
      return active;
    };
    const read = (event) => apply(event && typeof event.matches === 'boolean'
      ? event.matches
      : Boolean(query && query.matches === true));
    read(null);
    if (query) {
      if (typeof query.addEventListener === 'function') {
        listener = (event) => read(event);
        try {
          query.addEventListener('change', listener);
          listenerMode = 'event';
        } catch {
          listener = null;
        }
      }
      if (!listener && typeof query.addListener === 'function') {
        listener = (event) => read(event);
        try {
          query.addListener(listener);
          listenerMode = 'legacy';
        } catch {
          listener = null;
        }
      }
    }
    return {
      get active() { return active; },
      get mediaQuery() { return query; },
      dispose() {
        if (disposed) return;
        disposed = true;
        if (!listener || !query) return;
        try {
          if (listenerMode === 'event' && typeof query.removeEventListener === 'function') {
            query.removeEventListener('change', listener);
          } else if (listenerMode === 'legacy' && typeof query.removeListener === 'function') {
            query.removeListener(listener);
          }
        } catch {}
        listener = null;
        listenerMode = '';
      },
    };
  }

  function initializeContrastPreference() {
    if (contrastPreferenceBinding) {
      try { contrastPreferenceBinding.dispose(); } catch {}
      contrastPreferenceBinding = null;
    }
    const matcher = typeof window.matchMedia === 'function'
      ? (query) => window.matchMedia(query)
      : null;
    contrastPreferenceBinding = createContrastPreferenceBinding(matcher, root, document.documentElement);
    return contrastPreferenceBinding;
  }

  function prefersMoreContrast() {
    return Boolean(contrastPreferenceBinding && contrastPreferenceBinding.active);
  }
  // </l1-motion-pure>

  function rgbTupleCss(rgb) {
    return `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})`;
  }

  function paintId(component) {
    return String(component.id ?? component.streamId ?? component.cardId ?? '');
  }

  function rectFor(component) {
    if (isPlainObject(component.rect)) return component.rect;
    const x = finiteNumber(component.x);
    const y = finiteNumber(component.y);
    const width = finiteNumber(component.w ?? component.width);
    const height = finiteNumber(component.h ?? component.height);
    if ([x, y, width, height].every((value) => value !== null)) return { x, y, width, height };
    return null;
  }

  // Layout scale (issue #73/#91 measured on PMv2 host): WebView2 composition
  // output IS dpi-scaled, so paint/layout physical coordinates divide by DPR.
  // Mixed-DPI multi-monitor (issue #113): a component may carry its own
  // devicePixelRatio/layoutScale (and layout_sync patches may carry dpr) because
  // the monitor under a component is not necessarily the WebView's primary DPR.
  function layoutScale(component) {
    const explicit = finiteNumber(component?.devicePixelRatio ?? component?.layoutScale ?? component?.dpr);
    if (explicit !== null && explicit > 0.25 && explicit < 8) return explicit;
    return window.devicePixelRatio || 1;
  }

  function cssRect(rect, coordinateSpace, component) {
    const scale = coordinateSpace === 'viewportCssPixels' ? 1 : layoutScale(component);
    return {
      x: Number(rect.x) / scale,
      y: Number(rect.y) / scale,
      width: Number(rect.width) / scale,
      height: Number(rect.height) / scale,
    };
  }

  function applyPosition(element, component) {
    const rect = rectFor(component);
    if (!rect) {
      element.classList.add('is-flow');
      return;
    }
    const css = cssRect(rect, component.rectCoordinateSpace, component);
    element.style.left = `${css.x}px`;
    element.style.top = `${css.y}px`;
    element.style.width = `${Math.max(1, css.width)}px`;
    element.style.height = `${Math.max(1, css.height)}px`;
    element.classList.toggle('is-compact-x', css.width < 430);
    element.classList.toggle('is-compact-y', css.height < 245);
    element.classList.toggle('is-micro-y', css.height < 175);
    if (component.zIndex !== undefined) element.style.zIndex = String(Number(component.zIndex) || 0);
  }

  // <l1-catalog-wiring-pure>
  // Structured catalog transport (no new Rust PaintOperation kind required):
  //  - direct host spec: { type: <catalog type>, props: {...} }
  //  - diagram format envelope: kind:'diagram', diagram:{format:'ui_catalog', content:'{"type":"metric_strip","props":{...}}'}
  //  - diagram format type: kind:'diagram', diagram:{format:'inline_mask_text', content:'{"text":"..."}'}
  const CATALOG_TRANSPORT_FORMAT = 'ui_catalog';
  const CATALOG_SURFACE_DEFAULT = 'l1-host';
  const CATALOG_ACTION_TYPE = 'newtype.ui-action';

  function catalogPropsJson(text, label) {
    const source = String(text === undefined || text === null ? '' : text).trim();
    if (source.length === 0) return {};
    let parsed;
    try { parsed = JSON.parse(source); }
    catch (error) {
      throw new Error('invalid ' + label + ' JSON: ' + (error && error.message ? error.message : String(error)));
    }
    if (!isPlainObject(parsed)) throw new Error(label + ' JSON must be an object');
    return parsed;
  }

  function catalogSpecFromComponent(component, hasCatalogType) {
    if (!isPlainObject(component)) return null;
    const has = typeof hasCatalogType === 'function' ? hasCatalogType : () => false;
    // Diagram transport is checked first so a normalized component (whose type was
    // rewritten to the catalog type) can still decode fresh diagram.contentDelta.
    const diagram = component.diagram;
    if (isPlainObject(diagram) && typeof diagram.format === 'string') {
      const format = diagram.format.trim().toLowerCase();
      if (format === CATALOG_TRANSPORT_FORMAT || format === 'ui-catalog') {
        const parsed = catalogPropsJson(diagram.content !== undefined ? diagram.content : component.content, 'catalog spec');
        if (typeof parsed.type !== 'string' || parsed.type.trim().length === 0) {
          throw new Error('catalog spec JSON must include a non-empty string type');
        }
        const candidate = { type: parsed.type.trim(), props: isPlainObject(parsed.props) ? parsed.props : {} };
        if (typeof parsed.surfaceId === 'string' && parsed.surfaceId.length > 0) candidate.surfaceId = parsed.surfaceId;
        return candidate;
      }
      if (has(format)) {
        // diagram.content is authoritative when present (including streamed deltas);
        // direct component.props is only the fallback for a host-local spec object.
        let props;
        if (diagram.content !== undefined) props = catalogPropsJson(diagram.content, 'catalog props for ' + format);
        else props = component.props;
        if (typeof props === 'string') props = catalogPropsJson(props, 'catalog props for ' + format);
        if (props === undefined) props = {};
        if (!isPlainObject(props)) throw new Error('catalog props for ' + format + ' must be an object');
        return { type: format, props: props };
      }
    }
    const explicitType = typeof component.type === 'string' ? component.type : '';
    if (explicitType && has(explicitType)) {
      let props = component.props;
      if (typeof props === 'string') props = catalogPropsJson(props, 'catalog props for ' + explicitType);
      if (props !== undefined && !isPlainObject(props)) throw new Error('catalog props for ' + explicitType + ' must be an object');
      return { type: explicitType, props: props === undefined ? {} : props };
    }
    const envelope = isPlainObject(component.catalogSpec) ? component.catalogSpec : null;
    if (envelope && typeof envelope.type === 'string' && envelope.type.length > 0) {
      if (!isPlainObject(envelope.props)) throw new Error('catalogSpec.props must be an object');
      return { type: envelope.type, props: envelope.props };
    }
    return null;
  }

  function catalogSurfaceIdOf(component) {
    if (component && typeof component.surfaceId === 'string' && component.surfaceId.length > 0) return component.surfaceId;
    if (component && typeof component.surface_id === 'string' && component.surface_id.length > 0) return component.surface_id;
    return CATALOG_SURFACE_DEFAULT;
  }

  function catalogActionForwardPayload(detail) {
    if (!isPlainObject(detail)) return null;
    if (detail.type !== undefined && detail.type !== CATALOG_ACTION_TYPE) return null;
    const componentId = typeof detail.componentId === 'string' ? detail.componentId : '';
    const action = typeof detail.action === 'string' ? detail.action : '';
    if (componentId.length === 0 || action.length === 0) return null;
    return { cardId: componentId, action: action, data: detail };
  }
  // </l1-catalog-wiring-pure>

  function inferType(component) {
    const explicit = component.type ?? component.componentType;
    if (explicit) return String(explicit);
    if (component.quizDeck || component.quiz || component.kind === 'quiz') return 'quiz_card';
    if (component.chart) return 'chart';
    if (component.table) return 'table';
    if (typeof component.math === 'string' || component.kind === 'math' || component.kind === 'katex') return 'math';
    if (component.figure) {
      const format = String(component.figure.format ?? '').toLowerCase();
      if (format === 'mermaid') return 'mermaid';
      if (format === 'katex' || format === 'math') return 'math';
      if (format === 'html_fragment') return 'html_fragment';
      return 'figure';
    }
    if (component.visualCitation) return 'figure';
    const diagram = component.diagram;
    if (diagram && diagram.format) {
      const format = String(diagram.format).toLowerCase();
      if (format === 'calibration_target') return 'calibration-target';
      if (format === 'mermaid') return 'mermaid';
      if (format === 'katex') return 'math';
      if (format === 'html_fragment') return 'html_fragment';
      if (format === 'svg') return 'figure';
    }
    if (component.liveSurface || component.live_surface) return 'live_surface';
    if (component.kind === 'diagram') return 'diagram';
    return 'text';
  }

  function normalizeComponent(raw) {
    const component = { ...raw };
    component.id = paintId(component);
    component.type = inferType(component);
    component.content = String(component.content ?? '');
    delete component.__l1CatalogSpec;
    delete component.__l1CatalogError;
    if (typeof defaultCatalog !== 'undefined' && defaultCatalog && typeof defaultCatalog.has === 'function') {
      let candidate = null;
      try {
        candidate = catalogSpecFromComponent(component, (type) => defaultCatalog.has(type));
      } catch (error) {
        component.__l1CatalogError = error instanceof Error ? error.message : String(error);
        component.type = 'ui-catalog-error';
      }
      if (candidate) {
        if (defaultCatalog.has(candidate.type)) {
          component.__l1CatalogSpec = candidate;
          component.type = candidate.type;
          // Keep the normalized props on the stored host component so the double
          // normalize pass (mountComponent) is idempotent after diagram JSON decode.
          component.props = candidate.props;
          if (typeof candidate.surfaceId === 'string' && component.surfaceId === undefined) component.surfaceId = candidate.surfaceId;
        } else {
          component.__l1CatalogError = 'unknown UI catalog component type: ' + candidate.type;
          component.type = 'ui-catalog-error';
        }
      }
    }
    return component;
  }

  function mergeDefined(base, patch) {
    const out = { ...base };
    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined) out[key] = value;
    }
    return out;
  }

  function mergeStreamingComponent(incoming) {
    const id = paintId(incoming);
    const op = String(incoming.op ?? 'upsert');
    const existing = state.components.get(id);
    if (!existing || (op !== 'delta' && op !== 'ready')) {
      const fresh = normalizeComponent(incoming);
      fresh.__l1StreamSkeleton = streamSkeletonNext(existing, incoming);
      return fresh;
    }
    const merged = mergeDefined(existing, incoming);
    if (typeof incoming.contentDelta === 'string') {
      // The first body delta after begin must never prefix the old skeleton
      // label ('⋯'/'⋯ 0%'). Transform streams send content:'' + contentDelta,
      // but a delta may omit content or carry a body prefix: replace the stale
      // skeleton label in every skeleton->body transition.
      const replacingSkeleton = existing.__l1StreamSkeleton === true;
      const incomingPrefix = typeof incoming.content === 'string' ? incoming.content : '';
      merged.content = replacingSkeleton
        ? incomingPrefix + incoming.contentDelta
        : `${existing.content ?? ''}${incoming.contentDelta}`;
      // Standalone math blocks can stream through generic contentDelta: keep the
      // top-level math source in lockstep with the content field on every chunk.
      if (existing.type === 'math' && (typeof existing.math === 'string' || replacingSkeleton)) {
        merged.math = (typeof existing.math === 'string' ? existing.math : '') + incoming.contentDelta;
      }
    }
    if (typeof incoming.mathDelta === 'string') {
      const replacingSkeleton = existing.__l1StreamSkeleton === true;
      const baseMath = typeof existing.math === 'string' ? existing.math : '';
      merged.math = (replacingSkeleton && typeof incoming.math === 'string' ? incoming.math : baseMath)
        + incoming.mathDelta;
    }
    if (isPlainObject(incoming.diagram) && typeof incoming.diagram.contentDelta === 'string') {
      merged.diagram = {
        ...(existing.diagram ?? {}),
        ...incoming.diagram,
        content: `${existing.diagram?.content ?? ''}${incoming.diagram.contentDelta}`,
      };
    }
    const next = normalizeComponent(merged);
    // #237 hard gate 6: begin/skeleton stays pending until the first body
    // delta/ready. This internal mirror makes a stale begin semantics pointer
    // harmless after a plain delta (which may omit semantics entirely).
    next.__l1StreamSkeleton = streamSkeletonNext(existing, incoming);
    return next;
  }

  function appendRichText(target, text) {
    const source = String(text ?? '');
    const mathGeneration = (Number(target.__l1MathGeneration) || 0) + 1;
    target.__l1MathGeneration = mathGeneration;
    const segments = parseMathSegments(source);
    const hasMath = segments.some((segment) => segment.kind === 'math');
    // KaTeX is lazy-loaded (issue #124): if math tokens are present before the
    // vendor bundle arrives, show the plain fallback now and re-render once it lands.
    if (hasMath && !window.katex) {
      let pending;
      try { pending = ensureKatex(); } catch { pending = null; }
      if (pending && typeof pending.then === 'function') {
        Promise.resolve(pending).then((ok) => {
          // Do not replace a table cell that the user is actively editing (Round77 raw text contract).
          if (!ok || !target.isConnected || target.__l1MathDisposed === true
            || target.__l1MathGeneration !== mathGeneration
            || (target.dataset && target.dataset.editState === 'editing')) return;
          target.textContent = '';
          appendRichText(target, source);
          queueHitReport();
        }).catch(() => {});
      }
    }
    for (const segment of segments) {
      if (segment.kind === 'text') {
        target.appendChild(document.createTextNode(segment.text));
        continue;
      }
      const span = document.createElement('span');
      span.className = segment.displayMode ? 'l1-math-inline l1-math-block' : 'l1-math-inline';
      const rendered = renderKatexSanitized(segment.tex, segment.displayMode);
      if (rendered.ok) {
        span.innerHTML = rendered.html;
        span.dataset.mathStatus = 'rendered';
      } else {
        // Fail-closed: malformed, oversized, unsafe or unavailable math stays
        // bounded monospace plain text (textContent, never HTML).
        span.classList.add(KATEX_FALLBACK_CLASS);
        span.textContent = katexFallbackText(segment.raw);
        span.dataset.mathStatus = rendered.reason ?? 'fallback';
      }
      ensureMathDispose(span);
      target.appendChild(span);
    }
  }

  function appendTableCellMath(td, text) {
    const source = String(text ?? '');
    // Fast path: plain cells never pay for delimiter tokenization.
    if (!/\$|\\\(|\\\[/.test(source)) return;
    const segments = parseMathSegments(source);
    if (!segments.some((segment) => segment.kind === 'math')) return;
    td.textContent = '';
    appendRichText(td, source);
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function hit(node, action, regionId, extra = {}) {
    node.dataset.hitAction = action;
    node.dataset.hitId = regionId;
    for (const [key, value] of Object.entries(extra)) {
      if (value !== undefined) node.dataset[key] = String(value);
    }
    return node;
  }

  // <l1-quiz-guard-pure>
  // #73/#237 quiz boundary: model payloads are validated before any button or
  // question DOM exists. Malformed, duplicated or oversized questions/options
  // fail closed to one plain-text rejection notice (no opaque panel/border);
  // no raw option/child text ever reaches innerHTML.
  const QUIZ_MAX_QUESTIONS = 64;
  const QUIZ_MAX_OPTIONS = 12;
  const QUIZ_MAX_QUESTION_CHARS = 2000;
  const QUIZ_MAX_OPTION_LABEL_CHARS = 500;
  const QUIZ_MAX_HINT_CHARS = 1000;
  const QUIZ_MAX_EXPLANATION_CHARS = 2000;
  const QUIZ_MAX_ID_CHARS = 128;

  function quizIsRecord(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  }

  function quizInvalid(reason) {
    return { ok: false, reason, questions: [], currentIndex: 0 };
  }

  function quizNormalizeId(value, fallback) {
    if (value === undefined || value === null) return fallback;
    if (typeof value !== 'string') return null;
    const text = value.trim();
    if (!text || text.length > QUIZ_MAX_ID_CHARS || /[\u0000-\u001f\u007f]/.test(text)) return null;
    return text;
  }

  function quizProgressPercent(index, total) {
    const count = Number(total);
    if (!Number.isFinite(count) || count <= 0) return 0;
    const value = Number(index);
    if (!Number.isFinite(value)) return 0;
    const clipped = Math.max(0, Math.min(count - 1, Math.trunc(value)));
    return ((clipped + 1) / count) * 100;
  }

  function normalizeQuizQuestions(component) {
    const rootComponent = quizIsRecord(component) ? component : null;
    if (!rootComponent) return quizInvalid('payload');
    const rawDeck = rootComponent.quizDeck;
    const rawSingle = rootComponent.quiz;
    if (rawDeck !== undefined && rawDeck !== null && !quizIsRecord(rawDeck)) return quizInvalid('payload');
    if (rawSingle !== undefined && rawSingle !== null && !quizIsRecord(rawSingle)) return quizInvalid('payload');
    let rawQuestions;
    if (quizIsRecord(rawDeck) && Array.isArray(rawDeck.questions)) rawQuestions = rawDeck.questions;
    else if (quizIsRecord(rawSingle)) rawQuestions = [rawSingle];
    else if (quizIsRecord(rawDeck)) return quizInvalid('questions');
    else return quizInvalid('empty');
    if (!Array.isArray(rawQuestions)) return quizInvalid('questions');
    if (rawQuestions.length === 0) return quizInvalid('empty');
    if (rawQuestions.length > QUIZ_MAX_QUESTIONS) return quizInvalid('questions');
    const questions = [];
    const seenQuestionIds = new Set();
    for (let questionIndex = 0; questionIndex < rawQuestions.length; questionIndex += 1) {
      const question = rawQuestions[questionIndex];
      if (!quizIsRecord(question)) return quizInvalid('question');
      const id = quizNormalizeId(question.id, 'q' + (questionIndex + 1));
      if (!id || seenQuestionIds.has(id)) return quizInvalid('question-id');
      seenQuestionIds.add(id);
      const rawQuestionText = question.question !== undefined ? question.question : question.prompt;
      if (typeof rawQuestionText !== 'string') return quizInvalid('question');
      if (rawQuestionText.length > QUIZ_MAX_QUESTION_CHARS) return quizInvalid('question-length');
      const questionText = rawQuestionText.trim();
      if (!questionText) return quizInvalid('question-empty');
      if (question.multiSelect !== undefined && typeof question.multiSelect !== 'boolean') return quizInvalid('flags');
      if (question.instantFeedback !== undefined && typeof question.instantFeedback !== 'boolean') return quizInvalid('flags');
      if (!Array.isArray(question.options)) return quizInvalid('options');
      if (question.options.length < 2 || question.options.length > QUIZ_MAX_OPTIONS) return quizInvalid('options');
      const options = [];
      const seenOptionIds = new Set();
      for (let optionIndex = 0; optionIndex < question.options.length; optionIndex += 1) {
        const option = question.options[optionIndex];
        if (!quizIsRecord(option)) return quizInvalid('option');
        const optionId = quizNormalizeId(option.id, 'o' + (optionIndex + 1));
        if (!optionId || seenOptionIds.has(optionId)) return quizInvalid('option-id');
        seenOptionIds.add(optionId);
        const rawLabel = option.label !== undefined ? option.label : option.text;
        if (typeof rawLabel !== 'string') return quizInvalid('option-label');
        if (rawLabel.length > QUIZ_MAX_OPTION_LABEL_CHARS) return quizInvalid('option-label-length');
        const label = rawLabel.trim();
        if (!label) return quizInvalid('option-label-empty');
        options.push({ id: optionId, label });
      }
      let correctIds = null;
      if (question.correctIds !== undefined || question.correctId !== undefined) {
        const rawCorrect = question.correctIds !== undefined ? question.correctIds : [question.correctId];
        if (!Array.isArray(rawCorrect) || rawCorrect.length > QUIZ_MAX_OPTIONS) return quizInvalid('correct-ids');
        const valid = [];
        for (const rawId of rawCorrect) {
          if (typeof rawId !== 'string' || !rawId.trim() || rawId.length > QUIZ_MAX_ID_CHARS) return quizInvalid('correct-ids');
          if (seenOptionIds.has(rawId.trim()) && !valid.includes(rawId.trim())) valid.push(rawId.trim());
        }
        correctIds = valid.length ? valid : null;
      }
      if (question.hint !== undefined && typeof question.hint !== 'string') return quizInvalid('hint');
      if (question.hint !== undefined && question.hint.length > QUIZ_MAX_HINT_CHARS) return quizInvalid('hint-length');
      if (question.explanation !== undefined && typeof question.explanation !== 'string') return quizInvalid('explanation');
      if (question.explanation !== undefined && question.explanation.length > QUIZ_MAX_EXPLANATION_CHARS) return quizInvalid('explanation-length');
      questions.push({
        id,
        question: questionText,
        options,
        multiSelect: question.multiSelect === true,
        instantFeedback: question.instantFeedback === true,
        correctIds,
        hint: question.hint !== undefined ? question.hint : '',
        explanation: question.explanation !== undefined ? question.explanation : '',
      });
    }

    const rawIndex = quizIsRecord(rawDeck) ? rawDeck.currentIndex : rootComponent.currentIndex;
    let currentIndex = 0;
    if (rawIndex !== undefined && rawIndex !== null) {
      if (typeof rawIndex !== 'number' || !Number.isFinite(rawIndex)) return quizInvalid('index');
      currentIndex = Math.max(0, Math.min(questions.length - 1, Math.trunc(rawIndex)));
    }
    return { ok: true, reason: '', questions, currentIndex };
  }
  function quizKeyboardOptionIndex(key, optionCount) {
    if (typeof key !== 'string' || key.length !== 1) return -1;
    const count = Number(optionCount);
    if (!Number.isFinite(count) || count <= 0) return -1;
    let index = -1;
    if (key >= '1' && key <= '9') index = key.charCodeAt(0) - 49;
    else if (key === '0') index = 9;
    else if (/^[a-z]$/i.test(key)) index = key.toLowerCase().charCodeAt(0) - 97;
    return index >= 0 && index < Math.floor(count) ? index : -1;
  }

  // Selection ids are option-id references, never numeric or array indices. Drop
  // stale/forged/duplicate ids before the state is used for rendering or scoring.
  function pruneQuizSelectionState(qs, question) {
    if (!qs || !quizIsRecord(question) || !Array.isArray(question.options)) return [];
    if (!qs.selections || typeof qs.selections.get !== 'function' || typeof qs.selections.set !== 'function') return [];
    const valid = new Set();
    for (const option of question.options) {
      if (quizIsRecord(option) && typeof option.id === 'string' && option.id) valid.add(option.id);
    }
    const raw = qs.selections.get(question.id);
    if (raw === undefined) return [];
    const cleaned = [];
    const seen = new Set();
    if (Array.isArray(raw)) {
      for (const id of raw) {
        if (typeof id === 'string' && valid.has(id) && !seen.has(id)) {
          seen.add(id);
          cleaned.push(id);
        }
      }
    }
    if (!Array.isArray(raw) || cleaned.length !== raw.length
      || cleaned.some((value, index) => value !== raw[index])) {
      qs.selections.set(question.id, cleaned);
    }
    return cleaned;
  }
  // </l1-quiz-guard-pure>

  function quizState(id, questionCount, initialIndex) {
    let current = state.quiz.get(id);
    if (!current || typeof current !== 'object' || Array.isArray(current)) {
      current = {
        index: initialIndex,
        selections: new Map(),
        submitted: new Map(),
        hints: new Set(),
        score: { good: 0, bad: 0 },
      };
      state.quiz.set(id, current);
    }
    if (!current.selections || typeof current.selections.get !== 'function'
      || typeof current.selections.set !== 'function' || typeof current.selections.delete !== 'function') {
      current.selections = new Map();
    }
    if (!current.submitted || typeof current.submitted.get !== 'function'
      || typeof current.submitted.set !== 'function' || typeof current.submitted.delete !== 'function') {
      current.submitted = new Map();
    }
    if (!current.hints || typeof current.hints.has !== 'function'
      || typeof current.hints.add !== 'function' || typeof current.hints.delete !== 'function') {
      current.hints = new Set();
    }
    for (const [key, value] of [...current.submitted]) {
      if (!quizIsRecord(value)) current.submitted.delete(key);
    }
    if (!Number.isFinite(Number(current.index))) current.index = initialIndex;
    current.index = clamp(Math.trunc(Number(current.index) || 0), 0, Math.max(0, questionCount - 1));
    const rawScore = isPlainObject(current.score) ? current.score : {};
    const safeCount = (value) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
    current.score = { good: safeCount(rawScore.good), bad: safeCount(rawScore.bad) };
    return current;
  }

  function sameSelection(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    const aa = [...a].sort();
    const bb = [...b].sort();
    return aa.every((value, index) => value === bb[index]);
  }

  function refreshComponent(id) {
    const component = state.components.get(id);
    if (component) mountComponent(component);
  }

  function submitQuiz(component, question, questionIndex) {
    // Keep the deck's clamped current question; using a synthetic count of 1
    // here used to snap every multi-question submit back to the first question.
    const submittedIndex = Number.isFinite(Number(questionIndex)) ? Math.max(0, Math.trunc(Number(questionIndex))) : 0;
    const qs = quizState(component.id, Math.max(1, submittedIndex + 1), submittedIndex);
    if (qs.submitted.has(question.id)) return;
    const selected = pruneQuizSelectionState(qs, question);
    let correct;
    if (question.correctIds) {
      correct = sameSelection(selected, question.correctIds);
      if (correct) qs.score.good += 1;
      else qs.score.bad += 1;
    }
    qs.submitted.set(question.id, { selected: [...selected], correct });
    sendUiEvent(component.id, 'quiz_submit', {
      selectedIds: [...selected],
      questionId: question.id,
      questionIndex,
      correct,
      latencyMs: 0,
    });
  }

  function renderQuiz(component) {
    const normalized = normalizeQuizQuestions(component);
    const surface = el('div', 'l1-quiz l1-surface l1-interactive');
    if (!normalized.ok) {
      surface.dataset.quizStatus = 'invalid';
      if (typeof state !== 'undefined' && state && state.quiz && typeof state.quiz.delete === 'function'
        && component && component.id !== undefined) {
        state.quiz.delete(String(component.id));
      }
      const rejection = el('div', 'l1-error l1-payload-rejected', 'quiz payload was rejected: ' + normalized.reason);
      rejection.dataset.quizReason = normalized.reason;
      surface.appendChild(rejection);
      return surface;
    }
    const { questions, currentIndex } = normalized;
    const qs = quizState(component.id, questions.length, currentIndex);
    const questionIds = new Set(questions.map((item) => item.id));
    for (const key of [...qs.selections.keys()]) if (!questionIds.has(key)) qs.selections.delete(key);
    for (const key of [...qs.submitted.keys()]) if (!questionIds.has(key)) qs.submitted.delete(key);
    for (const key of [...qs.hints]) if (!questionIds.has(key)) qs.hints.delete(key);
    if (component.quizDeck && Number.isInteger(component.quizDeck.currentIndex)) {
      const incomingDeckIndex = component.quizDeck.currentIndex;
      if (qs.deckIndex !== incomingDeckIndex) {
        qs.index = clamp(incomingDeckIndex, 0, questions.length - 1);
        qs.deckIndex = incomingDeckIndex;
      }
    } else if (component.quizDeck) {
      qs.deckIndex = undefined;
    }
    const question = questions[qs.index];
    for (const item of questions) pruneQuizSelectionState(qs, item);
    const submitted = qs.submitted.get(question.id);
    const selected = new Set(pruneQuizSelectionState(qs, question));

    const quizListeners = [];
    const listen = (node, type, handler) => {
      if (!node || typeof node.addEventListener !== 'function') return;
      node.addEventListener(type, handler);
      quizListeners.push({ node, type, handler });
    };
    const disposeQuizListeners = () => {
      for (const entry of quizListeners) {
        try {
          if (typeof entry.node.removeEventListener === 'function') entry.node.removeEventListener(entry.type, entry.handler);
        } catch {}
      }
      quizListeners.length = 0;
      if (surface.__l1Dispose === disposeQuizListeners) surface.__l1Dispose = null;
    };
    surface.__l1Dispose = disposeQuizListeners;

    const chooseOption = (option) => {
      if (!option || qs.submitted.has(question.id)) return;
      const current = new Set(pruneQuizSelectionState(qs, question));
      if (question.multiSelect) {
        if (current.has(option.id)) current.delete(option.id);
        else current.add(option.id);
      } else {
        current.clear();
        current.add(option.id);
      }
      qs.selections.set(question.id, [...current]);
      sendUiEvent(component.id, question.multiSelect ? 'quiz_toggle_option' : 'quiz_select_option', {
        selectedIds: [...current],
        questionId: question.id,
        questionIndex: qs.index,
        optionId: option.id,
      });
      if (question.instantFeedback && !question.multiSelect) submitQuiz(component, question, qs.index);
      refreshComponent(component.id);
    };

    const goToQuestion = (targetIndex, action) => {
      const requested = Number.isFinite(Number(targetIndex)) ? Math.trunc(Number(targetIndex)) : qs.index;
      const bounded = clamp(requested, 0, questions.length - 1);
      if (bounded === qs.index) return;
      qs.index = bounded;
      sendUiEvent(component.id, action, { questionIndex: qs.index });
      refreshComponent(component.id);
    };

    const top = el('div', 'l1-quiz-topline');
    const progress = el('div', 'l1-progress');
    const progressBar = el('span');
    progressBar.style.width = `${quizProgressPercent(qs.index, questions.length)}%`;
    progress.appendChild(progressBar);
    top.appendChild(progress);
    top.appendChild(el('div', 'l1-quiz-count', `${qs.index + 1} / ${questions.length}`));
    const score = el('div', 'l1-quiz-score');
    score.appendChild(el('span', 'l1-score-pill bad', `× ${qs.score.bad}`));
    score.appendChild(el('span', 'l1-score-pill good', `✓ ${qs.score.good}`));
    top.appendChild(score);
    surface.appendChild(top);

    const main = el('div', 'l1-quiz-main');
    const questionNode = hit(el('div', 'l1-quiz-question'), 'inspect', `${question.id}:prompt`);
    appendRichText(questionNode, question.question);
    main.appendChild(questionNode);

    const optionsNode = el('div', 'l1-quiz-options');
    question.options.forEach((option, optionIndex) => {
      const optionButton = el('button', 'l1-quiz-option');
      optionButton.type = 'button';
      hit(optionButton, question.multiSelect ? 'quiz_toggle_option' : 'quiz_select_option', `${question.id}:${option.id}`, { optionId: option.id, questionId: question.id });
      const key = el('span', 'l1-option-key', String.fromCharCode(65 + optionIndex));
      const label = el('span', 'l1-option-label');
      appendRichText(label, option.label);
      const mark = el('span', 'l1-option-state', selected.has(option.id) ? (question.multiSelect ? '◼' : '●') : '');
      optionButton.append(key, label, mark);
      if (selected.has(option.id)) optionButton.classList.add('is-selected');
      if (submitted && question.correctIds) {
        if (question.correctIds.includes(option.id)) optionButton.classList.add('is-correct');
        else if (selected.has(option.id)) optionButton.classList.add('is-incorrect');
      }
      optionButton.setAttribute('aria-pressed', selected.has(option.id) ? 'true' : 'false');
      if (submitted) {
        optionButton.disabled = true;
      } else {
        listen(optionButton, 'click', () => chooseOption(option));
      }
      optionsNode.appendChild(optionButton);
    });
    main.appendChild(optionsNode);
    surface.appendChild(main);

    if (question.hint && qs.hints.has(question.id)) {
      const hintNode = el('div', 'l1-quiz-hint');
      appendRichText(hintNode, question.hint);
      surface.appendChild(hintNode);
    }

    const feedback = el('div', 'l1-quiz-feedback');
    feedback.setAttribute('aria-live', 'polite');
    if (submitted) {
      if (submitted.correct === true) {
        feedback.classList.add('good');
        feedback.textContent = question.explanation || 'Correct.';
      } else if (submitted.correct === false) {
        feedback.classList.add('bad');
        feedback.textContent = question.explanation || 'Not quite — review the hint and try the next one.';
      } else {
        feedback.textContent = 'Response recorded.';
      }
    }
    surface.appendChild(feedback);

    const actions = el('div', 'l1-quiz-actions');
    const nav = el('div', 'l1-quiz-navgroup');
    const prev = hit(el('button', 'l1-nav', '‹ 上一张'), 'quiz_previous', 'nav:previous');
    const next = hit(el('button', 'l1-nav', '下一个 ›'), 'quiz_next', 'nav:next');
    prev.type = next.type = 'button';
    prev.disabled = qs.index === 0;
    next.disabled = qs.index >= questions.length - 1;
    listen(prev, 'click', () => goToQuestion(qs.index - 1, 'quiz_previous'));
    listen(next, 'click', () => goToQuestion(qs.index + 1, 'quiz_next'));
    nav.append(prev, next);
    actions.appendChild(nav);

    const right = el('div', 'l1-quiz-navgroup');
    if (question.hint) {
      const hintButton = hit(el('button', 'l1-hint-toggle', qs.hints.has(question.id) ? '提示 ∧' : '提示 ∨'), 'quiz_toggle_hint', `${question.id}:hint`);
      hintButton.type = 'button';
      listen(hintButton, 'click', () => {
        if (qs.hints.has(question.id)) qs.hints.delete(question.id);
        else qs.hints.add(question.id);
        sendUiEvent(component.id, 'quiz_toggle_hint', { questionId: question.id, expanded: qs.hints.has(question.id) });
        refreshComponent(component.id);
      });
      right.appendChild(hintButton);
    }
    if (!question.instantFeedback) {
      const submit = hit(el('button', 'l1-submit', submitted ? '已提交' : '提交'), 'quiz_submit', `${question.id}:submit`);
      submit.type = 'button';
      submit.disabled = Boolean(submitted) || selected.size === 0;
      listen(submit, 'click', () => {
        if (submitted || qs.submitted.has(question.id)) return;
        submitQuiz(component, question, qs.index);
        refreshComponent(component.id);
      });
      right.appendChild(submit);
    }
    actions.appendChild(right);
    surface.appendChild(actions);

    // Keyboard shortcuts are scoped to the quiz surface (never a window/global
    // listener and never a focus() call). Letter/digit selection is bounded by
    // the current option count; arrows use the same clamped nav path as clicks.
    listen(surface, 'keydown', (event) => {
      if (!event || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        const target = qs.index + (event.key === 'ArrowLeft' ? -1 : 1);
        if (target < 0 || target >= questions.length) return;
        event.preventDefault();
        goToQuestion(target, event.key === 'ArrowLeft' ? 'quiz_previous' : 'quiz_next');
        return;
      }
      if (event.repeat || qs.submitted.has(question.id)) return;
      const shortcut = quizKeyboardOptionIndex(event.key, question.options.length);
      if (shortcut < 0) return;
      event.preventDefault();
      chooseOption(question.options[shortcut]);
    });
    return surface;
  }

  function svgNode(name, attrs = {}) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', name);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
    return node;
  }

  function normalizeChart(component) {
    const spec = isPlainObject(component) && isPlainObject(component.chart) ? component.chart : {};
    const rawSeries = Array.isArray(spec.series) ? spec.series : [];
    const series = [];
    for (let index = 0; index < rawSeries.length; index += 1) {
      const entry = rawSeries[index];
      // #73/#99 edge: a malformed/null series entry used to throw
      // "Cannot read properties of null" and fail the whole chart render.
      if (!isPlainObject(entry)) continue;
      const values = (Array.isArray(entry.values) ? entry.values : []).map((value) => {
        if (typeof value === 'number' && Number.isFinite(value)) return value;
        if (typeof value === 'string' && value.trim() !== '') {
          const parsed = Number(value);
          return Number.isFinite(parsed) ? parsed : 0;
        }
        return 0;
      });
      if (!values.length) continue;
      series.push({ label: String(entry.label ?? `Series ${index + 1}`), values });
    }
    const pointCount = series.length ? series[0].values.length : 0;
    if (pointCount > 0) {
      for (const entry of series) {
        if (entry.values.length > pointCount) entry.values = entry.values.slice(0, pointCount);
      }
    }
    return {
      chartType: spec.chartType === 'bar' ? 'bar' : 'line',
      series,
      xLabel: String(spec.xLabel ?? ''),
      yLabel: String(spec.yLabel ?? ''),
      xCategories: Array.isArray(spec.xCategories) ? spec.xCategories.map(String) : [],
    };
  }

  function formatChartValue(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
    if (Math.abs(value) >= 10000) return `${(value / 10000).toFixed(value >= 100000 ? 0 : 1)} 万`;
    if (Math.abs(value) >= 100) return value.toFixed(0);
    return value.toFixed(Math.abs(value) < 10 ? 2 : 1).replace(/\.0+$/, '');
  }

  // <l1-chart-scrub-pure>
  // #237 frameless chart pointer scrubbing: pure index/range math and a single
  // rAF coalescer. The emitter holds at most one pending payload per frame so
  // pointermove storms never translate into one IPC message per event.
  function chartScrubIndexFromRatio(ratio, count) {
    const total = Math.max(0, Math.floor(Number(count) || 0));
    if (total <= 1) return 0;
    const r = Number(ratio);
    if (!Number.isFinite(r)) return 0;
    return Math.max(0, Math.min(total - 1, Math.round(r * (total - 1))));
  }

  function chartScrubRange(startIndex, endIndex, count) {
    const total = Math.max(0, Math.floor(Number(count) || 0));
    if (total < 1) return { startIndex: 0, endIndex: 0 };
    const a = Math.max(0, Math.min(total - 1, Math.round(Number(startIndex) || 0)));
    const b = Math.max(0, Math.min(total - 1, Math.round(Number(endIndex) || 0)));
    return a <= b ? { startIndex: a, endIndex: b } : { startIndex: b, endIndex: a };
  }

  function chartScrubSelection(mode, anchorIndex, currentIndex, count) {
    if (mode !== 'range') return { mode: 'scrub', rangeStart: null, rangeEnd: null };
    const range = chartScrubRange(anchorIndex, currentIndex, count);
    return { mode: 'range', rangeStart: range.startIndex, rangeEnd: range.endIndex };
  }

  function chartScrubIsEscape(key) {
    const name = String(key || '').toLowerCase();
    return name === 'escape' || name === 'esc';
  }

  function createChartScrubCoalescer(send, scheduleFrame, cancelFrame) {
    let pending = null;
    let frame = 0;
    let closed = false;
    const flush = () => {
      frame = 0;
      if (closed || pending === null) return false;
      const payload = pending;
      pending = null;
      send(payload);
      return true;
    };
    return {
      queue(payload) {
        if (closed) return false;
        pending = payload;
        if (!frame) {
          frame = scheduleFrame(() => {
            frame = 0;
            flush();
          });
          if (!frame) flush();
        }
        return true;
      },
      flush() {
        if (closed) return false;
        if (frame) {
          cancelFrame(frame);
          frame = 0;
        }
        return flush();
      },
      dispose() {
        closed = true;
        pending = null;
        if (frame) {
          cancelFrame(frame);
          frame = 0;
        }
      },
      getPending() { return pending; },
      isScheduled() { return frame !== 0; },
    };
  }
  // </l1-chart-scrub-pure>

  // Exactly one chart scrub gesture may be active at a time. The cancel hook is
  // installed only while a chart pointer is captured; it is cleared by
  // finish/pointercancel/Esc/dispose and lets the global spatial Escape guard
  // yield instead of clearing selection underneath the chart.
  let activeChartScrubCancel = null;

  function cancelActiveChartScrub() {
    const cancel = activeChartScrubCancel;
    activeChartScrubCancel = null;
    if (!cancel) return false;
    try { cancel(); } catch {}
    return true;
  }


  function renderChart(component) {
    const spec = normalizeChart(component);
    const wrap = el('div', 'l1-chart l1-surface l1-interactive');
    if (!spec.series.length) {
      wrap.appendChild(el('div', 'l1-error', 'chart payload contains no series values'));
      return wrap;
    }
    const primary = spec.series[0];
    const count = primary.values.length;
    // Avoid Math.min/Math.max array spread on large/malformed series and
    // include the zero baseline only on the min side (preserves the axis scale).
    const allValues = spec.series.flatMap((series) => series.values);
    let min = 0;
    let max = -Infinity;
    for (const value of allValues) {
      if (typeof value !== 'number' || !Number.isFinite(value)) continue;
      if (value < min) min = value;
      if (value > max) max = value;
    }
    if (!Number.isFinite(max)) { min = 0; max = 1; }
    else if (max === min) max = min + 1;
    const width = 640;
    const height = 320;
    const margin = { left: 46, right: 18, top: 18, bottom: 40 };
    const plotW = width - margin.left - margin.right;
    const plotH = height - margin.top - margin.bottom;
    const xAt = (index) => margin.left + (count === 1 ? plotW / 2 : (index / (count - 1)) * plotW);
    const yAt = (value) => margin.top + (1 - (value - min) / (max - min)) * plotH;

    const kpi = el('div', 'l1-chart-kpi');
    const kpiValue = el('div', 'l1-chart-value', formatChartValue(primary.values[count - 1]));
    const labelText = spec.xCategories[count - 1] ?? `${spec.xLabel || 'x'} ${count}`;
    const kpiLabel = el('div', 'l1-chart-label', `${primary.label} · ${labelText}`);
    kpi.append(kpiValue, kpiLabel);
    wrap.appendChild(kpi);

    const svg = svgNode('svg', { viewBox: `0 0 ${width} ${height}`, class: 'l1-chart-svg', role: 'img' });
    for (let tick = 0; tick <= 4; tick += 1) {
      const y = margin.top + (tick / 4) * plotH;
      svg.appendChild(svgNode('line', { x1: margin.left, x2: width - margin.right, y1: y, y2: y, class: 'l1-chart-grid' }));
      const label = svgNode('text', { x: margin.left - 8, y: y + 4, 'text-anchor': 'end', class: 'l1-chart-axis-label' });
      label.textContent = formatChartValue(max - (tick / 4) * (max - min));
      svg.appendChild(label);
    }
    const xLabelCount = Math.min(count, 6);
    for (let tick = 0; tick < xLabelCount; tick += 1) {
      const index = Math.round((tick / Math.max(1, xLabelCount - 1)) * (count - 1));
      const label = svgNode('text', { x: xAt(index), y: height - 14, 'text-anchor': 'middle', class: 'l1-chart-axis-label' });
      label.textContent = spec.xCategories[index] ?? String(index + 1);
      svg.appendChild(label);
    }

    if (spec.chartType === 'bar') {
      const band = plotW / count;
      primary.values.forEach((value, index) => {
        const barWidth = Math.max(5, band * 0.52);
        const x = margin.left + index * band + (band - barWidth) / 2;
        const zeroY = yAt(0);
        const y = Math.min(yAt(value), zeroY);
        const bar = svgNode('rect', {
          x, y, width: barWidth, height: Math.max(1, Math.abs(zeroY - yAt(value))), rx: 3, class: 'l1-chart-bar', 'data-hit-action': 'chart_inspect', 'data-hit-id': `point:${index}`, 'data-index': index,
        });
        svg.appendChild(bar);
      });
    } else {
      spec.series.forEach((series, seriesIndex) => {
        const points = series.values.map((value, index) => `${xAt(index)},${yAt(value)}`).join(' ');
        if (seriesIndex === 0) {
          const area = svgNode('polygon', {
            points: `${margin.left},${yAt(0)} ${points} ${xAt(series.values.length - 1)},${yAt(0)}`,
            class: 'l1-chart-area',
          });
          svg.appendChild(area);
        }
        svg.appendChild(svgNode('polyline', { points, class: 'l1-chart-line', style: seriesIndex === 0 ? '' : 'opacity:.45' }));
      });
      primary.values.forEach((value, index) => {
        const point = svgNode('circle', {
          cx: xAt(index), cy: yAt(value), r: 4.2, class: 'l1-chart-point', 'data-hit-action': 'chart_inspect', 'data-hit-id': `point:${index}`, 'data-index': index,
        });
        svg.appendChild(point);
      });
    }

    const rangeBand = svgNode('rect', { class: 'l1-chart-range-band', x: margin.left, y: margin.top, width: 0, height: plotH, visibility: 'hidden' });
    const rangeEdgeStart = svgNode('line', { class: 'l1-chart-range-edge is-start', y1: margin.top, y2: height - margin.bottom, visibility: 'hidden' });
    const rangeEdgeEnd = svgNode('line', { class: 'l1-chart-range-edge is-end', y1: margin.top, y2: height - margin.bottom, visibility: 'hidden' });
    const crosshair = svgNode('line', { class: 'l1-chart-crosshair', y1: margin.top, y2: height - margin.bottom, visibility: 'hidden' });
    const tooltip = svgNode('text', { class: 'l1-chart-tooltip', visibility: 'hidden' });
    const plotHit = svgNode('rect', {
      x: margin.left,
      y: margin.top,
      width: plotW,
      height: plotH,
      class: 'l1-chart-hit',
      'data-hit-action': 'chart_inspect',
      'data-hit-id': 'plot',
    });
    svg.append(rangeBand, rangeEdgeStart, rangeEdgeEnd, crosshair, tooltip, plotHit);
    wrap.appendChild(svg);

    let lastInspectSent = 0;
    let scrubSession = null;
    let suppressChartClick = false;
    let lastScrubSignature = '';
    let scrubListenersAttached = false;
    let chartDisposed = false;

    const scrubQueue = createChartScrubCoalescer(
      (payload) => sendUiEvent(component.id, 'chart_scrub', payload),
      (callback) => requestAnimationFrame(callback),
      (frameId) => cancelAnimationFrame(frameId),
    );

    const labelForIndex = (index) => spec.xCategories[index] ?? String(index + 1);
    const pointIndexAt = (clientX) => {
      const bounds = svg.getBoundingClientRect();
      if (!bounds.width) return null;
      const svgX = ((clientX - bounds.left) / bounds.width) * width;
      return chartScrubIndexFromRatio((svgX - margin.left) / plotW, count);
    };

    const showChartCursorAt = (index) => {
      const value = primary.values[index];
      const x = xAt(index);
      crosshair.setAttribute('x1', String(x));
      crosshair.setAttribute('x2', String(x));
      crosshair.setAttribute('visibility', 'visible');
      tooltip.setAttribute('x', String(clamp(x + 8, margin.left, width - 120)));
      tooltip.setAttribute('y', String(clamp(yAt(value) - 10, 14, height - 20)));
      tooltip.setAttribute('visibility', 'visible');
      tooltip.textContent = labelForIndex(index) + ': ' + formatChartValue(value);
      kpiValue.textContent = formatChartValue(value);
      kpiLabel.textContent = primary.label + ' · ' + labelForIndex(index);
    };

    const hideChartCursor = () => {
      crosshair.setAttribute('visibility', 'hidden');
      tooltip.setAttribute('visibility', 'hidden');
    };

    const hideChartRange = () => {
      rangeBand.setAttribute('visibility', 'hidden');
      rangeEdgeStart.setAttribute('visibility', 'hidden');
      rangeEdgeEnd.setAttribute('visibility', 'hidden');
    };

    const clearChartHover = () => {
      hideChartCursor();
      hideChartRange();
      tooltip.textContent = '';
      lastScrubSignature = '';
    };

    const showChartRange = (startIndex, endIndex) => {
      const a = xAt(startIndex);
      const b = xAt(endIndex);
      rangeBand.setAttribute('x', String(Math.min(a, b)));
      rangeBand.setAttribute('width', String(Math.max(1, Math.abs(b - a))));
      rangeBand.setAttribute('visibility', 'visible');
      rangeEdgeStart.setAttribute('x1', String(a));
      rangeEdgeStart.setAttribute('x2', String(a));
      rangeEdgeStart.setAttribute('visibility', 'visible');
      rangeEdgeEnd.setAttribute('x1', String(b));
      rangeEdgeEnd.setAttribute('x2', String(b));
      rangeEdgeEnd.setAttribute('visibility', 'visible');
    };

    const showScrubState = (mode, index, anchorIndex) => {
      showChartCursorAt(index);
      if (mode !== 'range') {
        hideChartRange();
        return;
      }
      const range = chartScrubRange(anchorIndex, index, count);
      showChartRange(range.startIndex, range.endIndex);
      const startValue = primary.values[range.startIndex];
      const endValue = primary.values[range.endIndex];
      tooltip.textContent = range.startIndex === range.endIndex
        ? labelForIndex(range.startIndex) + ': ' + formatChartValue(startValue)
        : labelForIndex(range.startIndex) + ' – ' + labelForIndex(range.endIndex) + ' · '
          + formatChartValue(startValue) + ' → ' + formatChartValue(endValue);
    };

    const scrubPayload = (mode, phase, index, anchorIndex) => {
      const selection = chartScrubSelection(mode, anchorIndex, index, count);
      const rangeValues = selection.rangeStart === null
        ? []
        : primary.values.slice(selection.rangeStart, selection.rangeEnd + 1);
      const rangeLabels = selection.rangeStart === null
        ? []
        : rangeValues.map((_, offset) => labelForIndex(selection.rangeStart + offset));
      return {
        event: 'chart_scrub',
        chartType: spec.chartType,
        mode: selection.mode,
        phase: phase,
        pointIndex: index,
        value: primary.values[index],
        label: labelForIndex(index),
        seriesLabel: primary.label,
        rangeStart: selection.rangeStart,
        rangeEnd: selection.rangeEnd,
        rangeValues: rangeValues,
        rangeLabels: rangeLabels,
      };
    };

    const queueChartScrub = (payload) => {
      const signature = payload.mode + '|' + payload.phase + '|' + payload.pointIndex
        + '|' + payload.rangeStart + '|' + payload.rangeEnd;
      if (signature === lastScrubSignature) return false;
      lastScrubSignature = signature;
      return scrubQueue.queue(payload);
    };

    const sendChartInspectAt = (index) => {
      const now = tsMs();
      if (now - lastInspectSent <= 160) return;
      lastInspectSent = now;
      sendUiEvent(component.id, 'chart_inspect', {
        pointIndex: index,
        value: primary.values[index],
        label: labelForIndex(index),
      });
    };

    const inspect = (clientX) => {
      if (chartDisposed) return null;
      const index = pointIndexAt(clientX);
      if (index === null) return null;
      showChartCursorAt(index);
      hideChartRange();
      sendChartInspectAt(index);
      queueChartScrub(scrubPayload('scrub', 'hover', index, index));
      return index;
    };

    const onScrubKeyDown = (event) => {
      if (!scrubSession || !chartScrubIsEscape(event.key)) return;
      if (event.cancelable) event.preventDefault();
      if (typeof event.stopPropagation === 'function') event.stopPropagation();
      finishScrub('cancel');
    };

    const onScrubPointerMove = (event) => {
      const session = scrubSession;
      if (!session) return;
      if (session.pointerId !== undefined && event.pointerId !== undefined && event.pointerId !== session.pointerId) return;
      const index = pointIndexAt(event.clientX);
      if (index === null) return;
      if (event.cancelable) event.preventDefault();
      if (!session.moved && Math.hypot(event.clientX - session.startX, event.clientY - session.startY) >= 2) session.moved = true;
      session.currentIndex = index;
      showScrubState(session.mode, index, session.anchorIndex);
      sendChartInspectAt(index);
      queueChartScrub(scrubPayload(session.mode, 'move', index, session.anchorIndex));
    };

    const onScrubPointerUp = (event) => {
      const session = scrubSession;
      if (!session) return;
      if (session.pointerId !== undefined && event.pointerId !== undefined && event.pointerId !== session.pointerId) return;
      if (event.cancelable) event.preventDefault();
      const index = pointIndexAt(event.clientX);
      if (index !== null) {
        session.currentIndex = index;
        showScrubState(session.mode, index, session.anchorIndex);
      }
      finishScrub('commit');
    };

    const onScrubPointerCancel = (event) => {
      const session = scrubSession;
      if (!session) return;
      if (session.pointerId !== undefined && event.pointerId !== undefined && event.pointerId !== session.pointerId) return;
      finishScrub('cancel');
    };

    const onScrubWindowBlur = () => {
      if (scrubSession) finishScrub('cancel');
    };

    const onLostPointerCapture = (event) => {
      const session = scrubSession;
      if (!session) return;
      if (session.pointerId !== undefined && event.pointerId !== undefined && event.pointerId !== session.pointerId) return;
      finishScrub('cancel');
    };

    const attachScrubWindowListeners = () => {
      if (scrubListenersAttached) return;
      scrubListenersAttached = true;
      window.addEventListener('pointermove', onScrubPointerMove, { passive: false });
      window.addEventListener('pointerup', onScrubPointerUp, true);
      window.addEventListener('pointercancel', onScrubPointerCancel, true);
      window.addEventListener('keydown', onScrubKeyDown, true);
      window.addEventListener('blur', onScrubWindowBlur);
    };

    const detachScrubWindowListeners = () => {
      if (!scrubListenersAttached) return;
      scrubListenersAttached = false;
      window.removeEventListener('pointermove', onScrubPointerMove);
      window.removeEventListener('pointerup', onScrubPointerUp, true);
      window.removeEventListener('pointercancel', onScrubPointerCancel, true);
      window.removeEventListener('keydown', onScrubKeyDown, true);
      window.removeEventListener('blur', onScrubWindowBlur);
    };

    const finishScrub = (phase) => {
      const session = scrubSession;
      if (!session) return false;
      scrubSession = null;
      detachScrubWindowListeners();
      if (session.captured) {
        try { plotHit.releasePointerCapture(session.pointerId); } catch {}
      }
      wrap.classList.remove('is-chart-scrubbing', 'is-chart-range-scrubbing');
      if (phase === 'commit') {
        if (session.moved || session.mode === 'range') suppressChartClick = true;
        queueChartScrub(scrubPayload(session.mode, 'commit', session.currentIndex, session.anchorIndex));
        scrubQueue.flush();
      } else {
        suppressChartClick = true;
        hideChartRange();
        hideChartCursor();
        kpiValue.textContent = session.priorKpiValue;
        kpiLabel.textContent = session.priorKpiLabel;
        lastScrubSignature = '';
        queueChartScrub(scrubPayload(session.mode, 'cancel', session.currentIndex, session.anchorIndex));
        scrubQueue.flush();
      }
      if (activeChartScrubCancel === cancelThisChartScrub) activeChartScrubCancel = null;
      return true;
    };

    const cancelThisChartScrub = () => {
      finishScrub('cancel');
    };

    const beginScrub = (event) => {
      if (chartDisposed || event.button !== 0) return;
      if (scrubSession) finishScrub('cancel');
      if (activeChartScrubCancel) cancelActiveChartScrub();
      const index = pointIndexAt(event.clientX);
      if (index === null) return;
      if (event.cancelable) event.preventDefault();
      suppressChartClick = false;
      const session = {
        pointerId: event.pointerId,
        mode: event.shiftKey ? 'range' : 'scrub',
        anchorIndex: index,
        currentIndex: index,
        startX: Number(event.clientX) || 0,
        startY: Number(event.clientY) || 0,
        moved: false,
        captured: false,
        priorKpiValue: kpiValue.textContent,
        priorKpiLabel: kpiLabel.textContent,
      };
      scrubSession = session;
      try {
        if (event.pointerId !== undefined && typeof plotHit.setPointerCapture === 'function') {
          plotHit.setPointerCapture(event.pointerId);
          session.captured = true;
        }
      } catch {}
      attachScrubWindowListeners();
      activeChartScrubCancel = cancelThisChartScrub;
      lastScrubSignature = '';
      wrap.classList.add(session.mode === 'range' ? 'is-chart-range-scrubbing' : 'is-chart-scrubbing');
      showScrubState(session.mode, index, session.anchorIndex);
      queueChartScrub(scrubPayload(session.mode, 'start', index, session.anchorIndex));
    };

    const onPlotPointerMove = (event) => {
      if (chartDisposed || scrubSession) return;
      inspect(event.clientX);
    };
    const onPlotPointerLeave = () => {
      if (chartDisposed || scrubSession) return;
      clearChartHover();
    };
    const onPlotClick = (event) => {
      if (chartDisposed) return;
      if (suppressChartClick) {
        suppressChartClick = false;
        return;
      }
      inspect(event.clientX);
      sendUiEvent(component.id, 'chart_click', {});
    };
    const detachPlotListeners = () => {
      if (typeof plotHit.removeEventListener !== 'function') return;
      plotHit.removeEventListener('pointerdown', beginScrub);
      plotHit.removeEventListener('pointermove', onPlotPointerMove);
      plotHit.removeEventListener('pointerleave', onPlotPointerLeave);
      plotHit.removeEventListener('lostpointercapture', onLostPointerCapture);
      plotHit.removeEventListener('click', onPlotClick);
    };

    const disposeChartScrub = () => {
      if (chartDisposed) return;
      chartDisposed = true;
      const session = scrubSession;
      scrubSession = null;
      detachScrubWindowListeners();
      if (session && session.captured) {
        try { plotHit.releasePointerCapture(session.pointerId); } catch {}
      }
      if (activeChartScrubCancel === cancelThisChartScrub) activeChartScrubCancel = null;
      detachPlotListeners();
      scrubQueue.dispose();
      wrap.classList.remove('is-chart-scrubbing', 'is-chart-range-scrubbing');
      clearChartHover();
      suppressChartClick = false;
      if (wrap.__l1Dispose === disposeChartScrub) wrap.__l1Dispose = null;
    };

    plotHit.addEventListener('pointerdown', beginScrub);
    plotHit.addEventListener('pointermove', onPlotPointerMove);
    plotHit.addEventListener('pointerleave', onPlotPointerLeave);
    plotHit.addEventListener('lostpointercapture', onLostPointerCapture);
    plotHit.addEventListener('click', onPlotClick);
    wrap.__l1Dispose = disposeChartScrub;
    return wrap;
  }

  // <l1-table-edit-pure>
  // Round75/77 §6.1 table_edit payload validation + commit/cancel state helpers.
  const TABLE_EDIT_MAX_VALUE_CHARS = 4096;
  const TABLE_EDIT_MAX_ID_CHARS = 128;
  const TABLE_EDIT_DEDUPE_WINDOW_MS = 250;

  function normalizeTableEditValue(value) {
    return String(value ?? '')
      .replace(/\r\n?/g, '\n')
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
  }

  function isValidTableOverlayId(value) {
    return typeof value === 'string'
      && value.length > 0
      && value.length <= TABLE_EDIT_MAX_ID_CHARS
      && !/[\u0000-\u001F]/.test(value);
  }

  function tableEditId(overlayId, rev, row, col, seq) {
    const suffix = ':' + rev + ':' + row + ':' + col + ':' + seq;
    const room = Math.max(0, TABLE_EDIT_MAX_ID_CHARS - suffix.length);
    return (String(overlayId).slice(0, room) + suffix).slice(0, TABLE_EDIT_MAX_ID_CHARS);
  }

  function evaluateTableEditCommit(input, lastCommit, nowMs) {
    const built = buildTableEditPayload(input);
    if (!built) return { kind: 'invalid', payload: null, next: lastCommit || null, reason: 'invalid_or_too_long' };
    const previousValue = input && typeof input.previousValue === 'string'
      ? normalizeTableEditValue(input.previousValue)
      : '';
    if (built.cell.value === previousValue) {
      return { kind: 'noop', payload: null, next: lastCommit || null, reason: 'unchanged' };
    }
    const atMs = Number.isFinite(nowMs) ? nowMs : 0;
    const fingerprint = tableEditCommitFingerprint(built);
    if (lastCommit && lastCommit.fingerprint === fingerprint
      && Number.isFinite(lastCommit.atMs) && atMs >= lastCommit.atMs
      && atMs - lastCommit.atMs < TABLE_EDIT_DEDUPE_WINDOW_MS) {
      return { kind: 'duplicate', payload: null, next: lastCommit, reason: 'duplicate_within_window' };
    }
    return { kind: 'commit', payload: built, next: { fingerprint, atMs }, reason: 'commit' };
  }

  function tableEditCommitFingerprint(payload) {
    return [payload.overlayId, payload.rev, payload.cell.row, payload.cell.col, payload.cell.value].join('\u001f');
  }

  function resolveTableEditCancel(editingBase) {
    return { kind: 'cancel', value: normalizeTableEditValue(editingBase), payload: null };
  }

  function buildTableEditPayload(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    const overlayId = input.overlayId;
    const rev = input.rev;
    const row = input.row;
    const col = input.col;
    const rowCount = input.rowCount;
    const columnCount = input.columnCount;
    if (!isValidTableOverlayId(overlayId)) return null;
    if (!Number.isSafeInteger(rev) || rev < 0) return null;
    if (!Number.isSafeInteger(row) || row < 0 || !Number.isSafeInteger(col) || col < 0) return null;
    if (!Number.isSafeInteger(rowCount) || rowCount < 0 || !Number.isSafeInteger(columnCount) || columnCount < 0) return null;
    if (row >= rowCount || col >= columnCount) return null;
    if (typeof input.value !== 'string') return null;
    const value = normalizeTableEditValue(input.value);
    if (value.length > TABLE_EDIT_MAX_VALUE_CHARS) return null;
    const seq = Number.isSafeInteger(input.editSeq) && input.editSeq > 0 ? input.editSeq : 1;
    const editId = tableEditId(overlayId, rev, row, col, seq);
    if (editId.length === 0 || editId.length > TABLE_EDIT_MAX_ID_CHARS) return null;
    const previousValue = typeof input.previousValue === 'string'
      ? normalizeTableEditValue(input.previousValue).slice(0, TABLE_EDIT_MAX_VALUE_CHARS)
      : '';
    // cell.value stays plain text: the page writes it with textContent, never HTML.
    return {
      overlayId,
      rev,
      editId,
      cell: { row, col, value },
      previousValue,
      source: 'contenteditable',
    };
  }

  // Slice 2 producer wire migration: build the flattened event + exact data mirror
  // once so the host cannot drift from protocol §6.1. `sendUiEvent` adds cardId,
  // action, kind and protocolVersion; `post` stamps protocolVersion=1.
  function buildTableEditEventDetails(payload, atMs) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    const tsMsValue = Number.isSafeInteger(atMs) && atMs >= 0 ? atMs : Date.now();
    payload = { ...payload, tsMs: tsMsValue };
    return { ...payload, event: 'table_edit', data: { ...payload } };
  }
  // </l1-table-edit-pure>

  // <l1-table-guard-pure>
  // #73/#237 table boundary: validate columns, rows, cell types/lengths and
  // count caps before any toolbar/table DOM is built. Invalid payloads fail
  // closed to one plain-text rejection notice (transparent, no panel/border).
  const TABLE_MAX_COLUMNS = 32;
  const TABLE_MAX_ROWS = 500;
  const TABLE_MAX_CELLS = 4000;
  const TABLE_MAX_CELL_CHARS = 4096;
  const TABLE_MAX_COLUMN_CHARS = 512;
  const TABLE_MAX_TITLE_CHARS = 160;

  function tableIsRecord(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  }

  function tableInvalid(reason) {
    return { ok: false, reason, columns: [], rows: [], sortable: true, editable: true, title: '' };
  }

  function normalizeTable(component) {
    const rootComponent = tableIsRecord(component) ? component : null;
    if (!rootComponent) return tableInvalid('payload');
    const raw = rootComponent.table;
    if (raw === undefined || raw === null) return tableInvalid('payload');
    if (!tableIsRecord(raw)) return tableInvalid('payload');
    if (!Array.isArray(raw.columns)) return tableInvalid('columns');
    if (raw.columns.length === 0 || raw.columns.length > TABLE_MAX_COLUMNS) return tableInvalid('columns');
    const columns = [];
    for (const column of raw.columns) {
      if (typeof column !== 'string') return tableInvalid('column');
      if (column.length > TABLE_MAX_COLUMN_CHARS) return tableInvalid('column-length');
      columns.push(column);
    }
    if (raw.rows !== undefined && !Array.isArray(raw.rows)) return tableInvalid('rows');
    const rawRows = Array.isArray(raw.rows) ? raw.rows : [];
    if (rawRows.length > TABLE_MAX_ROWS) return tableInvalid('rows');
    if (rawRows.length * columns.length > TABLE_MAX_CELLS) return tableInvalid('rows');
    const rows = [];
    for (const rawRow of rawRows) {
      if (!Array.isArray(rawRow)) return tableInvalid('row');
      if (rawRow.length > columns.length) return tableInvalid('row-width');
      const row = [];
      for (let index = 0; index < columns.length; index += 1) {
        if (index >= rawRow.length) {
          row.push('');
          continue;
        }
        const cell = rawRow[index];
        if (typeof cell !== 'string') return tableInvalid('cell');
        if (cell.length > TABLE_MAX_CELL_CHARS) return tableInvalid('cell-length');
        row.push(cell);
      }
      rows.push(row);
    }
    if (raw.sortable !== undefined && typeof raw.sortable !== 'boolean') return tableInvalid('flags');
    if (raw.editable !== undefined && typeof raw.editable !== 'boolean') return tableInvalid('flags');
    const rawTitle = raw.title !== undefined && raw.title !== null ? raw.title : rootComponent.content;
    if (rawTitle !== undefined && rawTitle !== null && typeof rawTitle !== 'string') return tableInvalid('title');
    const title = typeof rawTitle === 'string' ? rawTitle : '';
    if (title.length > TABLE_MAX_TITLE_CHARS) return tableInvalid('title-length');
    return {
      ok: true,
      reason: '',
      columns,
      rows,
      sortable: raw.sortable !== false,
      editable: raw.editable !== false,
      title,
    };
  }
  // </l1-table-guard-pure>

  // <l1-table-sort-pure>
  // #73/#99 table sort edge: 'NaN' compares equal to every string under a
  // numeric localeCompare, which breaks transitivity. Classify the cell first:
  // finite numeric strings sort numerically, ordinary text uses natural
  // collation with a lexical tiebreak, and blanks stay last in both directions.
  function tableSortValue(value) {
    const text = String(value ?? '').trim();
    if (!text) return { kind: 'empty', number: null, text: '' };
    const number = Number(text);
    if (Number.isFinite(number)) return { kind: 'number', number, text };
    return { kind: 'text', number: null, text };
  }

  function compareTableCells(left, right, ascending = true) {
    const a = tableSortValue(left);
    const b = tableSortValue(right);
    const rank = (key) => (key.kind === 'number' ? 0 : key.kind === 'text' ? 1 : 2);
    const rankDiff = rank(a) - rank(b);
    if (rankDiff !== 0) return rankDiff < 0 ? -1 : 1;
    if (a.kind === 'empty') return 0;
    const direction = ascending === false ? -1 : 1;
    if (a.kind === 'number') {
      if (a.number !== b.number) return (a.number < b.number ? -1 : 1) * direction;
    } else {
      const collated = a.text.localeCompare(b.text, undefined, { numeric: true, sensitivity: 'base' });
      if (collated !== 0) return (collated < 0 ? -1 : 1) * direction;
    }
    if (a.text === b.text) return 0;
    return (a.text < b.text ? -1 : 1) * direction;
  }
  // </l1-table-sort-pure>

  function tableState(id, columnCount) {
    let current = state.table.get(id);
    if (!current) {
      current = { sortIndex: -1, ascending: true, filter: '', rev: 0, editSeq: 0, lastCommit: null };
      state.table.set(id, current);
    }
    if (!Number.isSafeInteger(current.rev) || current.rev < 0) current.rev = 0;
    if (!Number.isSafeInteger(current.editSeq) || current.editSeq < 0) current.editSeq = 0;
    if (!current.lastCommit || typeof current.lastCommit !== 'object') current.lastCommit = null;
    // A sort/filter snapshot survives upserts and column-count changes; clamp
    // stale/corrupt values instead of comparing an out-of-range column.
    if (!Number.isSafeInteger(current.sortIndex) || current.sortIndex < -1) current.sortIndex = -1;
    if (Number.isSafeInteger(columnCount) && current.sortIndex >= columnCount) current.sortIndex = -1;
    if (typeof current.ascending !== 'boolean') current.ascending = true;
    if (typeof current.filter !== 'string') current.filter = '';
    return current;
  }

  function syncTableRevision(ts, component) {
    const params = component && component.semantics && component.semantics.parameters;
    const supplied = params && typeof params === 'object' ? params.tableRev : undefined;
    if (Number.isSafeInteger(supplied) && supplied >= 0 && supplied > ts.rev) ts.rev = supplied;
    return ts.rev;
  }

  function renderTable(component) {
    const spec = normalizeTable(component);
    const wrap = el('div', 'l1-table-wrap l1-interactive l1-surface');
    if (!spec.ok) {
      wrap.dataset.tableStatus = 'invalid';
      const rejection = el('div', 'l1-error l1-payload-rejected', 'table payload was rejected: ' + spec.reason);
      rejection.dataset.tableReason = spec.reason;
      wrap.appendChild(rejection);
      return wrap;
    }
    const ts = tableState(component.id, spec.columns.length);
    syncTableRevision(ts, component);
    wrap.dataset.tableRev = String(ts.rev);
    const toolbar = el('div', 'l1-table-toolbar');
    const title = el('div', 'l1-title', spec.title || 'Table');
    toolbar.appendChild(title);
    const search = hit(el('input', 'l1-table-search'), 'table_filter', 'filter');
    search.type = 'search';
    search.placeholder = 'Filter…';
    search.value = ts.filter;
    toolbar.appendChild(search);
    wrap.appendChild(toolbar);

    const scroll = el('div', 'l1-table-scroll');
    const table = el('table', 'l1-table');
    const thead = document.createElement('thead');
    const headRow = document.createElement('tr');
    spec.columns.forEach((column, index) => {
      const th = document.createElement('th');
      if (spec.sortable) {
        const activeSort = ts.sortIndex === index;
        // Screen-reader sort state stays text-equivalent without adding chrome.
        th.setAttribute('aria-sort', activeSort ? (ts.ascending ? 'ascending' : 'descending') : 'none');
        const button = hit(el('button', '', `${column}${activeSort ? (ts.ascending ? ' ↑' : ' ↓') : ''}`), 'table_sort', `column:${index}`, { columnIndex: index });
        button.type = 'button';
        button.addEventListener('click', () => {
          // Index identity keeps duplicate column labels independently sortable;
          // repeated clicks on the same index toggle ascending/descending.
          if (ts.sortIndex === index) ts.ascending = !ts.ascending;
          else {
            ts.sortIndex = index;
            ts.ascending = true;
          }
          sendUiEvent(component.id, 'table_sort', { columnIndex: index, ascending: ts.ascending });
          // `ts.filter` is preserved on tableState: refreshComponent re-renders
          // the sorted rows through the same filter (issue #113).
          refreshComponent(component.id);
        });
        th.appendChild(button);
      } else {
        th.textContent = column;
      }
      headRow.appendChild(th);
    });
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    // Each row keeps its source index so edits/sorts/filters stay addressable
    // against the original component.table.rows array.
    const entries = spec.rows.map((values, sourceIndex) => ({ sourceIndex, values: [...values] }));
    // Keep every data row in the DOM, hiding non-matches via the filter pass.
    // Filtering by removing rows broke clearing/changing the filter after a
    // sort re-render (the omitted rows could never be shown again and the
    // empty placeholder never disappeared). Hidden rows still report no hits.
    const rows = [...entries];
    if (ts.sortIndex >= 0) {
      rows.sort((a, b) => {
        const cmp = compareTableCells(a.values[ts.sortIndex], b.values[ts.sortIndex], ts.ascending);
        return cmp !== 0 ? cmp : a.sourceIndex - b.sourceIndex;
      });
    }
    const rowRecords = [];

    rows.forEach((entry) => {
      const tr = hit(document.createElement('tr'), 'table_row_click', `row:${entry.sourceIndex}`, { rowIndex: entry.sourceIndex });
      tr.dataset.sourceRowIndex = String(entry.sourceIndex);
      rowRecords.push({ entry, tr });
      tr.addEventListener('click', () => sendUiEvent(component.id, 'table_row_click', { rowIndex: entry.sourceIndex, values: [...entry.values] }));
      spec.columns.forEach((_column, columnIndex) => {
        const td = document.createElement('td');
        const initialValue = entry.values[columnIndex] ?? '';
        td.textContent = initialValue;
        appendTableCellMath(td, initialValue);
        hit(td, 'table_cell_inspect', `cell:${entry.sourceIndex}:${columnIndex}`, { rowIndex: entry.sourceIndex, columnIndex });
        if (!spec.editable) {
          td.dataset.editable = 'false';
          tr.appendChild(td);
          return;
        }
        // Inline cell editing (issue #113 / Round75 §6.1): contenteditable commits on
        // blur/Enter, Escape reverts, and the committed value is reported as a
        // canonical table_edit payload with overlayId/rev/editId/cell.
        td.contentEditable = 'true';
        td.spellcheck = false;
        td.dataset.editable = 'true';
        let editingBase = initialValue;
        let cancelled = false;
        let composing = false;
        td.addEventListener('click', (event) => event.stopPropagation());
        td.addEventListener('pointerdown', (event) => event.stopPropagation());
        td.addEventListener('focus', () => {
          editingBase = entry.values[columnIndex] ?? '';
          cancelled = false;
          // Round79: editing always shows raw plain text, never rendered formula markup.
          if (td.querySelector('.l1-math-inline')) td.textContent = editingBase;
          td.dataset.editState = 'editing';
          td.removeAttribute('aria-invalid');
          td.removeAttribute('title');
        });
        td.addEventListener('compositionstart', () => { composing = true; });
        td.addEventListener('compositionend', () => { composing = false; });
        td.addEventListener('input', () => {
          if (td.dataset.editState === 'invalid') {
            td.dataset.editState = 'editing';
            td.removeAttribute('aria-invalid');
            td.removeAttribute('title');
          }
        });
        td.addEventListener('keydown', (event) => {
          // EN/JA/ZH IME composition: never submit/cancel on Enter/Escape mid-composition.
          if (composing || event.isComposing) return;
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            if (typeof event.stopPropagation === 'function') event.stopPropagation();
            td.blur();
          } else if (event.key === 'Escape') {
            event.preventDefault();
            if (typeof event.stopPropagation === 'function') event.stopPropagation();
            cancelled = true;
            const cancelledEdit = resolveTableEditCancel(editingBase);
            td.textContent = cancelledEdit.value;
            delete td.dataset.editState;
            td.removeAttribute('aria-invalid');
            td.removeAttribute('title');
            td.blur();
          }
        });
        td.addEventListener('blur', () => {
          if (cancelled) {
            appendTableCellMath(td, editingBase);
            return;
          }
          const previous = String(entry.values[columnIndex] ?? '');
          syncTableRevision(ts, component);
          const nowMs = tsMs();
          const seq = (Number.isSafeInteger(ts.editSeq) ? ts.editSeq : 0) + 1;
          // Commit is debounced to blur/Enter and identical re-commits within
          // TABLE_EDIT_DEDUPE_WINDOW_MS are suppressed; empty clears are valid §6.1 edits.
          const outcome = evaluateTableEditCommit({
            overlayId: component.id,
            rev: ts.rev,
            row: entry.sourceIndex,
            col: columnIndex,
            rowCount: spec.rows.length,
            columnCount: spec.columns.length,
            value: String(td.textContent ?? ''),
            previousValue: previous,
            editSeq: seq,
          }, ts.lastCommit, nowMs);
          if (outcome.kind !== 'commit' || !outcome.payload) {
            td.textContent = previous;
            appendTableCellMath(td, previous);
            if (outcome.kind === 'invalid') {
              // Oversized/out-of-bounds edits fail closed and keep a visible error state.
              td.dataset.editState = 'invalid';
              td.setAttribute('aria-invalid', 'true');
              td.title = 'Invalid cell value (max 4096 characters)';
            } else {
              delete td.dataset.editState;
              td.removeAttribute('aria-invalid');
              td.removeAttribute('title');
            }
            return;
          }
          const built = outcome.payload;
          const value = built.cell.value;
          ts.lastCommit = outcome.next;
          ts.editSeq = seq;
          entry.values[columnIndex] = value;
          const backing = component.table;
          if (backing && Array.isArray(backing.rows) && Array.isArray(backing.rows[entry.sourceIndex])) {
            backing.rows[entry.sourceIndex][columnIndex] = value;
          }
          ts.rev = built.rev + 1;
          wrap.dataset.tableRev = String(ts.rev);
          td.textContent = value;
          delete td.dataset.editState;
          td.removeAttribute('aria-invalid');
          td.removeAttribute('title');
          // Display read-only math again after the raw-text edit commit.
          appendTableCellMath(td, value);
          // Slice 2: one canonical flattened-event helper owns the §6.1 wire
          // shape (flattened fields + exact data mirror + tsMs/event).
          const details = buildTableEditEventDetails(built, nowMs);
          if (details) sendUiEvent(component.id, 'table_edit', details);
          queueHitReport();
        });
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    });
    const emptyRow = document.createElement('tr');
    emptyRow.className = 'l1-table-empty-row';
    const emptyCell = el('td', 'l1-table-empty', '');
    emptyCell.colSpan = spec.columns.length;
    emptyRow.appendChild(emptyCell);
    tbody.appendChild(emptyRow);
    table.appendChild(tbody);
    scroll.appendChild(table);
    wrap.appendChild(scroll);
    search.setAttribute('aria-label', 'Filter table rows');

    const applyTableFilter = (filterValue) => {
      const filterNeedle = String(filterValue ?? '').trim().toLowerCase();
      let visibleCount = 0;
      for (const record of rowRecords) {
        const matches = !filterNeedle || record.entry.values.some((cell) => String(cell).toLowerCase().includes(filterNeedle));
        record.tr.style.display = matches ? '' : 'none';
        if (matches) visibleCount += 1;
      }
      emptyRow.style.display = visibleCount ? 'none' : '';
      emptyCell.textContent = visibleCount ? '' : (filterNeedle ? 'No matching rows' : 'No rows');
      return visibleCount;
    };
    applyTableFilter(ts.filter);

    search.addEventListener('input', () => {
      ts.filter = search.value;
      applyTableFilter(ts.filter);
      sendUiEvent(component.id, 'table_filter', { value: search.value });
      queueHitReport();
    });
    return wrap;
  }

  // -----------------------------------------------------------------------
  // Lazy vendor loading (issue #112/#124): katex.min.js (270KB) and
  // mermaid.min.js (3.5MB) are injected on first use instead of blocking the
  // first frame and host_ready. DOMPurify stays eager in index.html because
  // sanitization must be ready before any payload mounts.
  // -----------------------------------------------------------------------
  function loadVendorScript(key, src, readyCheck) {
    if (readyCheck()) return Promise.resolve(true);
    if (vendorLoads.has(key)) return vendorLoads.get(key);
    const pending = new Promise((resolve) => {
      const script = document.createElement('script');
      script.src = src;
      script.async = true;
      script.dataset.l1Vendor = key;
      script.addEventListener('load', () => resolve(Boolean(readyCheck())), { once: true });
      script.addEventListener('error', () => { vendorLoads.delete(key); resolve(false); }, { once: true });
      document.head.appendChild(script);
    });
    vendorLoads.set(key, pending);
    return pending;
  }

  function ensureKatex() {
    return loadVendorScript('katex', './vendor/katex/katex.min.js', () => Boolean(window.katex));
  }

  function ensureMermaid() {
    return loadVendorScript('mermaid', './vendor/mermaid/mermaid.min.js', () => Boolean(window.mermaid));
  }

  // Cached, sanitized KaTeX render: keyed by exact source + display mode so streaming
  // deltas naturally miss and old revisions age out through the bounded LRU.
  function renderKatexSanitized(tex, displayMode) {
    const source = String(tex ?? '');
    const rejectReason = katexSourceRejectReason(source);
    if (rejectReason !== null) {
      return { ok: false, reason: rejectReason === 'forbidden' ? 'unsafe' : rejectReason };
    }
    const key = katexCacheKey(source, displayMode === true);
    const cached = katexCacheGet(key);
    if (cached !== undefined) return cached;
    const katex = window.katex;
    if (!katex) return { ok: false, reason: 'unavailable' };
    const rendered = renderKatexSource(katex, source, displayMode === true);
    if (!rendered.ok) {
      if (rendered.reason === 'malformed') katexCacheSet(key, rendered);
      return rendered;
    }
    const clean = sanitizeKatexHtml(rendered.html);
    if (!clean) return { ok: false, reason: 'sanitized' };
    const safe = { ok: true, html: clean };
    katexCacheSet(key, safe);
    return safe;
  }

  // -----------------------------------------------------------------------
  // Output sanitization (issue #97/#112/#124): DOMPurify 3.2.4 (vendored offline)
  // with strict allow-lists for html_fragment, figure SVG and Mermaid output.
  // Inline style is filtered to presentation-only properties so payloads cannot
  // use position:fixed/inset/z-index to escape their declared component rect.
  // Payloads are capped by byte size and node count; oversized input fails closed
  // to plain text instead of reaching the DOM.
  // -----------------------------------------------------------------------
  function sanitizeCssValue(value) {
    const input = String(value ?? '');
    // Reject anything that could reference external resources or run script via
    // legacy CSS expressions/url()/var() indirection.
    if (/url\s*\(|expression\s*\(|javascript:|@import|behavior\s*:|-moz-binding/i.test(input)) return null;
    const kept = [];
    for (const declaration of input.split(';')) {
      const colon = declaration.indexOf(':');
      if (colon < 0) continue;
      const prop = declaration.slice(0, colon).trim().toLowerCase();
      const val = declaration.slice(colon + 1).trim();
      if (!prop || !val) continue;
      if (!SAFE_CSS_PROPERTIES.has(prop)) continue;
      if (/position|inset|z-index|transform|translate|calc\s*\(|var\s*\(|!important/i.test(val)) continue;
      kept.push(`${prop}: ${val}`);
    }
    return kept.join('; ');
  }

  function enforceSanitizedTree(fragment, options = {}) {
    const maxNodes = options.maxNodes ?? SANITIZE_LIMITS.maxNodes;
    const allowStyle = options.allowStyle === true;
    const sanitizeStyle = typeof options.cssSanitizer === 'function' ? options.cssSanitizer : sanitizeCssValue;
    const elements = [...fragment.querySelectorAll('*')];
    if (elements.length > maxNodes) {
      for (const node of elements.slice(maxNodes)) node.remove();
    }
    let textBudget = SANITIZE_LIMITS.textChars;
    for (const node of [...fragment.querySelectorAll('*')]) {
      if (node.hasAttribute('style')) {
        const safe = allowStyle ? sanitizeStyle(node.getAttribute('style')) : null;
        if (safe) node.setAttribute('style', safe);
        else node.removeAttribute('style');
      }
      // Defense in depth: strip any event handler or fixed-position escape that
      // might arrive through a future sanitizer gap.
      for (const attr of [...node.attributes]) {
        const name = attr.name.toLowerCase();
        const value = String(attr.value || '');
        if (name.startsWith('on')) node.removeAttribute(attr.name);
        else if (name === 'style' && /position\s*:\s*fixed|position\s*:\s*absolute/i.test(value)) node.removeAttribute('style');
        else if ((name === 'src' || name === 'href' || name === 'xlink:href' || name === 'img src') && /^\s*(javascript|vbscript|data:text\/html)/i.test(value)) node.removeAttribute(attr.name);
      }
      const textLength = node.textContent ? node.textContent.length : 0;
      if (textLength > textBudget) {
        // Collapse runaway text payloads to a bounded excerpt.
        const keep = Math.max(0, textBudget);
        node.textContent = (node.textContent ?? '').slice(0, keep);
        textBudget = 0;
      } else {
        textBudget -= textLength;
      }
    }
    return fragment;
  }

  function sanitizeWithPolicy(input, purifyConfig, options = {}) {
    const source = String(input ?? '');
    if (!source) return '';
    if (typeof DOMPurify === 'undefined' || !DOMPurify.sanitize) return '';
    const limit = options.maxChars ?? SANITIZE_LIMITS.htmlChars;
    // Oversized payloads fail closed: truncating halfway through markup leaves
    // unbalanced tags and still costs parse time for the truncated prefix.
    if (source.length > limit) return '';
    let clean = '';
    try {
      clean = DOMPurify.sanitize(source, purifyConfig);
    } catch {
      return '';
    }
    const template = document.createElement('template');
    template.innerHTML = String(clean ?? '');
    enforceSanitizedTree(template.content, options);
    return template.innerHTML;
  }

  function sanitizeHtml(html) {
    return sanitizeWithPolicy(html, {
      ALLOWED_TAGS: HTML_ALLOWED_TAGS,
      ALLOWED_ATTR: HTML_ALLOWED_ATTR,
      FORBID_TAGS: ['style', 'script', 'iframe', 'object', 'embed', 'link', 'meta', 'base', 'form', 'input', 'textarea', 'select', 'button', 'audio', 'video', 'source', 'track', 'canvas', 'svg', 'math', 'template', 'noscript'],
      FORBID_ATTR: ['style', 'id', 'name', 'srcdoc', 'formaction', 'xlink:href', 'onerror', 'onload', 'onclick', 'target'],
      ALLOW_DATA_ATTR: false,
      ALLOW_ARIA_ATTR: false,
      SAFE_FOR_TEMPLATES: true,
      KEEP_CONTENT: true,
    }, { maxChars: SANITIZE_LIMITS.htmlChars, maxNodes: SANITIZE_LIMITS.maxNodes, allowStyle: false });
  }

  let svgSanitizeSerial = 0;

  /**
   * Post-DOMPurify SVG pass. Ids are scoped to this render (markers/gradients remain
   * referenceable and cannot collide across SVGs), local url(#...) attributes and
   * style attributes are rewritten to the same scope, and <style> text is reduced
   * to allowlisted presentation CSS scoped under this SVG's root id.
   */
  function applySvgSanitizeScope(template, scopePrefix) {
    const fragment = template.content;
    const elements = [...fragment.querySelectorAll('*')];
    const rootSvg = elements.find((node) => node.tagName.toLowerCase() === 'svg') ?? null;
    if (!rootSvg) return false;

    const idMap = new Map();
    const originalIds = [];
    for (const node of elements) {
      const rawId = node.getAttribute('id');
      if (rawId === null) continue;
      if (isSafeSvgId(rawId)) {
        originalIds.push([node, rawId]);
        if (!idMap.has(rawId)) idMap.set(rawId, svgScopedId(rawId, scopePrefix));
      } else {
        node.removeAttribute('id');
      }
    }
    let rootOriginalId = null;
    for (const [node, id] of originalIds) {
      if (node === rootSvg) rootOriginalId = id;
    }
    const rootScopedId = (rootOriginalId !== null ? idMap.get(rootOriginalId) : '') || scopePrefix + 'root';
    rootSvg.setAttribute('id', rootScopedId);
    for (const [node, id] of originalIds) {
      if (node === rootSvg) continue;
      const scoped = idMap.get(id);
      if (scoped) node.setAttribute('id', scoped);
      else node.removeAttribute('id');
    }

    for (const node of elements) {
      for (const attr of [...node.attributes]) {
        const attrName = attr.name;
        if (attrName === 'id') continue;
        const lower = attrName.toLowerCase();
        if (lower === 'xmlns') {
          if (attr.value !== 'http://www.w3.org/2000/svg') node.removeAttribute(attrName);
          continue;
        }
        if (lower.startsWith('on')) {
          node.removeAttribute(attrName);
          continue;
        }
        const scopedValue = scopeSvgFragmentUrls(attr.value, scopePrefix);
        if (scopedValue === null) node.removeAttribute(attrName);
        else if (scopedValue !== attr.value) node.setAttribute(attrName, scopedValue);
      }
    }

    for (const styleNode of [...fragment.querySelectorAll('style')]) {
      if (!rootSvg.contains(styleNode)) {
        styleNode.remove();
        continue;
      }
      const safeCss = scopeSvgStyleText(styleNode.textContent ?? '', scopePrefix, rootScopedId);
      if (safeCss) styleNode.textContent = safeCss;
      else styleNode.remove();
    }
    return true;
  }

  // SVG-flavored sanitization for figure SVG and Mermaid output: strict whitelist
  // of SVG primitives/attributes (no foreignObject, script, event handlers or
  // external href) plus presentation-only inline style filtering.
  function sanitizeSvg(svg, scopeId) {
    const scopePrefix = svgScopePrefix(++svgSanitizeSerial, scopeId);
    const cleaned = sanitizeWithPolicy(svg, {
      ALLOWED_TAGS: SVG_ALLOWED_TAGS,
      ALLOWED_ATTR: SVG_ALLOWED_ATTR,
      FORBID_TAGS: ['foreignObject', 'script', 'iframe', 'object', 'embed', 'audio', 'video'],
      FORBID_ATTR: ['srcdoc', 'formaction', 'xlink:href', 'href', 'onerror', 'onload', 'onclick', 'name'],
      ALLOW_DATA_ATTR: false,
      ALLOW_ARIA_ATTR: false,
      SAFE_FOR_TEMPLATES: true,
    }, {
      maxChars: SANITIZE_LIMITS.svgChars,
      maxNodes: SANITIZE_LIMITS.maxNodes,
      allowStyle: true,
      cssSanitizer: (value) => sanitizeSvgCssDeclarations(value),
    });
    if (!cleaned) return '';
    const template = document.createElement('template');
    template.innerHTML = cleaned;
    if (!applySvgSanitizeScope(template, scopePrefix)) return '';
    return template.innerHTML;
  }

  // KaTeX output is treated as untrusted markup even with trust:false: allow only
  // its known HTML/MathML/SVG vocabulary plus a strict presentation-only CSS filter.
  function sanitizeKatexHtml(html) {
    return sanitizeWithPolicy(html, katexPurifyConfig(), {
      maxChars: SANITIZE_LIMITS.katexChars,
      maxNodes: SANITIZE_LIMITS.katexNodes,
      allowStyle: true,
      cssSanitizer: sanitizeKatexCssValue,
    });
  }

  function renderFigure(component) {
    const citation = visualCitationMeta(component.visualCitation);
    if (citation) return renderVisualCitationFigure(component, citation);
    if (component.visualCitation !== undefined && component.visualCitation !== null) {
      const invalid = el('div', 'l1-figure l1-surface l1-visual-citation');
      invalid.dataset.visualCitation = 'invalid';
      invalid.appendChild(el('div', 'l1-error', 'visual citation payload was rejected by the offline host'));
      return invalid;
    }
    const spec = isPlainObject(component.figure) ? component.figure : {};
    const diagram = isPlainObject(component.diagram) ? component.diagram : {};
    const format = String(spec.format ?? diagram.format ?? '').toLowerCase();
    const rawContent = String(spec.content ?? diagram.content ?? component.content ?? '');
    // Figure payloads are size-capped (issue #97): a multi-MB data URL would stall
    // the compositor and is rejected rather than partially decoded.
    const oversized = rawContent.length > SANITIZE_LIMITS.imageChars;
    const content = oversized ? '' : rawContent;
    const wrap = el('div', 'l1-figure l1-surface');
    const img = document.createElement('img');
    img.alt = String(spec.alt ?? spec.caption ?? component.content ?? 'figure');
    let imageError = '';
    if (oversized) {
      imageError = 'figure payload exceeds the 8 MB host limit';
    } else if (format === 'svg' || content.trimStart().startsWith('<svg')) {
      // Sanitize before encoding (issue #97): svg can carry script/foreignObject —
      // inside an <img> it is inert anyway, but defense in depth costs nothing.
      let sanitizedSvg = '';
      try { sanitizedSvg = content.trim() ? sanitizeSvg(content) : ''; } catch { sanitizedSvg = ''; }
      if (!sanitizedSvg.trim() || !/<svg[\s>]/i.test(sanitizedSvg)) {
        imageError = 'figure SVG payload was empty or rejected by sanitization';
      } else {
        img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(sanitizedSvg)}`;
      }
    } else if (/^data:image\//i.test(content) || /^(\.\/|\/)/.test(content)) {
      img.src = content;
    } else if (/^(png|jpe?g|gif|webp|bmp)$/.test(format) && /^[a-z0-9+/=\r\n]+$/i.test(content) && content.length > 32) {
      const mime = format.startsWith('jp') ? 'jpeg' : format;
      img.src = `data:image/${mime};base64,${content.replace(/\s+/g, '')}`;
    } else if (content) {
      imageError = 'figure image reference is not directly renderable by the offline host; provide SVG/data-image content or extend the daemon bridge';
    }
    // #237/#257 edge: image blend must obey explicit host tokens. A valid
    // screen/multiply token selects the class; normal/invalid/forced-colors/
    // reduced-motion tokens fail open (no class) rather than applying the
    // legacy hard-coded polarity blend. No token keeps legacy polarity blend.
    const chooseImageBlendClass = () => {
      const hostRecord = component && component.host && typeof component.host === 'object' && !Array.isArray(component.host)
        ? component.host : {};
      const pick = (key) => hostRecord[key] !== undefined ? hostRecord[key] : (component ? component[key] : undefined);
      if (pick('hostForcedColors') === true || pick('hostMotion') === 'none') return '';
      if (pick('hostForcedColors') !== undefined && typeof pick('hostForcedColors') !== 'boolean') return '';
      if (pick('hostMotion') !== undefined && pick('hostMotion') !== 'full') return '';
      const mode = pick('hostOpticalBlendMode');
      if (mode === undefined) return componentPolarity(component) === 'dark' ? 'blend-invert' : 'blend-multiply';
      if (mode === 'screen') return 'blend-invert';
      if (mode === 'multiply') return 'blend-multiply';
      return '';
    };
    if (spec.opticalBlend !== false) {
      const blendClass = chooseImageBlendClass();
      if (blendClass) img.classList.add(blendClass);
    }
    img.addEventListener('load', queueHitReport);
    wrap.__l1Dispose = () => {
      try { if (typeof img.removeEventListener === 'function') img.removeEventListener('load', queueHitReport); } catch {}
      wrap.__l1Dispose = null;
    };
    if (img.src) wrap.appendChild(img);
    if (imageError) {
      wrap.dataset.figureStatus = 'invalid';
      wrap.appendChild(el('div', 'l1-error', imageError));
    }
    const caption = el('div', 'l1-figure-caption');
    const captionText = el('span');
    appendRichText(captionText, spec.caption ?? component.content ?? '');
    caption.appendChild(captionText);
    if (spec.sourceLabel) caption.appendChild(el('span', 'l1-source', `来源: ${spec.sourceLabel}`));
    wrap.appendChild(caption);
    return wrap;
  }

  // ---------------------------------------------------------------------
  // Inline visual explanation / web image citation host gate (#73/#237).
  // The daemon must resolve the image and send a local base64 data URL; this
  // page never fetches a network image. visualCitationMeta() is the final
  // defensive gate for normalized daemon payloads and stays DOM-free so the
  // same rules can be tested offline. Equal to runtime visual-citation-bridge.
  // ---------------------------------------------------------------------
  // <l1-visual-citation-pure>
  const VISUAL_CITATION_ALLOWED_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
  const VISUAL_CITATION_MAX_IMAGE_BYTES = 4 * 1024 * 1024;
  const VISUAL_CITATION_MAX_DATA_URL_CHARS = Math.ceil(VISUAL_CITATION_MAX_IMAGE_BYTES / 3) * 4 + 96;
  const VISUAL_CITATION_FALLBACK_ALT = 'Visual citation image';

  function visualCitationText(value, maxLength) {
    if (typeof value !== 'string') return '';
    let text = value.normalize('NFC');
    text = text
      .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<\/?[a-zA-Z][^>]*>/g, ' ')
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\u061C\uFEFF]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return text.length > maxLength ? '' : text;
  }

  function visualCitationBase64Value(code) {
    if (code >= 65 && code <= 90) return code - 65; // A-Z
    if (code >= 97 && code <= 122) return code - 97 + 26; // a-z
    if (code >= 48 && code <= 57) return code - 48 + 52; // 0-9
    if (code === 43) return 62; // +
    if (code === 47) return 63; // /
    return -1;
  }

  function visualCitationImage(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const dataUrl = value.dataUrl;
    if (typeof dataUrl !== 'string' || dataUrl.length > VISUAL_CITATION_MAX_DATA_URL_CHARS) return null;
    // #237 edge: split at the first comma instead of capturing the whole
    // (up to ~5.6 MB) base64 payload with a regex group; only the tiny header is
    // matched. The payload must still be canonical standard base64.
    const comma = dataUrl.indexOf(',');
    if (comma < 0) return null;
    const match = /^data:(image\/(?:png|jpeg|webp|gif));base64$/i.exec(dataUrl.slice(0, comma));
    if (!match) return null;
    const base64 = dataUrl.slice(comma + 1);
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return null;
    const mime = match[1].toLowerCase();
    if (base64.length === 0 || base64.length % 4 !== 0) return null;
    const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
    if (padding > 0) {
      // O(1) canonical tail-padding-bit check, matching visual-citation-bridge:
      // unused low bits of the last data character must be zero.
      const lastValue = visualCitationBase64Value(base64.charCodeAt(base64.length - padding - 1));
      const unusedMask = padding === 2 ? 0x0f : 0x03;
      if (lastValue < 0 || (lastValue & unusedMask) !== 0) return null;
    }
    const byteLength = (base64.length / 4) * 3 - padding;
    if (!Number.isInteger(byteLength) || byteLength < 1 || byteLength > VISUAL_CITATION_MAX_IMAGE_BYTES) return null;
    if (value.mimeType !== undefined && String(value.mimeType).toLowerCase() !== mime) return null;
    return { mimeType: mime, dataUrl: 'data:' + mime + ';base64,' + base64, byteLength: byteLength };
  }

  function visualCitationSource(value) {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'object' || Array.isArray(value)) return undefined;
    const rawUrl = value.url;
    let href = null;
    let host = '';
    if (rawUrl !== undefined && rawUrl !== null) {
      if (typeof rawUrl !== 'string' || rawUrl.length > 2048) return undefined;
      let parsed;
      try { parsed = new URL(rawUrl); } catch { return undefined; }
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
      if (parsed.username || parsed.password) return undefined;
      href = parsed.href;
      host = parsed.hostname.toLowerCase().replace(/\.$/, '');
    }
    let domain = typeof value.domain === 'string' ? value.domain.trim().toLowerCase().replace(/\.$/, '') : '';
    if (!domain) domain = host;
    if (!domain || domain.length > 253 || /[\s/?#@:\\]/.test(domain)) return undefined;
    if (!domain.split('.').every(function (label) { return label.length > 0 && label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label); })) return undefined;
    if (host) {
      if (domain.replace(/^www\./, '') !== host.replace(/^www\./, '')) return undefined;
      domain = host;
    } else {
      try {
        const probe = new URL('https:' + '//' + domain);
        if (probe.hostname.toLowerCase().replace(/\.$/, '') !== domain) return undefined;
      } catch { return undefined; }
    }
    const label = visualCitationText(value.label, 160) || null;
    return { label: label, domain: domain, url: href };
  }

  function visualCitationDocumentId(value) {
    if (typeof value !== 'string') return '';
    const text = value.trim();
    if (!text || text.length > 200 || /[\u0000-\u001f\u007f]/.test(text)) return '';
    return text;
  }

  function visualCitationBbox(value) {
    let x;
    let y;
    let width;
    let height;
    if (Array.isArray(value) && value.length === 4) {
      x = value[0]; y = value[1]; width = value[2]; height = value[3];
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      x = value.x ?? value.left;
      y = value.y ?? value.top;
      width = value.width ?? value.w;
      height = value.height ?? value.h;
    }
    if (![x, y, width, height].every((part) => typeof part === 'number' && Number.isFinite(part))) return null;
    if (width <= 0 || height <= 0) return null;
    return { x: x, y: y, width: width, height: height };
  }

  /**
   * Optional #247 citation target, carried either at the payload top level
   * (documentId/page/bbox) or under the optional "anchor" member. All three
   * fields are required before an inline focus marker is rendered; malformed
   * targets fail closed and simply leave the existing figure without a marker.
   */
  function visualCitationAnchor(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    const candidates = [];
    if (payload.anchor && typeof payload.anchor === 'object' && !Array.isArray(payload.anchor)) candidates.push(payload.anchor);
    if (payload.citationAnchor && typeof payload.citationAnchor === 'object' && !Array.isArray(payload.citationAnchor)) candidates.push(payload.citationAnchor);
    candidates.push(payload);
    for (const candidate of candidates) {
      const documentId = visualCitationDocumentId(candidate.documentId ?? candidate.document_id);
      const page = Number.isSafeInteger(candidate.page) && candidate.page > 0 ? candidate.page : null;
      const bbox = visualCitationBbox(candidate.bbox);
      if (documentId && page !== null && bbox) return { documentId: documentId, page: page, bbox: bbox };
    }
    return null;
  }

  function visualCitationMeta(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    if (payload.kind !== 'inline_visual_citation' || payload.version !== 1) return null;
    // #237 edge: malformed optional scalar/object shapes fail closed before any
    // DOM. Arrays are not plain records; opticalBlend must be a real boolean.
    if (payload.opticalBlend !== undefined && typeof payload.opticalBlend !== 'boolean') return null;
    const image = visualCitationImage(payload.image);
    if (!image) return null;
    const caption = payload.caption && typeof payload.caption === 'object' && !Array.isArray(payload.caption) ? payload.caption : null;
    if (!caption) return null;
    if (caption.title !== undefined && caption.title !== null && typeof caption.title !== 'string') return null;
    if (caption.text !== undefined && caption.text !== null && typeof caption.text !== 'string') return null;
    if (payload.image.alt !== undefined && payload.image.alt !== null && typeof payload.image.alt !== 'string') return null;
    const title = visualCitationText(caption.title, 160);
    const text = visualCitationText(caption.text, 1000);
    const alt = visualCitationText(payload.image.alt, 300) || title || text.slice(0, 300).trim() || VISUAL_CITATION_FALLBACK_ALT;
    const source = visualCitationSource(payload.source);
    if (source === undefined) return null;
    const anchor = visualCitationAnchor(payload);
    const meta = {
      imageSrc: image.dataUrl,
      imageMimeType: image.mimeType,
      imageBytes: image.byteLength,
      title: title,
      caption: text,
      alt: alt,
      source: source,
      sourceLabel: source ? (source.label || source.domain) : '',
      sourceDomain: source ? source.domain : '',
      sourceUrl: source && source.url ? source.url : '',
      opticalBlend: payload.opticalBlend !== false,
    };
    // Keep the legacy meta shape byte-for-byte for payloads without a target;
    // the optional anchor appears only when all three locator fields validate.
    if (anchor) meta.anchor = anchor;
    return meta;
  }
  // </l1-visual-citation-pure>

  function renderVisualCitationFigure(component, meta) {
    const wrap = el('div', 'l1-figure l1-surface l1-visual-citation');
    wrap.dataset.visualCitation = '1';
    const img = document.createElement('img');
    img.alt = meta.alt;
    img.src = meta.imageSrc;
    img.decoding = 'async';
    // #237/#257 edge: image blend must obey explicit host tokens. A valid
    // screen/multiply token selects the class; normal/invalid/forced-colors/
    // reduced-motion tokens fail open (no class) rather than applying the
    // legacy hard-coded polarity blend. No token keeps legacy polarity blend.
    const chooseImageBlendClass = () => {
      const hostRecord = component && component.host && typeof component.host === 'object' && !Array.isArray(component.host)
        ? component.host : {};
      const pick = (key) => hostRecord[key] !== undefined ? hostRecord[key] : (component ? component[key] : undefined);
      if (pick('hostForcedColors') === true || pick('hostMotion') === 'none') return '';
      if (pick('hostForcedColors') !== undefined && typeof pick('hostForcedColors') !== 'boolean') return '';
      if (pick('hostMotion') !== undefined && pick('hostMotion') !== 'full') return '';
      const mode = pick('hostOpticalBlendMode');
      if (mode === undefined) return componentPolarity(component) === 'dark' ? 'blend-invert' : 'blend-multiply';
      if (mode === 'screen') return 'blend-invert';
      if (mode === 'multiply') return 'blend-multiply';
      return '';
    };
    if (meta.opticalBlend) {
      const blendClass = chooseImageBlendClass();
      if (blendClass) img.classList.add(blendClass);
    }
    img.addEventListener('load', queueHitReport);
    wrap.appendChild(img);
    const caption = el('div', 'l1-figure-caption l1-visual-caption');
    const copy = el('span', 'l1-visual-caption-copy');
    if (meta.title) copy.appendChild(el('strong', 'l1-visual-title', meta.title));
    if (meta.caption) copy.appendChild(el('span', 'l1-visual-caption-text', meta.caption));
    if (copy.childNodes.length) caption.appendChild(copy);
    if (meta.source) {
      const attribution = el('span', 'l1-source l1-visual-source');
      attribution.textContent = '来源: ';
      const visible = meta.source.label || meta.source.domain;
      if (meta.source.url) {
        const link = document.createElement('a');
        link.className = 'l1-visual-source-link';
        link.href = meta.source.url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer nofollow';
        link.referrerPolicy = 'no-referrer';
        link.textContent = visible;
        link.addEventListener('click', (event) => event.stopPropagation());
        attribution.appendChild(link);
      } else {
        attribution.appendChild(el('span', 'l1-visual-source-label', visible));
      }
      if (meta.source.label && meta.source.label !== meta.source.domain) {
        attribution.appendChild(el('span', 'l1-visual-domain', ' · ' + meta.source.domain));
      }
      caption.appendChild(attribution);
    }
    if (meta.anchor) {
      const anchorButton = el('button', 'l1-citation-anchor', '↗');
      anchorButton.type = 'button';
      anchorButton.dataset.citationAnchor = '1';
      anchorButton.setAttribute('aria-label', '定位引用：第 ' + meta.anchor.page + ' 页');
      const focusCitation = () => sendCitationFocusEvent(component, meta.anchor);
      anchorButton.addEventListener('click', (event) => {
        if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
        if (event && typeof event.preventDefault === 'function') event.preventDefault();
        focusCitation();
      });
      anchorButton.addEventListener('pointerenter', focusCitation);
      anchorButton.addEventListener('pointerdown', (event) => {
        if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
      });
      caption.appendChild(anchorButton);
    }
    if (caption.childNodes.length) wrap.appendChild(caption);
    return wrap;
  }

  // #247 citation anchor: one structured interaction on the existing IPC
  // channel. No document fetch, no popup and no programmatic focus move.
  function sendCitationFocusEvent(component, anchor) {
    if (!anchor || typeof anchor !== 'object') return false;
    const bbox = anchor.bbox;
    if (!bbox || typeof bbox !== 'object') return false;
    const payload = {
      event: 'citation_focus',
      documentId: String(anchor.documentId),
      page: anchor.page,
      bbox: { x: bbox.x, y: bbox.y, width: bbox.width, height: bbox.height },
    };
    const cardId = component && typeof component.id === 'string' && component.id ? component.id : 'visual-citation';
    sendUiEvent(cardId, 'citation_focus', { ...payload, data: payload });
    return true;
  }

  function renderMathInto(wrap, tex, displayMode) {
    if (wrap.__l1MathDisposed === true) return;
    ensureMathDispose(wrap);
    wrap.__l1MathGeneration = (Number(wrap.__l1MathGeneration) || 0) + 1;
    clearMathRenderArtifacts(wrap);
    wrap.textContent = '';
    wrap.dataset.mathStatus = '';
    if (typeof wrap.removeAttribute === 'function') {
      try { wrap.removeAttribute('style'); } catch {}
    }
    const rendered = renderKatexSanitized(tex, displayMode === true);
    if (rendered.ok) {
      wrap.innerHTML = rendered.html;
      wrap.dataset.mathStatus = 'rendered';
      return;
    }
    const fallback = el('code', `${KATEX_FALLBACK_CLASS}${displayMode === true ? ' l1-math-block' : ''}`);
    fallback.textContent = katexFallbackText(tex);
    fallback.dataset.mathStatus = rendered.reason ?? 'fallback';
    wrap.appendChild(fallback);
    wrap.dataset.mathStatus = rendered.reason ?? 'fallback';
  }

  function renderMath(component) {
    const diagram = isPlainObject(component.diagram) ? component.diagram : {};
    const rawTex = String(component.math ?? diagram.content ?? component.figure?.content ?? component.content ?? '');
    const wrap = el('div', 'l1-math l1-surface');
    ensureMathDispose(wrap);
    const requestedDisplay = component.displayMode !== false;
    if (rawTex.length > KATEX_MAX_TEX_CHARS + 32) {
      const fallback = el('code', `${KATEX_FALLBACK_CLASS}${requestedDisplay ? ' l1-math-block' : ''}`);
      fallback.textContent = katexFallbackText(rawTex);
      fallback.dataset.mathStatus = 'oversized';
      wrap.appendChild(fallback);
      wrap.dataset.mathStatus = 'oversized';
      return wrap;
    }
    const parsed = normalizeMathPayload(rawTex, component.displayMode);
    if (!parsed.tex.trim()) {
      const fallback = el('code', `${KATEX_FALLBACK_CLASS} l1-math-block`);
      fallback.textContent = katexFallbackText(rawTex);
      fallback.dataset.mathStatus = 'empty';
      wrap.appendChild(fallback);
      wrap.dataset.mathStatus = 'empty';
      return wrap;
    }
    if (window.katex) {
      renderMathInto(wrap, parsed.tex, parsed.displayMode);
    } else {
      // Lazy KaTeX (issue #124): show the source immediately, then swap in the
      // typeset formula once the vendor bundle has loaded.
      renderMathInto(wrap, parsed.tex, parsed.displayMode);
      const generation = Number(wrap.__l1MathGeneration) || 0;
      let pending;
      try { pending = ensureKatex(); } catch { pending = null; }
      if (pending && typeof pending.then === 'function') {
        Promise.resolve(pending).then((ok) => {
          if (!ok || wrap.__l1MathDisposed === true || wrap.__l1MathGeneration !== generation || !wrap.isConnected) return;
          renderMathInto(wrap, parsed.tex, parsed.displayMode);
          queueHitReport();
        }).catch(() => {});
      }
    }
    return wrap;
  }

  const MERMAID_RENDER_TIMEOUT_MS = 4000;
  const MERMAID_FALLBACK_MAX_CHARS = 1024;
  const MERMAID_ERROR_MAX_CHARS = 200;

  function mermaidFallbackExcerpt(value) {
    let text = String(value ?? '');
    text = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, ' ');
    if (!text.trim()) return '';
    if (text.length > MERMAID_FALLBACK_MAX_CHARS) {
      let cut = MERMAID_FALLBACK_MAX_CHARS - 1;
      const code = text.charCodeAt(cut - 1);
      if (code >= 0xD800 && code <= 0xDBFF) cut -= 1;
      text = text.slice(0, cut) + '…';
    }
    return text;
  }

  function mermaidErrorSummary(error) {
    const raw = error && typeof error.message === 'string' ? error.message : String(error ?? 'unknown error');
    let text = raw.replace(/[\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!text) text = 'unknown error';
    return text.length > MERMAID_ERROR_MAX_CHARS ? text.slice(0, MERMAID_ERROR_MAX_CHARS - 1) + '…' : text;
  }

  function removeMermaidTemp(wrap, expectedId) {
    if (!wrap) return false;
    if (expectedId !== undefined && wrap.__l1MermaidRenderId !== expectedId) return false;
    const id = wrap.__l1MermaidRenderId;
    wrap.__l1MermaidRenderId = null;
    if (!id) return false;
    try {
      if (typeof document !== 'undefined' && document && typeof document.getElementById === 'function') {
        const temporary = document.getElementById(id);
        if (temporary && temporary !== wrap && typeof temporary.remove === 'function') temporary.remove();
      }
    } catch {}
    return true;
  }

  function ensureMermaidDispose(wrap) {
    if (!wrap || (typeof wrap.__l1Dispose === 'function' && wrap.__l1Dispose.__l1MermaidCleanup === true)) return;
    const dispose = () => {
      wrap.__l1MermaidDisposed = true;
      wrap.__l1MermaidGeneration = (Number(wrap.__l1MermaidGeneration) || 0) + 1;
      if (wrap.__l1MermaidTimer) {
        try { clearTimeout(wrap.__l1MermaidTimer); } catch {}
        wrap.__l1MermaidTimer = 0;
      }
      removeMermaidTemp(wrap);
      wrap.textContent = '';
      if (wrap.dataset) delete wrap.dataset.mermaidStatus;
      if (wrap.__l1Dispose === dispose) wrap.__l1Dispose = null;
    };
    dispose.__l1MermaidCleanup = true;
    wrap.__l1Dispose = dispose;
  }

  function mermaidRenderFallback(wrap, status, message, code) {
    if (!wrap || wrap.__l1MermaidDisposed === true) return;
    wrap.textContent = '';
    wrap.dataset.mermaidStatus = status;
    wrap.appendChild(el('div', 'l1-error', message));
    const excerpt = mermaidFallbackExcerpt(code);
    if (excerpt) wrap.appendChild(el('pre', 'l1-body-text l1-mermaid-fallback', excerpt));
    queueHitReport();
  }

  function runMermaidRender(wrap, code, component) {
    if (!wrap) return;
    ensureMermaidDispose(wrap);
    if (wrap.__l1MermaidDisposed === true) return;
    if (wrap.__l1MermaidTimer) {
      try { clearTimeout(wrap.__l1MermaidTimer); } catch {}
      wrap.__l1MermaidTimer = 0;
    }
    removeMermaidTemp(wrap);
    const serial = ++mermaidSerial;
    const renderId = 'l1-mermaid-' + serial;
    const generation = (Number(wrap.__l1MermaidGeneration) || 0) + 1;
    wrap.__l1MermaidGeneration = generation;
    wrap.__l1MermaidRenderId = renderId;
    wrap.textContent = '';
    wrap.dataset.mermaidStatus = 'rendering';
    wrap.appendChild(el('div', 'l1-muted', 'Rendering diagram…'));

    let settled = false;
    let timerId = 0;
    const clearMyTimer = () => {
      if (!timerId) return;
      const id = timerId;
      timerId = 0;
      try { clearTimeout(id); } catch {}
      if (wrap.__l1MermaidTimer === id) wrap.__l1MermaidTimer = 0;
    };
    const stillCurrent = () => wrap.__l1MermaidDisposed !== true
      && wrap.__l1MermaidGeneration === generation
      && wrap.isConnected === true;
    const fail = (status, message) => {
      if (settled) return;
      if (!stillCurrent()) { settled = true; clearMyTimer(); removeMermaidTemp(wrap, renderId); return; }
      settled = true;
      clearMyTimer();
      removeMermaidTemp(wrap, renderId);
      mermaidRenderFallback(wrap, status, message, code);
    };

    let pending;
    try {
      if (!window.mermaid || typeof window.mermaid.initialize !== 'function' || typeof window.mermaid.render !== 'function') {
        fail('unavailable', 'Mermaid renderer unavailable offline');
        return;
      }
      window.mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        maxTextSize: 60000,
        maxEdges: 500,
        htmlLabels: false,
        theme: componentPolarity(component) === 'dark' ? 'dark' : 'neutral',
        flowchart: { htmlLabels: false, useMaxWidth: true },
        sequence: { useMaxWidth: true },
      });
      pending = window.mermaid.render(renderId, code);
    } catch (error) {
      fail('failed', 'Mermaid render failed: ' + mermaidErrorSummary(error));
      return;
    }
    if (!pending || typeof pending.then !== 'function') {
      fail('failed', 'Mermaid render failed: renderer returned no result');
      return;
    }

    timerId = setTimeout(() => {
      if (settled) return;
      fail('timeout', 'Mermaid render timed out');
    }, MERMAID_RENDER_TIMEOUT_MS);
    wrap.__l1MermaidTimer = timerId;

    Promise.resolve(pending).then((result) => {
      if (settled) return;
      if (!stillCurrent()) { settled = true; clearMyTimer(); removeMermaidTemp(wrap, renderId); return; }
      let svgSource = '';
      try {
        svgSource = result && typeof result.svg === 'string' ? result.svg : '';
      } catch (error) {
        fail('failed', 'Mermaid render failed: ' + mermaidErrorSummary(error));
        return;
      }
      if (!svgSource.trim()) {
        fail('failed', 'Mermaid render failed: renderer returned no SVG');
        return;
      }
      let container;
      try {
        const cleanSvg = sanitizeSvg(svgSource, renderId);
        container = document.createElement('div');
        container.className = 'l1-diagram';
        container.innerHTML = typeof cleanSvg === 'string' ? cleanSvg : '';
      } catch (error) {
        fail('sanitized', 'Mermaid output was rejected by sanitization');
        return;
      }
      if (!container.firstChild) {
        fail('sanitized', 'Mermaid output was rejected by sanitization');
        return;
      }
      settled = true;
      clearMyTimer();
      removeMermaidTemp(wrap, renderId);
      wrap.textContent = '';
      wrap.dataset.mermaidStatus = 'rendered';
      wrap.appendChild(container);
      queueHitReport();
    }).catch((error) => {
      fail('failed', 'Mermaid render failed: ' + mermaidErrorSummary(error));
    });
  }

  function renderMermaid(component) {
    const diagram = isPlainObject(component.diagram) ? component.diagram : {};
    const rawCode = String(component.mermaid ?? diagram.content ?? component.figure?.content ?? component.content ?? '');
    const wrap = el('div', 'l1-mermaid l1-surface l1-diagram');
    ensureMermaidDispose(wrap);
    if (!rawCode.trim()) {
      mermaidRenderFallback(wrap, 'empty', 'empty Mermaid payload', '');
      return wrap;
    }
    if (rawCode.length > SANITIZE_LIMITS.mermaidChars) {
      mermaidRenderFallback(wrap, 'oversized', 'Mermaid payload exceeds the 64KB host limit', rawCode);
      return wrap;
    }
    // Drop control characters that can confuse the Mermaid lexer without changing
    // normal diagram sources.
    const code = rawCode.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
    if (!code.trim()) {
      mermaidRenderFallback(wrap, 'empty', 'empty Mermaid payload', '');
      return wrap;
    }
    if (!window.mermaid) {
      wrap.dataset.mermaidStatus = 'loading';
      wrap.appendChild(el('div', 'l1-muted', 'Loading diagram renderer…'));
      const generation = (Number(wrap.__l1MermaidGeneration) || 0) + 1;
      wrap.__l1MermaidGeneration = generation;
      let settled = false;
      let timerId = 0;
      const clearMyTimer = () => {
        if (!timerId) return;
        const id = timerId;
        timerId = 0;
        try { clearTimeout(id); } catch {}
        if (wrap.__l1MermaidTimer === id) wrap.__l1MermaidTimer = 0;
      };
      const stillLoading = () => wrap.__l1MermaidDisposed !== true
        && wrap.__l1MermaidGeneration === generation && wrap.isConnected === true;
      const fail = (status, message) => {
        if (settled) return;
        settled = true;
        clearMyTimer();
        if (stillLoading()) mermaidRenderFallback(wrap, status, message, code);
      };
      timerId = setTimeout(() => fail('timeout', 'Mermaid render timed out'), MERMAID_RENDER_TIMEOUT_MS);
      wrap.__l1MermaidTimer = timerId;

      let pending;
      try { pending = ensureMermaid(); } catch (error) {
        fail('failed', 'Mermaid render failed: ' + mermaidErrorSummary(error));
        return wrap;
      }
      if (!pending || typeof pending.then !== 'function') {
        fail('failed', 'Mermaid render failed: renderer returned no result');
        return wrap;
      }
      Promise.resolve(pending).then((ok) => {
        if (settled) return;
        if (!stillLoading()) { settled = true; clearMyTimer(); return; }
        settled = true;
        clearMyTimer();
        if (ok && window.mermaid) {
          runMermaidRender(wrap, code, component);
        } else {
          wrap.textContent = '';
          mermaidRenderFallback(wrap, 'unavailable', 'Mermaid renderer unavailable offline', code);
        }
      }).catch((error) => {
        fail('failed', 'Mermaid render failed: ' + mermaidErrorSummary(error));
      });
      return wrap;
    }
    runMermaidRender(wrap, code, component);
    return wrap;
  }

  function calibrationTargetAriaLabel(component) {
    const suffix = String(component.content ?? '').trim().replace(/\s+/g, ' ').slice(0, 48);
    return suffix ? 'Eye calibration target ' + suffix : 'Eye calibration target';
  }

  // WebView2-rendered EyeTrax calibration bullseye. The calibration script sends
  // kind:'diagram' with diagram.format:'calibration_target'; this renderer lives
  // in the hot-reloadable host layer and is independent of the native DComp glint.
  function renderCalibrationTarget(component) {
    const target = el('div', 'l1-calibration-target');
    target.setAttribute('role', 'img');
    target.setAttribute('aria-label', calibrationTargetAriaLabel(component));
    return target;
  }

  function updateCalibrationTarget(existing, component) {
    const target = existing.querySelector('.l1-calibration-target');
    if (target) target.setAttribute('aria-label', calibrationTargetAriaLabel(component));
  }

  function renderText(component) {
    const node = el('div', 'l1-body-text l1-surface');
    appendRichText(node, String(component.content ?? '').slice(0, SANITIZE_LIMITS.textChars));
    return node;
  }

  // ---------- Live Surface (issue #91 gap 3): zero-token local interaction ----------
  // Declarative parametric curve + slider bank, or draggable node graph. All
  // recompute happens locally in the WebView at rAF cadence — zero LLM round
  // trips; the final state is debounce-reported as a uiEvent on release.
  // Safe whitelist math evaluator (issue #93): expressions come over MCP and can be
  // prompt-injected — dynamic code evaluation would allow arbitrary JS, freezing the L1 layer
  // or forging reverse-channel uiEvents. Recursive-descent over a strict grammar:
  // numbers, + - * / ^ %, parens, unary minus, x, p.<sliderId>, whitelisted funcs.
  function compileExpression(expr) {
    if (typeof expr !== 'string' || expr.length === 0 || expr.length > 400) return null;
    const FUNCS = {
      sin: Math.sin, cos: Math.cos, tan: Math.tan, asin: Math.asin, acos: Math.acos, atan: Math.atan,
      exp: Math.exp, log: Math.log, sqrt: Math.sqrt, abs: Math.abs, floor: Math.floor, ceil: Math.ceil,
      pow: Math.pow, min: Math.min, max: Math.max, sign: Math.sign, round: Math.round,
    };
    const CONSTS = { PI: Math.PI, E: Math.E, pi: Math.PI, e: Math.E };
    const tokens = [];
    let i = 0;
    while (i < expr.length) {
      const ch = expr[i];
      if (ch === ' ' || ch === '\t') { i += 1; continue; }
      if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(expr[i + 1] || ''))) {
        let j = i;
        while (j < expr.length && /[0-9.eE]/.test(expr[j])) {
          if ((expr[j] === 'e' || expr[j] === 'E') && (expr[j + 1] === '+' || expr[j + 1] === '-')) {
            j += 2;
            continue;
          }
          j += 1;
        }
        const num = Number(expr.slice(i, j));
        if (!Number.isFinite(num)) return null;
        tokens.push({ t: 'num', v: num });
        i = j;
        continue;
      }
      if (/[A-Za-z_]/.test(ch)) {
        let j = i;
        while (j < expr.length && /[A-Za-z0-9_]/.test(expr[j])) j += 1;
        tokens.push({ t: 'ident', v: expr.slice(i, j) });
        i = j;
        continue;
      }
      if ('+-*/^%(),.'.includes(ch)) {
        tokens.push({ t: 'op', v: ch });
        i += 1;
        continue;
      }
      return null; // unknown char — reject entire expression
    }
    let pos = 0;
    const peek = () => tokens[pos];
    const eat = () => tokens[pos++];
    function parseExpr() {
      let left = parseTerm();
      while (peek()?.t === 'op' && (peek().v === '+' || peek().v === '-')) {
        const op = eat().v;
        const right = parseTerm();
        left = op === '+' ? ['add', left, right] : ['sub', left, right];
      }
      return left;
    }
    function parseTerm() {
      let left = parseFactor();
      while (peek()?.t === 'op' && (peek().v === '*' || peek().v === '/' || peek().v === '%')) {
        const op = eat().v;
        const right = parseFactor();
        left = op === '*' ? ['mul', left, right] : op === '/' ? ['div', left, right] : ['mod', left, right];
      }
      return left;
    }
    function parseFactor() {
      return parseUnary();
    }
    // Math precedence: power binds tighter than unary minus, so -x^2 === -(x^2),
    // while the exponent itself may carry a sign (x^-2). Right associative.
    function parseUnary() {
      if (peek()?.t === 'op' && peek().v === '-') {
        eat();
        return ['neg', parseUnary()];
      }
      if (peek()?.t === 'op' && peek().v === '+') {
        eat();
        return parseUnary();
      }
      return parsePower();
    }
    function parsePower() {
      const base = parseAtom();
      if (peek()?.t === 'op' && peek().v === '^') {
        eat();
        const exponent = parseUnary();
        return ['pow2', base, exponent];
      }
      return base;
    }
    function parseAtom() {
      const tok = eat();
      if (!tok) throw new Error('eof');
      if (tok.t === 'num') return ['num', tok.v];
      if (tok.t === 'op' && tok.v === '(') {
        const inner = parseExpr();
        const close = eat();
        if (!close || close.v !== ')') throw new Error('paren');
        return inner;
      }
      if (tok.t === 'ident') {
        if (tok.v === 'x') return ['x'];
        if (tok.v in CONSTS) return ['num', CONSTS[tok.v]];
        if (tok.v === 'p') {
          const dot = eat();
          if (!dot || dot.v !== '.') throw new Error('p.dot');
          const name = eat();
          if (!name || name.t !== 'ident') throw new Error('p.name');
          return ['param', name.v];
        }
        if (peek()?.t === 'op' && peek().v === '(') {
          if (!(tok.v in FUNCS)) throw new Error('func');
          eat();
          const args = [];
          if (!(peek()?.t === 'op' && peek().v === ')')) {
            args.push(parseExpr());
            while (peek()?.t === 'op' && peek().v === ',') {
              eat();
              args.push(parseExpr());
            }
          }
          const close = eat();
          if (!close || close.v !== ')') throw new Error('fparen');
          return ['call', tok.v, args];
        }
        throw new Error('ident');
      }
      throw new Error('atom');
    }
    let ast;
    try {
      ast = parseExpr();
      if (pos !== tokens.length) return null;
    } catch {
      return null;
    }
    return (x, params) => {
      const evalNode = (node) => {
        switch (node[0]) {
          case 'num': return node[1];
          case 'x': return x;
          case 'param': {
            const v = params?.[node[1]];
            return typeof v === 'number' && Number.isFinite(v) ? v : 0;
          }
          case 'add': return evalNode(node[1]) + evalNode(node[2]);
          case 'sub': return evalNode(node[1]) - evalNode(node[2]);
          case 'mul': return evalNode(node[1]) * evalNode(node[2]);
          case 'div': return evalNode(node[1]) / evalNode(node[2]);
          case 'mod': return evalNode(node[1]) % evalNode(node[2]);
          case 'pow2': return Math.pow(evalNode(node[1]), evalNode(node[2]));
          case 'neg': return -evalNode(node[1]);
          case 'call': return FUNCS[node[1]](...node[2].map(evalNode));
          default: return 0;
        }
      };
      const out = evalNode(ast);
      return Number.isFinite(out) ? out : 0;
    };
  }

  // <l1-live-surface-guard-pure>
  // #91/#237 Live Surface boundary: the descriptor comes from model/runtime
  // payloads, so size, type and finiteness are validated before any canvas,
  // slider or node DOM is created. Any invalid descriptor fails closed to a
  // bounded plain-text note (never innerHTML, never a box).
  const LIVE_SURFACE_MAX_SLIDERS = 24;
  const LIVE_SURFACE_MAX_NODES = 128;
  const LIVE_SURFACE_MAX_EXPRESSION_CHARS = 400;
  const LIVE_SURFACE_MAX_ID_CHARS = 64;
  const LIVE_SURFACE_MAX_LABEL_CHARS = 160;
  const LIVE_SURFACE_FALLBACK_MAX_CHARS = 400;

  function liveSurfaceIsRecord(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  }

  function liveSurfaceNumber(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  }

  function liveSurfaceIdentifier(value) {
    if (typeof value !== 'string') return '';
    const text = value.trim();
    if (!text || text.length > LIVE_SURFACE_MAX_ID_CHARS) return '';
    if (/[\u0000-\u001f\u007f]/.test(text)) return '';
    return text;
  }

  function liveSurfaceLabel(value) {
    if (value === undefined || value === null) return '';
    if (typeof value !== 'string' || value.length > LIVE_SURFACE_MAX_LABEL_CHARS) return null;
    return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g, ' ').trim();
  }

  function normalizeLiveSurfaceSpec(raw) {
    if (!liveSurfaceIsRecord(raw)) return { ok: false, reason: 'descriptor', spec: null };

    let expression = raw.expression ?? raw.fn ?? '';
    if (typeof expression !== 'string' || expression.length > LIVE_SURFACE_MAX_EXPRESSION_CHARS) {
      return { ok: false, reason: 'expression', spec: null };
    }

    if (raw.dissolved !== undefined && typeof raw.dissolved !== 'boolean') {
      return { ok: false, reason: 'dissolved', spec: null };
    }
    const dissolved = raw.dissolved === true;

    if (raw.xRange !== undefined && !Array.isArray(raw.xRange)) {
      return { ok: false, reason: 'xRange', spec: null };
    }
    let xRange = [0, 10];
    if (Array.isArray(raw.xRange)) {
      if (raw.xRange.length !== 2) return { ok: false, reason: 'xRange', spec: null };
      const lo = liveSurfaceNumber(raw.xRange[0]);
      const hi = liveSurfaceNumber(raw.xRange[1]);
      if (lo === null || hi === null || lo === hi) return { ok: false, reason: 'xRange', spec: null };
      xRange = [lo, hi];
    }

    if (raw.sliders !== undefined && !Array.isArray(raw.sliders)) {
      return { ok: false, reason: 'sliders', spec: null };
    }
    const rawSliders = Array.isArray(raw.sliders) ? raw.sliders : [];
    if (rawSliders.length > LIVE_SURFACE_MAX_SLIDERS) return { ok: false, reason: 'sliders', spec: null };
    const sliders = [];
    const seenSliders = new Set();
    for (const slider of rawSliders) {
      if (!liveSurfaceIsRecord(slider)) return { ok: false, reason: 'slider', spec: null };
      const id = liveSurfaceIdentifier(slider.id !== undefined ? slider.id : slider.label);
      if (!id || seenSliders.has(id)) return { ok: false, reason: 'slider-id', spec: null };
      seenSliders.add(id);
      const label = liveSurfaceLabel(slider.label);
      if (label === null) return { ok: false, reason: 'label', spec: null };
      const readNumber = (value, fallback) => {
        if (value === undefined || value === null) return fallback;
        const parsed = liveSurfaceNumber(value);
        return parsed === null ? null : parsed;
      };
      const min = readNumber(slider.min, 0);
      const max = readNumber(slider.max, 1);
      const step = readNumber(slider.step, 0.01);
      const value = readNumber(slider.value ?? slider.default, min === null ? 0 : min);
      if (min === null || max === null || step === null || value === null) return { ok: false, reason: 'slider-range', spec: null };
      if (!(max > min) || !(step > 0)) return { ok: false, reason: 'slider-range', spec: null };
      sliders.push({
        id,
        label: label || id,
        min,
        max,
        step,
        value: Math.min(max, Math.max(min, value)),
      });
    }

    if (raw.nodes !== undefined && raw.nodes !== null && !Array.isArray(raw.nodes)) {
      return { ok: false, reason: 'nodes', spec: null };
    }
    let nodes = null;
    if (Array.isArray(raw.nodes)) {
      if (raw.nodes.length > LIVE_SURFACE_MAX_NODES) return { ok: false, reason: 'nodes', spec: null };
      nodes = [];
      const seenNodes = new Set();
      for (const node of raw.nodes) {
        if (!liveSurfaceIsRecord(node)) return { ok: false, reason: 'node', spec: null };
        const id = liveSurfaceIdentifier(node.id);
        if (!id || seenNodes.has(id)) return { ok: false, reason: 'node-id', spec: null };
        seenNodes.add(id);
        const x = liveSurfaceNumber(node.x);
        const y = liveSurfaceNumber(node.y);
        if (x === null || y === null) return { ok: false, reason: 'node-coordinate', spec: null };
        const label = liveSurfaceLabel(node.label);
        if (label === null) return { ok: false, reason: 'label', spec: null };
        nodes.push({ id, x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)), label });
      }
    }

    return {
      ok: true,
      reason: '',
      spec: { expression, xRange, sliders, nodes, dissolved },
    };
  }

  function liveSurfaceFallbackText(raw, reason) {
    const safeReason = typeof reason === 'string' && /^[a-z0-9_-]+$/i.test(reason) ? reason : 'invalid';
    let excerpt = '';
    if (typeof raw === 'string') {
      excerpt = raw;
    } else if (liveSurfaceIsRecord(raw)) {
      const candidate = raw.expression ?? raw.fn;
      if (typeof candidate === 'string') excerpt = candidate;
    }
    excerpt = excerpt
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g, '\uFFFD')
      .slice(0, LIVE_SURFACE_FALLBACK_MAX_CHARS);
    return 'Live Surface unavailable (' + safeReason + ')' + (excerpt ? ': ' + excerpt : '');
  }
  // </l1-live-surface-guard-pure>

  // #237/#250 discipline: each Live Surface node drag owns a temporary window
  // listener set (move/up/cancel/keydown/blur) plus one lostpointercapture
  // listener. Every exit path (pointerup, pointercancel, lostpointercapture,
  // window blur, Escape and component unmount) removes all of them before
  // releasing the capture; no drag leaves idle listeners behind.
  function installLiveSurfaceNodeDrag(canvas, nodes, draw, reportFinal) {
    let drag = null;
    let listenersAttached = false;

    function matchesPointer(event) {
      return Boolean(drag)
        && (drag.pointerId === undefined || event.pointerId === undefined || event.pointerId === drag.pointerId);
    }

    function detachWindowListeners() {
      if (!listenersAttached) return;
      listenersAttached = false;
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp, true);
      window.removeEventListener('pointercancel', onPointerCancel, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('blur', onWindowBlur);
    }

    function finish(report) {
      const current = drag;
      if (!current) return;
      drag = null;
      detachWindowListeners();
      if (current.lostCaptureAttached) {
        try { canvas.removeEventListener('lostpointercapture', onLostPointerCapture); } catch {}
        current.lostCaptureAttached = false;
      }
      if (current.captured) {
        try { canvas.releasePointerCapture(current.pointerId); } catch {}
      }
      if (report) reportFinal();
    }

    function onPointerMove(event) {
      if (!matchesPointer(event)) return;
      const current = drag;
      if (!current) return;
      const bounds = current.bounds;
      if (!bounds || !bounds.width || !bounds.height) return;
      nodes[current.index].x = clamp((event.clientX - bounds.left) / bounds.width, 0, 1);
      nodes[current.index].y = clamp((event.clientY - bounds.top) / bounds.height, 0, 1);
      draw();
    }

    function onPointerUp(event) {
      if (!matchesPointer(event)) return;
      finish(true);
    }

    function onPointerCancel(event) {
      if (!matchesPointer(event)) return;
      finish(true);
    }

    function onKeyDown(event) {
      if (!drag || event.key !== 'Escape') return;
      if (event.cancelable) event.preventDefault();
      if (typeof event.stopPropagation === 'function') event.stopPropagation();
      finish(true);
    }

    function onWindowBlur() {
      if (drag) finish(true);
    }

    function onLostPointerCapture(event) {
      if (!matchesPointer(event)) return;
      finish(true);
    }

    function onPointerDown(ev) {
      const bounds = canvas.getBoundingClientRect();
      if (!bounds.width || !bounds.height) return;
      const mx = ev.clientX - bounds.left;
      const my = ev.clientY - bounds.top;
      for (let i = 0; i < nodes.length; i += 1) {
        const nx = (Number(nodes[i].x) || 0) * bounds.width;
        const ny = (Number(nodes[i].y) || 0) * bounds.height;
        if ((mx - nx) ** 2 + (my - ny) ** 2 < 14 ** 2) {
          if (drag) finish(true);
          drag = {
            index: i,
            bounds,
            pointerId: ev.pointerId,
            captured: false,
            lostCaptureAttached: false,
          };
          try {
            if (ev.pointerId !== undefined && typeof canvas.setPointerCapture === 'function') {
              canvas.setPointerCapture(ev.pointerId);
              drag.captured = true;
            }
          } catch {}
          if (!listenersAttached) {
            listenersAttached = true;
            window.addEventListener('pointermove', onPointerMove, { passive: false });
            window.addEventListener('pointerup', onPointerUp, true);
            window.addEventListener('pointercancel', onPointerCancel, true);
            window.addEventListener('keydown', onKeyDown, true);
            window.addEventListener('blur', onWindowBlur);
          }
          if (typeof canvas.addEventListener === 'function') {
            canvas.addEventListener('lostpointercapture', onLostPointerCapture);
            drag.lostCaptureAttached = true;
          }
          ev.preventDefault();
          // Issue #99: a live-surface node drag must never also start a
          // whole-component drag; stop the pointerdown before the panel
          // drag handler on the component root sees it.
          ev.stopPropagation();
          break;
        }
      }
    }

    canvas.addEventListener('pointerdown', onPointerDown);
    return function disposeLiveSurfaceNodeDrag() {
      try { canvas.removeEventListener('pointerdown', onPointerDown); } catch {}
      if (drag) finish(false);
      else detachWindowListeners();
    };
  }

  function renderLiveSurfaceFallback(component, rawSpec, reason) {
    const wrap = el('div', 'l1-live-surface l1-live-fallback l1-surface');
    wrap.dataset.liveSurfaceStatus = reason || 'invalid';
    const text = el('code', 'l1-live-fallback-text');
    text.textContent = liveSurfaceFallbackText(rawSpec, reason);
    wrap.appendChild(text);
    return wrap;
  }

  function renderLiveSurface(component) {
    const rawSpec = isPlainObject(component.liveSurface)
      ? component.liveSurface
      : isPlainObject(component.live_surface)
        ? component.live_surface
        : (component.liveSurface ?? component.live_surface);
    const normalized = normalizeLiveSurfaceSpec(rawSpec);
    if (!normalized.ok) return renderLiveSurfaceFallback(component, rawSpec, normalized.reason);
    const spec = normalized.spec;
    const exprFn = compileExpression(spec.expression);
    if (spec.expression && !exprFn) return renderLiveSurfaceFallback(component, rawSpec, 'expression');
    const wrap = el('div', 'l1-live-surface l1-interactive l1-surface');
    const canvas = el('canvas', 'l1-live-canvas');
    // Unified geometry (issue #113): reuse rectFor()/cssRect() so the canvas CSS
    // box comes from the same DPR-corrected rect as every other component. The
    // backing store is CSS box x DPR (real pixels), the ctx transform keeps all
    // drawing in CSS units. flex:1 (host.css) gives the canvas the height left
    // over after the slider bank instead of squeezing the sliders out of the rect.
    const rect = rectFor(component);
    const cssBox = rect ? cssRect(rect, component.rectCoordinateSpace, component) : null;
    const canvasDpr = layoutScale(component);
    // Canvas 2D does not resolve var(): hand it a real RGB tuple computed from
    // the component's sampled accent instead of a CSS var() string (issue #93).
    const accentCss = rgbTupleCss(componentAccentRgb(component));
    const fallbackWidth = Math.max(120, (cssBox?.width ?? finiteNumber(component.width) ?? 320) - 16);
    const fallbackHeight = Math.max(80, (cssBox?.height ?? finiteNumber(component.height) ?? 200) - 16);
    let width = fallbackWidth;
    let height = fallbackHeight;
    function resizeCanvas() {
      const measuredW = canvas.clientWidth;
      const measuredH = canvas.clientHeight;
      width = Math.max(1, Math.round(measuredW > 0 ? measuredW : fallbackWidth));
      height = Math.max(1, Math.round(measuredH > 0 ? measuredH : fallbackHeight));
      const backingW = Math.max(1, Math.round(width * canvasDpr));
      const backingH = Math.max(1, Math.round(height * canvasDpr));
      if (canvas.width !== backingW) canvas.width = backingW;
      if (canvas.height !== backingH) canvas.height = backingH;
    }
    resizeCanvas();
    wrap.appendChild(canvas);

    const params = {};
    const sliders = spec.sliders;
    for (const slider of sliders) {
      params[slider.id] = slider.value;
    }
    const xRange = spec.xRange;
    const nodes = spec.nodes ? spec.nodes.map((n) => ({ ...n })) : null;

    function draw() {
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.setTransform(canvasDpr, 0, 0, canvasDpr, 0, 0);
      ctx.clearRect(0, 0, width, height);
      if (exprFn) {
        ctx.strokeStyle = accentCss;
        ctx.lineWidth = 2;
        ctx.beginPath();
        const samples = Math.max(64, width);
        let minY = Infinity;
        let maxY = -Infinity;
        const ys = [];
        for (let i = 0; i <= samples; i += 1) {
          const x = xRange[0] + ((xRange[1] - xRange[0]) * i) / samples;
          let y = NaN;
          try { y = Number(exprFn(x, params)); } catch { y = NaN; }
          ys.push(y);
          if (Number.isFinite(y)) { minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
        }
        if (!Number.isFinite(minY) || !Number.isFinite(maxY) || maxY - minY < 1e-9) {
          minY = -1; maxY = 1;
        }
        const pad = (maxY - minY) * 0.1;
        minY -= pad; maxY += pad;
        let started = false;
        for (let i = 0; i <= samples; i += 1) {
          const y = ys[i];
          if (!Number.isFinite(y)) { started = false; continue; }
          const px = (i / samples) * width;
          const py = height - ((y - minY) / (maxY - minY)) * height;
          if (!started) { ctx.moveTo(px, py); started = true; }
          else ctx.lineTo(px, py);
        }
        ctx.stroke();
      }
      if (nodes) {
        ctx.fillStyle = accentCss;
        for (const node of nodes) {
          const nx = (Number(node.x) || 0) * width;
          const ny = (Number(node.y) || 0) * height;
          ctx.beginPath();
          ctx.arc(nx, ny, 6, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }
    draw();
    if (typeof ResizeObserver === 'function') {
      let pendingResize = 0;
      function disposeResizeObserver() {
        observer.disconnect();
        if (pendingResize) {
          cancelAnimationFrame(pendingResize);
          pendingResize = 0;
        }
        if (wrap.__l1Dispose === disposeResizeObserver) wrap.__l1Dispose = null;
      }
      const observer = new ResizeObserver(() => {
        if (!wrap.isConnected) { disposeResizeObserver(); return; }
        if (pendingResize) return;
        pendingResize = requestAnimationFrame(() => {
          pendingResize = 0;
          if (!wrap.isConnected) return;
          resizeCanvas();
          draw();
        });
      });
      wrap.__l1Dispose = disposeResizeObserver;
      observer.observe(canvas);
    }

    // Standard interaction channel (issues #93/#110): live-surface state and
    // dissolve events ride sendUiEvent(kind: 'interaction') with a structured
    // `data` payload so the daemon can forward them through emit_ui_event_data.
    function sendLiveSurfaceEvent(action, payload) {
      const data = { event: action, id: component.id, ...payload };
      sendUiEvent(component.id, action, { event: action, id: component.id, ...payload, data });
    }
    function reportFinal() {
      sendLiveSurfaceEvent('liveSurface.state', {
        params: { ...params },
        nodes: nodes ? nodes.map((n) => ({ id: n.id, x: n.x, y: n.y })) : undefined,
      });
    }

    // Slider bank — local closed loop at display refresh, report on release only.
    for (const slider of sliders) {
      const key = String(slider.id ?? slider.label ?? 'p');
      const row = el('label', 'l1-live-slider l1-interactive');
      const text = el('span', 'l1-live-slider-label', String(slider.label ?? key));
      const input = document.createElement('input');
      input.type = 'range';
      input.min = String(Number(slider.min ?? 0));
      input.max = String(Number(slider.max ?? 1));
      input.step = String(Number(slider.step ?? 0.01));
      input.value = String(params[key]);
      const value = el('span', 'l1-live-slider-value', input.value);
      let raf = 0;
      input.addEventListener('input', () => {
        params[key] = Number(input.value) || 0;
        value.textContent = input.value;
        if (!raf) {
          raf = requestAnimationFrame(() => { raf = 0; draw(); });
        }
      });
      input.addEventListener('change', reportFinal);
      row.appendChild(text);
      row.appendChild(input);
      row.appendChild(value);
      wrap.appendChild(row);
    }

    // Draggable nodes — pointer capture keeps the drag alive even off-node and
    // the temporary window listener set is detached on every exit path.
    if (nodes) {
      canvas.classList.add('l1-interactive');
      const disposeLiveNodeDrag = installLiveSurfaceNodeDrag(canvas, nodes, draw, reportFinal);
      const previousDispose = wrap.__l1Dispose;
      const disposeLiveNodeDragAndObserver = () => {
        if (typeof previousDispose === 'function') {
          try { previousDispose(); } catch {}
        }
        disposeLiveNodeDrag();
        if (wrap.__l1Dispose === disposeLiveNodeDragAndObserver) wrap.__l1Dispose = null;
      };
      wrap.__l1Dispose = disposeLiveNodeDragAndObserver;
    }

    // Dissolve toggle (issue #91 gap 4): one-click live↔original switching —
    // the surface fades out revealing the untouched dead pixels underneath.
    const toggle = el('button', 'l1-live-toggle l1-interactive', '◐');
    toggle.type = 'button';
    toggle.title = 'dissolve live surface';
    // Issue #91: a persisted/remounted spec replays its dissolved state so the
    // surface comes back exactly as the user left it (instead of snapping back
    // to the live view). Any absent/false value keeps the live default.
    let dissolved = spec.dissolved === true;
    function syncDissolvedChrome() {
      wrap.classList.toggle('l1-dissolved', dissolved);
      toggle.classList.toggle('is-dissolved', dissolved);
      toggle.setAttribute('aria-pressed', dissolved ? 'true' : 'false');
      toggle.title = dissolved ? 'restore live surface' : 'dissolve live surface';
    }
    syncDissolvedChrome();
    toggle.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      dissolved = !dissolved;
      syncDissolvedChrome();
      sendLiveSurfaceEvent('liveSurface.dissolved', { dissolved });
    });
    wrap.appendChild(toggle);
    return wrap;
  }

  /** Render the normalized catalog spec through the hot-reloadable default catalog. */
  function renderCatalogContent(component) {
    if (component.__l1CatalogError) throw new Error(component.__l1CatalogError);
    if (!defaultCatalog) throw new Error('Universal UI component catalog is not loaded');
    const spec = component.__l1CatalogSpec;
    if (!spec) throw new Error('missing UI catalog component spec');
    return defaultCatalog.render(
      { type: spec.type, props: spec.props, id: component.id },
      {
        document,
        componentId: component.id,
        surfaceId: catalogSurfaceIdOf(component),
      },
    );
  }

  /** Run optional post-append lifecycle hooks (inline_mask_text autoFit). */
  function afterMountCatalogContent(hostSection, component) {
    if (!defaultCatalog || typeof defaultCatalog.afterMount !== 'function' || !component.__l1CatalogSpec) return;
    const catalogRoot = hostSection && typeof hostSection.querySelector === 'function'
      ? hostSection.querySelector('[data-l1-ui-component]') : null;
    if (!catalogRoot) return;
    defaultCatalog.afterMount(
      catalogRoot,
      { type: component.__l1CatalogSpec.type, props: component.__l1CatalogSpec.props },
      { document, componentId: component.id, surfaceId: catalogSurfaceIdOf(component) },
    );
  }

  function buildCatalogContent(component) {
    return renderCatalogContent(component);
  }

  function buildContent(component) {
    if (component.__l1CatalogError) throw new Error(component.__l1CatalogError);
    if (component.__l1CatalogSpec) return buildCatalogContent(component);
    switch (component.type) {
      case 'quiz_card':
      case 'quiz':
      case 'quizDeck':
        return renderQuiz(component);
      case 'chart':
        return renderChart(component);
      case 'table':
        return renderTable(component);
      case 'figure':
      case 'svg':
        return renderFigure(component);
      case 'math':
      case 'katex':
        return renderMath(component);
      case 'mermaid':
        return renderMermaid(component);
      case 'html_fragment': {
        const node = el('div', 'l1-html-fragment l1-interactive l1-surface');
        node.innerHTML = sanitizeHtml(component.diagram?.content ?? component.figure?.content ?? component.content);
        return node;
      }
      case 'live_surface':
        try {
          return renderLiveSurface(component);
        } catch (err) {
          post({ kind: 'render_error', id: String(component.id ?? ''), error: String(err && err.message ? err.message : err), stack: String(err && err.stack ? err.stack : '').slice(0, 400) });
          throw err;
        }
      case 'calibration-target':
        return renderCalibrationTarget(component);
      case 'diagram':
        if (component.diagram?.format === 'mermaid') return renderMermaid(component);
        if (component.diagram?.format === 'katex') return renderMath(component);
        if (component.diagram?.format === 'svg') return renderFigure(component);
        if (component.diagram?.format === 'html_fragment') {
          const node = el('div', 'l1-html-fragment l1-interactive l1-surface');
          node.innerHTML = sanitizeHtml(component.diagram.content ?? component.figure?.content ?? component.content);
          return node;
        }
        return renderText(component);
      default:
        return renderText(component);
    }
  }

  // Occlusion mask (issues #92/#113): visibleRects are page-space physical-pixel
  // fragments not covered by other windows. Convert them to component-local CSS
  // boxes once per layout_sync and express the exact union as one path() clip
  // (nonzero fill), so L-shaped multi-fragment occlusion is pixel-exact without
  // per-frame DOM churn or forced layout reads.
  function applyOcclusionClip(node, localRects) {
    if (!Array.isArray(localRects) || !localRects.length) {
      node.style.clipPath = '';
      node.__l1VisibleRects = undefined;
      return false;
    }
    const subpaths = [];
    for (const frag of localRects) {
      const left = Number(frag?.left);
      const top = Number(frag?.top);
      const right = Number(frag?.right);
      const bottom = Number(frag?.bottom);
      if (![left, top, right, bottom].every(Number.isFinite)) continue;
      if (right - left <= 0.5 || bottom - top <= 0.5) continue;
      subpaths.push(
        `M${left.toFixed(2)} ${top.toFixed(2)}h${(right - left).toFixed(2)}v${(bottom - top).toFixed(2)}h${(-(right - left)).toFixed(2)}z`,
      );
    }
    if (!subpaths.length) {
      node.style.clipPath = '';
      node.__l1VisibleRects = undefined;
      return false;
    }
    node.style.clipPath = `path("${subpaths.join(' ')}")`;
    node.__l1VisibleRects = localRects;
    return true;
  }

  // Re-apply occlusion state that was computed by the last layout_sync after an
  // interaction re-renders the component (mountComponent replaces the DOM node).
  function applyStoredLayoutState(node, component) {
    if (component.__layoutHidden) {
      node.classList.add('is-layout-hidden');
      return;
    }
    if (Array.isArray(component.__visibleCssRects) && component.__visibleCssRects.length) {
      applyOcclusionClip(node, component.__visibleCssRects);
    }
  }

  // #237 gate 6: frameless ink-only first frame. Three low-alpha rows follow
  // --l1-apca-ink-rgb, animate only for full motion, and are replaced (never
  // left behind) when the first body delta/ready rebuilds the component.
  function buildStreamSkeleton(component) {
    const wrap = el('div', 'l1-stream-skeleton');
    wrap.dataset.streamSkeleton = '1';
    wrap.setAttribute('role', 'status');
    wrap.setAttribute('aria-live', 'polite');
    wrap.setAttribute('aria-label', 'Generating content');
    for (let row = 0; row < STREAM_SKELETON_ROWS; row += 1) {
      const line = el('span', 'l1-stream-skeleton-line');
      line.setAttribute('aria-hidden', 'true');
      wrap.appendChild(line);
    }
    return wrap;
  }

  // #237 gate 6: >8s heavy work becomes a visible single-line hint. Text only,
  // no popup, no focusable node, no listener; missing metadata returns null so
  // the host writes zero status DOM for ordinary components.
  function buildBackgroundStatus(component) {
    const status = normalizeBackgroundStatus(component);
    if (!status) return null;
    const node = el('div', 'l1-background-status l1-background-status--' + status.state);
    node.dataset.backgroundState = status.state;
    node.setAttribute('role', 'status');
    node.setAttribute('aria-live', 'polite');
    node.textContent = status.text;
    return node;
  }

  function buildComponent(component) {
    const section = el('section', `l1-component l1-type-${component.type}`);
    section.dataset.componentId = component.id;
    section.dataset.componentType = component.type;
    // Issue #99 default: frameless ink for every component root (no card box).
    section.classList.add('l1-frameless');
    section.__l1LayoutTransform = { x: 0, y: 0 };
    section.__l1DragDx = 0;
    section.__l1DragDy = 0;
    if (interactiveTypes.has(component.type) || component.type === 'html_fragment') section.classList.add('l1-interactive-host');
    applyComponentTheme(section, component);
    applyPosition(section, component);
    try {
      if (streamSkeletonActive(component)) {
        // First frame (<300ms): skeleton rows instead of empty placeholder text.
        component.__l1StreamSkeletonShown = true;
        section.dataset.streamState = 'skeleton';
        section.appendChild(buildStreamSkeleton(component));
      } else {
        const content = buildContent(component);
        // First body delta/ready immediately replaces the skeleton (no timers,
        // no leftover nodes) and settles in with a static-safe short fade.
        if (component.__l1StreamSkeletonShown === true) {
          content.classList.add('l1-stream-settled');
          component.__l1StreamSkeletonShown = false;
        }
        section.appendChild(content);
      }
    } catch (error) {
      section.appendChild(el('div', 'l1-error', `L1 render failed: ${error?.message ?? error}`));
    }
    const statusHint = buildBackgroundStatus(component);
    if (statusHint) section.appendChild(statusHint);
    applyStoredLayoutState(section, component);
    // Issue #99: restrained top grip, visible only on hover. It is the reliable
    // drag affordance for components whose whole surface is an interactive hit
    // target (quiz/chart/live surface).
    const handle = el('span', 'l1-drag-handle');
    handle.setAttribute('aria-hidden', 'true');
    section.appendChild(handle);
    return section;
  }

  function scheduleQuizFit(section) {
    requestAnimationFrame(() => {
      if (!section.isConnected) return;
      const content = section.querySelector('.l1-quiz');
      if (!content) return;
      content.style.zoom = '';
      const width = section.clientWidth;
      const height = section.clientHeight;
      if (!width || !height) return;
      const priorHeight = content.style.height;
      content.style.height = 'auto';
      const neededWidth = Math.max(content.scrollWidth, content.offsetWidth);
      const neededHeight = Math.max(content.scrollHeight, content.offsetHeight);
      content.style.height = priorHeight;
      const scale = Math.min(1, width / Math.max(1, neededWidth), height / Math.max(1, neededHeight));
      if (scale < 0.985) {
        content.style.zoom = String(Math.max(0.55, scale));
      }
      queueHitReport();
    });
  }

  // <l1-observer-cleanup-pure>
  // #237 edge: on remove/replace/clear_all, a dispatched component node must
  // not retain theme custom properties, data attributes or internal per-node
  // state on a held reference. Theme listeners/observers are owned by
  // __l1Dispose and are torn down first; this is the final state reset.
  const COMPONENT_THEME_CSS_KEYS = [
    '--host-bg-rgb', '--host-polarity', '--l1-accent-rgb', '--l1-font-scale', '--l1-ink-rgb',
    '--l1-apca-ink-rgb', '--l1-apca-scrim', '--l1-apca-scrim-rgb', '--l1-apca-scrim-alpha',
    '--l1-optical-blend-mode', '--l1-apca-contrast-lc',
  ];

  function resetComponentNodeState(node) {
    if (!node || typeof node !== 'object') return false;
    const style = node.style;
    if (style) {
      for (const key of COMPONENT_THEME_CSS_KEYS) {
        try {
          if (typeof style.removeProperty === 'function') style.removeProperty(key);
          else if (typeof style.setProperty === 'function') style.setProperty(key, '');
        } catch {}
      }
    }
    if (node.dataset) {
      for (const key of Object.keys(node.dataset)) {
        try { delete node.dataset[key]; } catch {}
      }
    }
    if (typeof node.removeAttribute === 'function') {
      try { node.removeAttribute('lang'); } catch {}
    }
    if (Object.prototype.hasOwnProperty.call(node, '__l1ApcaApplied')) node.__l1ApcaApplied = false;
    for (const key of Object.keys(node)) {
      if (key !== '__l1Dispose' && key.startsWith('__l1')) {
        try { delete node[key]; } catch {}
      }
    }
    try { node.__l1Dispose = null; } catch {}
    return true;
  }

  /**
   * Disconnects per-component observers before a node leaves the DOM. Without
   * this, a Live Surface ResizeObserver stays reachable from the observer list
   * after remove/clear/re-render and can fire stale resize work.
   */
  function disposeComponentObservers(scope) {
    if (!scope) return 0;
    const nodes = [];
    if (scope.nodeType === 1) nodes.push(scope);
    if (typeof scope.querySelectorAll === 'function') {
      for (const node of scope.querySelectorAll('*')) nodes.push(node);
    }
    let disposed = 0;
    for (const node of nodes) {
      if (!node || typeof node !== 'object') continue;
      const isComponent = Boolean(node.classList && typeof node.classList.contains === 'function'
        && node.classList.contains('l1-component'));
      const dispose = node.__l1Dispose;
      if (typeof dispose === 'function') {
        try { dispose(); } catch {}
        node.__l1Dispose = null;
        disposed += 1;
      }
      // Only component roots carry theme variables/data; never reset #l1-root
      // (global theme/contrast classes must survive clear_all/renderAll).
      if (isComponent) resetComponentNodeState(node);
    }
    return disposed;
  }
  // </l1-observer-cleanup-pure>

  function mountComponent(rawComponent) {
    const component = normalizeComponent(rawComponent);
    if (!component.id) return;
    if (typeof spatial !== 'undefined' && spatial.style && spatial.style.open && String(spatial.style.elementId) === String(component.id)
      && typeof spatialCancelStyle === 'function') spatialCancelStyle(true);
    if (typeof abortSpatialGestures === 'function'
      && (spatial.marquee || spatial.resize || spatial.adjust)) abortSpatialGestures();
    if (componentDrag && componentDrag.component && componentDrag.component.id === component.id) cancelComponentDrag();
    state.components.set(component.id, component);
    const selector = `[data-component-id="${CSS.escape(component.id)}"]`;
    const existing = root.querySelector(selector);
    if (existing && component.type === 'calibration-target' && existing.dataset.componentType === 'calibration-target') {
      // WebView2 calibration bullseye: reuse the same node on every upsert so
      // target-to-target moves animate via CSS instead of a remove/remount flicker.
      applyComponentTheme(existing, component);
      applyPosition(existing, component);
      applyStoredLayoutState(existing, component);
      updateCalibrationTarget(existing, component);
      queueHitReport();
      syncSpatialChrome();
      return;
    }
    const node = buildComponent(component);
    if (existing) {
      // #342 catalog components: keep the host section and catalog DOM identities
      // stable on streaming upserts; patchElement() updates text leaves in place.
      if (component.__l1CatalogSpec && existing.dataset.componentType === component.type
        && typeof patchElement === 'function') {
        patchElement(existing, node);
        afterMountCatalogContent(existing, component);
        queueHitReport();
        syncSpatialChrome();
        return;
      }
      // Streaming math keeps the component root and math wrapper identity stable;
      // only the typeset content is swapped as KaTeX input grows (protocol §3.1).
      if (component.type === 'math' && typeof existing.querySelector === 'function') {
        const oldMath = existing.querySelector('.l1-math');
        const nextMath = typeof node.querySelector === 'function' ? node.querySelector('.l1-math') : null;
        if (oldMath && nextMath && typeof oldMath.replaceWith === 'function') {
          // Reapply root-level geometry/theme so a delta that also moves or retints
          // the math block is honored while the DOM identity survives.
          if (typeof applyComponentTheme === 'function') applyComponentTheme(existing, component);
          if (typeof applyPosition === 'function') applyPosition(existing, component);
          if (typeof applyStoredLayoutState === 'function') applyStoredLayoutState(existing, component);
          if (typeof oldMath.__l1Dispose === 'function') {
            try { oldMath.__l1Dispose(); } catch {}
          }
          oldMath.replaceWith(nextMath);
          queueHitReport();
          syncSpatialChrome();
          return;
        }
      }
      // #342 A2 Idiomorph path: token deltas after the body settle reuse the
      // existing section/text nodes. typeof guards keep legacy partial-host VM
      // tests green when they extract mountComponent without loading the vendor.
      if (typeof Idiomorph !== 'undefined' && Idiomorph && typeof Idiomorph.morph === 'function'
        && typeof streamMorphAllowed === 'function' && typeof streamMorphSafe === 'function'
        && typeof morphStreamingSection === 'function'
        && streamMorphAllowed(component) && streamMorphSafe(existing, node)
        && morphStreamingSection(existing, node)) {
        if (typeof applyComponentTheme === 'function') applyComponentTheme(existing, component);
        if (typeof applyPosition === 'function') applyPosition(existing, component);
        if (typeof applyStoredLayoutState === 'function') applyStoredLayoutState(existing, component);
        if (typeof afterMountCatalogContent === 'function') afterMountCatalogContent(existing, component);
        queueHitReport();
        syncSpatialChrome();
        return;
      }
      disposeComponentObservers(existing);
      existing.replaceWith(node);
    } else {
      root.appendChild(node);
    }
    if (component.type === 'quiz_card') scheduleQuizFit(node);
    // Partial host-extraction test sandboxes may not define the catalog helper.
    if (typeof afterMountCatalogContent === 'function') afterMountCatalogContent(node, component);
    syncSpatialChrome();
    queueHitReport();
  }

  function renderIncoming(rawComponent) {
    const op = String(rawComponent?.op ?? '').toLowerCase();
    if (op === 'clear_all') {
      clearComponents();
      return;
    }
    if (op === 'remove' || op === 'cancel' || op === 'cancelled') {
      removeComponent(rawComponent.id ?? rawComponent.streamId);
      return;
    }
    // #237 edge: after remove/clear_all, an in-flight delta/ready for a stream
    // that no longer exists must not resurrect a host node. A stale skeleton-
    // phase projection would otherwise create a fresh skeleton with no live
    // stream; an orphan body delta would create an empty shell. The daemon
    // layer drops deltas for unknown streams too.
    if ((op === 'delta' || op === 'ready') && !state.components.has(paintId(rawComponent))) {
      return;
    }
    const merged = mergeStreamingComponent(rawComponent);
    // #342 A2: only the explicit streaming lifecycle may take the Idiomorph
    // in-place morph route; ordinary upserts keep the existing remount path.
    merged.__l1StreamMorph = op === 'begin' || op === 'delta' || op === 'ready';
    mountComponent(merged);
  }

  function removeComponent(id) {
    if (!id) return;
    if (typeof spatial !== 'undefined' && spatial.style && spatial.style.open && String(spatial.style.elementId) === String(id)
      && typeof spatialCancelStyle === 'function') spatialCancelStyle(true);
    if (typeof abortSpatialGestures === 'function'
      && (spatial.marquee || spatial.resize || spatial.adjust)) abortSpatialGestures();
    if (componentDrag && componentDrag.component && String(componentDrag.component.id) === String(id)) cancelComponentDrag();
    state.components.delete(String(id));
    state.quiz.delete(String(id));
    state.table.delete(String(id));
    state.chart.delete(String(id));
    const existing = root.querySelector(`[data-component-id="${CSS.escape(String(id))}"]`);
    if (existing) {
      disposeComponentObservers(existing);
      existing.remove();
    }
    if (spatial.selected.delete(String(id))) spatialSelectionChanged();
    queueHitReport();
    if (typeof flushHitReportIfHidden === 'function') flushHitReportIfHidden();
  }

  function clearComponents() {
    if (typeof spatial !== 'undefined' && spatial.style && spatial.style.open && typeof spatialCancelStyle === 'function') spatialCancelStyle(true);
    if (componentDrag) cancelComponentDrag();
    if (inkState.blocks.length) inkDeactivate(true);
    if (typeof inkStrokeClear === 'function') inkStrokeClear();
    // Release marquee/resize pointer capture and remove transient chrome before
    // root.textContent removes the nodes that own the capture.
    if (typeof abortSpatialGestures === 'function'
      && (spatial.marquee || spatial.resize || spatial.adjust)) abortSpatialGestures();
    spatialCloseFeedback();
    state.components.clear();
    state.quiz.clear();
    state.table.clear();
    state.chart.clear();
    disposeComponentObservers(root);
    root.textContent = '';
    spatial.selected = new Set();
    spatial.baseline.clear();
    spatial.pins = [];
    spatial.annotating = false;
    spatial.pinTargetId = null;
    spatial.marquee = null;
    spatial.resize = null;
    spatial.adjust = null;
    spatialLayerNode = null;
    queueHitReport();
    if (typeof flushHitReportIfHidden === 'function') flushHitReportIfHidden();
  }

  function renderAll() {
    if (typeof spatial !== 'undefined' && spatial.style && spatial.style.open && typeof spatialCancelStyle === 'function') spatialCancelStyle(true);
    if (componentDrag) cancelComponentDrag();
    if (inkState.blocks.length) inkDeactivate(true);
    if (typeof inkStrokeClear === 'function') inkStrokeClear();
    if (typeof abortSpatialGestures === 'function'
      && (spatial.marquee || spatial.resize || spatial.adjust)) abortSpatialGestures();
    const components = [...state.components.values()];
    spatialCloseFeedback();
    disposeComponentObservers(root);
    root.textContent = '';
    spatialLayerNode = null;
    for (const component of components) {
      const node = buildComponent(component);
      root.appendChild(node);
      if (component.type === 'quiz_card') scheduleQuizFit(node);
      if (typeof afterMountCatalogContent === 'function') afterMountCatalogContent(node, component);
    }
    syncSpatialChrome();
    queueHitReport();
  }

  function buildHitRegion(box, componentId, regionId, action, extra, dpr) {
    return {
      componentId,
      regionId,
      action,
      x: box.x,
      y: box.y,
      width: box.width,
      height: box.height,
      devicePixelRatio: dpr,
      physicalX: box.x * dpr,
      physicalY: box.y * dpr,
      physicalWidth: box.width * dpr,
      physicalHeight: box.height * dpr,
      consumesPointer: true,
      ...extra,
    };
  }

  function collectHitRegions() {
    const regions = [];
    const pushRect = (node, componentNode, componentId, regionId, action, extra = {}) => {
      const rect = node.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) return;
      const component = state.components.get(componentId);
      // WebView2 reports hit rects in viewport CSS pixels; convert with the real
      // window DPR (not a caller-supplied component scale) so 125% DPI hook regions
      // stay aligned with their physical-screen-pixel targets.
      const dpr = window.devicePixelRatio || 1;
      // Partial occlusion (issues #97/#113): when the daemon clipped this component
      // to visibleRects, only report the intersection of each hit rect with the
      // visible fragments so occluded pixels do not steal clicks from the window
      // above. Full components keep their single unclipped rect.
      const fragments = Array.isArray(componentNode.__l1VisibleRects) ? componentNode.__l1VisibleRects : null;
      if (fragments && fragments.length) {
        const base = componentNode.getBoundingClientRect();
        for (const frag of fragments) {
          const visLeft = base.left + Number(frag.left);
          const visTop = base.top + Number(frag.top);
          const visRight = base.left + Number(frag.right);
          const visBottom = base.top + Number(frag.bottom);
          const left = Math.max(rect.left, visLeft);
          const top = Math.max(rect.top, visTop);
          const right = Math.min(rect.right, visRight);
          const bottom = Math.min(rect.bottom, visBottom);
          if (![left, top, right, bottom].every(Number.isFinite)) continue;
          if (right - left < 1 || bottom - top < 1) continue;
          regions.push(buildHitRegion({ x: left, y: top, width: right - left, height: bottom - top }, componentId, regionId, action, extra, dpr));
        }
        return;
      }
      regions.push(buildHitRegion({ x: rect.x, y: rect.y, width: rect.width, height: rect.height }, componentId, regionId, action, extra, dpr));
    };
    for (const componentNode of root.querySelectorAll('.l1-component')) {
      // Hidden components must not report hit regions (issue #113): an
      // .is-layout-hidden component has its rect resolved empty (scrolled away /
      // occluded) and would otherwise keep stealing clicks over the host window.
      if (componentNode.classList.contains('is-layout-hidden')) continue;
      if (componentNode.closest('.is-layout-hidden')) continue;
      // Calibration bullseyes are visual-only: they must not publish a dragable
      // component_frame hit region or intercept pointer input during calibration.
      if (componentNode.classList.contains('l1-type-calibration-target')) continue;
      const componentId = componentNode.dataset.componentId ?? '';
      // Issue #99: EVERY component is a drag source, so every component must
      // report its frame. The LL hook only forwards pointer input inside a
      // reported region — without this frame non-interactive components (text,
      // math, mermaid, figure) would never receive pointerdown at all. Control
      // hit regions below keep their own more specific data-hit-action routing.
      pushRect(componentNode, componentNode, componentId, 'component_frame', 'component_frame', { role: 'frame' });
      for (const node of componentNode.querySelectorAll('[data-hit-action]')) {
        if (node.closest('.is-layout-hidden')) continue;
        pushRect(node, componentNode, componentId, node.dataset.hitId ?? node.dataset.hitAction, node.dataset.hitAction, {
          optionId: node.dataset.optionId,
          questionId: node.dataset.questionId,
          rowIndex: node.dataset.rowIndex ? Number(node.dataset.rowIndex) : undefined,
          columnIndex: node.dataset.columnIndex ? Number(node.dataset.columnIndex) : undefined,
        });
      }
    }
    // #156 universal spatial editing: the transient selection toolbar, handles
    // and feedback input live in .l1-spatial-layer (outside .l1-component), so
    // report their rects explicitly for pointer forwarding.
    const spatialLayerEl = root.querySelector('.l1-spatial-layer');
    if (spatialLayerEl) {
      const chromeDpr = window.devicePixelRatio || 1;
      for (const node of spatialLayerEl.querySelectorAll('[data-hit-action]')) {
        const rect = node.getBoundingClientRect();
        if (rect.width < 1 || rect.height < 1) continue;
        regions.push(buildHitRegion(
          { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
          '', node.dataset.hitId ?? node.dataset.hitAction, node.dataset.hitAction,
          { role: 'spatial_chrome' }, chromeDpr,
        ));
      }
    }
    // While edit mode is active the whole viewport is a forwarded surface so a
    // left-drag marquee can start on empty overlay space. Inactive = zero change.
    if (spatial.active) {
      const surfaceDpr = window.devicePixelRatio || 1;
      regions.push(buildHitRegion(
        { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight },
        '', 'spatial_surface', 'spatial_surface', { role: 'surface' }, surfaceDpr,
      ));
    }
    return regions;
  }

  // <l1-hit-gate-pure>
  /**
   * Coalesces hit-region invalidations into one frame and remembers whether a
   * report is still owed (hitDirty). An explicit request_hit_regions flush
   * clears the gate, so an already-queued animation frame skips the now-stale
   * duplicate send instead of looping over an unchanged hit geometry.
   */
  function createHitReportGate(scheduleFrame, send) {
    let hitDirty = true;
    let hitReportQueued = false;
    return {
      markDirty() {
        hitDirty = true;
        if (hitReportQueued) return;
        hitReportQueued = true;
        scheduleFrame(() => {
          hitReportQueued = false;
          if (!hitDirty) return;
          hitDirty = false;
          send();
        });
      },
      sendNow() {
        hitDirty = false;
        send();
      },
      isDirty() {
        return hitDirty;
      },
    };
  }
  // </l1-hit-gate-pure>

  function sendHitRegions() {
    const regions = collectHitRegions();
    post({
      kind: 'hit_regions',
      coordinateSpace: 'viewportCssPixels',
      devicePixelRatio: window.devicePixelRatio || 1,
      tsMs: tsMs(),
      regions,
      // Daemon-side hook fast path: physical-screen-pixel rectangles in a flat
      // x/y/width/height shape. `regions` retains the richer routing metadata.
      rects: regions.filter((region) => region.consumesPointer !== false).map((region) => ({
        x: Math.round(region.physicalX),
        y: Math.round(region.physicalY),
        width: Math.max(1, Math.round(region.physicalWidth)),
        height: Math.max(1, Math.round(region.physicalHeight)),
      })),
    });
  }

  const hitReportGate = createHitReportGate(requestAnimationFrame, sendHitRegions);

  function flushHitReportIfHidden() {
    if (typeof document === 'undefined' || !document) return false;
    if (document.hidden !== true && document.visibilityState !== 'hidden') return false;
    if (!hitReportGate.isDirty()) return false;
    // rAF is paused in a hidden document; send the current (often empty)
    // hit-region snapshot now instead of stranding the final teardown refresh.
    hitReportGate.sendNow();
    return true;
  }

  function queueHitReport() {
    hitReportGate.markDirty();
  }

  // -----------------------------------------------------------------------
  // Free component drag (issue #99): zero-focus, pointer-captured drag of the
  // whole .l1-component from any non-interactive blank/title area or from
  // the restrained hover-only top grip. Position is a translate3d offset on
  // top of the last layout_sync transform; the in-flight drag delta lives on
  // the node (__l1DragDx/Dy) so layout_sync can keep rebasing the layout
  // transform while the pointer is down without losing the drag.
  // -----------------------------------------------------------------------
  const DRAG_EXCLUDE_SELECTOR = 'button, input, textarea, select, a, [contenteditable="true"], [data-hit-action], [data-spatial-handle], [role=button], [data-no-drag], .l1-live-slider, .l1-spatial-toolbar, .l1-spatial-feedback';
  const COMPONENT_DRAG_SLOP = 2;
  let componentDrag = null;

  // The WebView2 host spans the full virtual desktop with the virtual origin
  // already subtracted (protocol.md §5), so the CSS viewport IS the multi-monitor
  // bound in page space. clampDragToViewport keeps a dropped component wholly
  // on-screen for every monitor arrangement (including monitors left/above the
  // primary). Oversized components pin to the top-left instead of overflowing.
  // <l1-drag-clamp-pure>
  function clampDragToViewport(dx, dy, originLeft, originTop, width, height, bounds) {
    const viewportW = bounds && Number(bounds.width) > 0 ? Number(bounds.width) : 0;
    const viewportH = bounds && Number(bounds.height) > 0 ? Number(bounds.height) : 0;
    if (!(viewportW > 0) || !(viewportH > 0)) return { dx, dy };
    const maxLeft = Math.max(0, viewportW - Math.max(0, Number(width) || 0));
    const maxTop = Math.max(0, viewportH - Math.max(0, Number(height) || 0));
    const left = Math.min(maxLeft, Math.max(0, originLeft + dx));
    const top = Math.min(maxTop, Math.max(0, originTop + dy));
    return { dx: left - originLeft, dy: top - originTop };
  }
  // </l1-drag-clamp-pure>

  function dragViewportBounds() {
    const width = finiteNumber(window.innerWidth) || finiteNumber(document.documentElement?.clientWidth) || 0;
    const height = finiteNumber(window.innerHeight) || finiteNumber(document.documentElement?.clientHeight) || 0;
    return width > 0 && height > 0 ? { width, height } : null;
  }

  function applyComponentTransform(node) {
    const layout = node.__l1LayoutTransform && Number.isFinite(node.__l1LayoutTransform.x) && Number.isFinite(node.__l1LayoutTransform.y)
      ? node.__l1LayoutTransform
      : { x: 0, y: 0 };
    const dragDx = finiteNumber(node.__l1DragDx) ?? 0;
    const dragDy = finiteNumber(node.__l1DragDy) ?? 0;
    node.style.transform = 'translate3d(' + (layout.x + dragDx) + 'px, ' + (layout.y + dragDy) + 'px, 0)';
  }

  // Physical page-space rect (the same space layout_sync patches use) derived
  // from the stored component geometry.
  function componentPhysicalRect(component) {
    const rect = rectFor(component);
    if (!rect) return null;
    const scale = component.rectCoordinateSpace === 'viewportCssPixels' ? layoutScale(component) : 1;
    const next = {
      x: Number(rect.x) * scale,
      y: Number(rect.y) * scale,
      width: Number(rect.width) * scale,
      height: Number(rect.height) * scale,
    };
    return Object.values(next).every(Number.isFinite) ? next : null;
  }
  // A layout_sync queued before the daemon drains component_moved can still
  // carry the pre-drop rect. Ignore only that stale geometry for a short window
  // so an optimistic drop cannot be snapped back; any different/new rect, a
  // timeout, a cancel or a new drag clears the guard (issue #99 review).
  const PENDING_DROP_TTL_MS = 1500;

  function armPendingDrop(node, component, fromRect, toRect) {
    const pending = {
      fromX: Number(fromRect.x),
      fromY: Number(fromRect.y),
      toX: Number(toRect.x),
      toY: Number(toRect.y),
      at: tsMs(),
    };
    node.__l1PendingDrop = pending;
    if (component) component.__l1PendingDrop = pending;
  }

  function clearPendingDrop(node, component) {
    if (node) node.__l1PendingDrop = undefined;
    if (component) component.__l1PendingDrop = undefined;
  }

  function shouldIgnoreStaleLayoutSync(node, component, x, y, now) {
    const pending = node.__l1PendingDrop || (component ? component.__l1PendingDrop : undefined);
    if (!pending) return false;
    const age = now - Number(pending.at || 0);
    const matchesFrom = Math.abs(x - pending.fromX) <= 1 && Math.abs(y - pending.fromY) <= 1;
    const matchesTo = Math.abs(x - pending.toX) <= 1 && Math.abs(y - pending.toY) <= 1;
    if (age > PENDING_DROP_TTL_MS || matchesTo || !matchesFrom) {
      clearPendingDrop(node, component);
      return false;
    }
    return true;
  }


  // Optimistic geometry write: the stored paint rect and the physical x/y
  // aliases advance immediately, so an interaction re-render (which rebuilds
  // the node from state.components) also stays at the dropped position.
  function commitDraggedGeometry(component, dpr, dx, dy) {
    const before = componentPhysicalRect(component);
    if (!before) return null;
    const after = { x: before.x + dx, y: before.y + dy, width: before.width, height: before.height };
    const viewportCss = component.rectCoordinateSpace === 'viewportCssPixels';
    const div = viewportCss ? dpr : 1;
    const rect = rectFor(component) ?? before;
    component.rect = {
      ...rect,
      x: after.x / div,
      y: after.y / div,
      width: after.width / div,
      height: after.height / div,
    };
    component.x = after.x;
    component.y = after.y;
    return after;
  }

  function finishComponentDrag(commit) {
    const drag = componentDrag;
    if (!drag) return;
    componentDrag = null;
    detachComponentDragWindowListeners(drag);
    if (drag.raf) cancelAnimationFrame(drag.raf);
    if (drag.captured) {
      try { drag.node.releasePointerCapture(drag.pointerId); } catch {}
    }
    drag.node.classList.remove('l1-dragging');
    if (!commit || !drag.moved) {
      drag.node.__l1DragDx = 0;
      drag.node.__l1DragDy = 0;
      applyComponentTransform(drag.node);
      refreshSpatialFrameGeometry();
      if (drag.moved) queueHitReport();
      return;
    }
    const dpr = drag.dpr || 1;
    const clamped = clampDragToViewport(
      drag.latestX - drag.startX,
      drag.latestY - drag.startY,
      drag.originLeft,
      drag.originTop,
      drag.boxWidth,
      drag.boxHeight,
      dragViewportBounds(),
    );
    const dx = Math.round(clamped.dx * dpr);
    const dy = Math.round(clamped.dy * dpr);
    const node = drag.node;
    const component = drag.component;
    const before = componentPhysicalRect(component);
    // If no layout_sync has arrived yet there is no dataset base to measure
    // the layout transform against. Anchor the base to the pre-drag CSS rect
    // before the optimistic geometry write so the next layout_sync computes
    // the same absolute transform instead of snapping back.
    if (before) {
      if (node.dataset.layoutBaseX === undefined) node.dataset.layoutBaseX = String(before.x / dpr);
      if (node.dataset.layoutBaseY === undefined) node.dataset.layoutBaseY = String(before.y / dpr);
    }
    const layout = node.__l1LayoutTransform || { x: 0, y: 0 };
    // Commit the delta into the layout transform (absolute on the next
    // layout_sync) and clear the live drag offset, so the daemon's shifted
    // rect is never double-applied.
    node.__l1LayoutTransform = { x: layout.x + dx / dpr, y: layout.y + dy / dpr };
    node.__l1DragDx = 0;
    node.__l1DragDy = 0;
    applyComponentTransform(node);
    let rect = commitDraggedGeometry(component, dpr, dx, dy);
    if (!rect) {
      const box = node.getBoundingClientRect();
      const windowDpr = window.devicePixelRatio || 1;
      rect = {
        x: Math.round(box.x * windowDpr),
        y: Math.round(box.y * windowDpr),
        width: Math.round(box.width * windowDpr),
        height: Math.round(box.height * windowDpr),
      };
    }
    // Arm the stale-sync guard with the pre-drop and dropped rects (issue #99 review).
    if (before && (dx !== 0 || dy !== 0)) armPendingDrop(node, component, before, rect);
    refreshSpatialFrameGeometry();
    queueHitReport();
    sendUiEvent(component.id, 'component_moved', {
      event: 'component_moved',
      id: component.id,
      dx,
      dy,
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      devicePixelRatio: dpr,
    });
  }

  function cancelComponentDrag() {
    const drag = componentDrag;
    if (!drag) return;
    componentDrag = null;
    detachComponentDragWindowListeners(drag);
    clearPendingDrop(drag.node, drag.component);
    if (drag.raf) cancelAnimationFrame(drag.raf);
    if (drag.captured) {
      try { drag.node.releasePointerCapture(drag.pointerId); } catch {}
    }
    drag.node.classList.remove('l1-dragging');
    drag.node.__l1DragDx = 0;
    drag.node.__l1DragDy = 0;
    applyComponentTransform(drag.node);
    refreshSpatialFrameGeometry();
    if (drag.moved) queueHitReport();
  }

  function beginComponentDrag(event) {
    if (event.button !== 0) return;
    if (componentDrag) {
      // Secondary pointers are ignored while the owning pointer drives a drag.
      if (componentDrag.pointerId !== undefined && event.pointerId !== undefined
        && componentDrag.pointerId !== event.pointerId) return;
      cancelComponentDrag();
    }
    if (event.defaultPrevented) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.closest(DRAG_EXCLUDE_SELECTOR)) return;
    const node = target.closest('.l1-component');
    if (!node || node.classList.contains('is-layout-hidden')) return;
    const component = state.components.get(node.dataset.componentId ?? '');
    if (!component) return;
    // Origin of the drag in page CSS pixels. The full box (origin + size) is
    // clamped against the viewport on every move and again at drop (issue #99).
    const box = node.getBoundingClientRect();
    // A fresh drag supersedes any pending-drop stale-sync guard.
    clearPendingDrop(node, component);
    const dpr = layoutScale(component);
    componentDrag = {
      node,
      component,
      pointerId: event.pointerId,
      dpr,
      startX: event.clientX,
      startY: event.clientY,
      latestX: event.clientX,
      latestY: event.clientY,
      originLeft: box.left,
      originTop: box.top,
      boxWidth: box.width,
      boxHeight: box.height,
      moved: false,
      raf: 0,
      captured: false,
      listenersAttached: false,
      lostCaptureAttached: false,
    };
    node.__l1DragDx = 0;
    node.__l1DragDy = 0;
    node.classList.add('l1-dragging');
    // Zero-focus: preventDefault suppresses the browser's default focus move and
    // text selection before pointer capture starts. The drag path never moves
    // focus, selects text or activates a window; focus stays where the host left it.
    event.preventDefault();
    // Pointer capture keeps the drag alive when the pointer outruns the
    // component; the window listeners below are the fallback when capture is
    // unavailable (synthetic SendMouseInput pointers can reject it).
    try {
      if (event.pointerId !== undefined && typeof node.setPointerCapture === 'function') {
        node.setPointerCapture(event.pointerId);
        componentDrag.captured = true;
      }
    } catch {}
    // Issue #237/#250 discipline: attach the temporary window listeners only
    // for this gesture. They are removed in finish/cancel (including blur,
    // Escape, lostpointercapture and component unmount).
    attachComponentDragWindowListeners(componentDrag);
  }

  function onComponentDragPointerMove(event) {
    const drag = componentDrag;
    if (!drag) return;
    if (drag.pointerId !== undefined && event.pointerId !== undefined && event.pointerId !== drag.pointerId) return;
    drag.latestX = event.clientX;
    drag.latestY = event.clientY;
    const rawDx = drag.latestX - drag.startX;
    const rawDy = drag.latestY - drag.startY;
    if (!drag.moved) {
      if (Math.hypot(rawDx, rawDy) < COMPONENT_DRAG_SLOP) return;
      drag.moved = true;
    }
    const clamped = clampDragToViewport(
      rawDx, rawDy, drag.originLeft, drag.originTop, drag.boxWidth, drag.boxHeight, dragViewportBounds(),
    );
    drag.node.__l1DragDx = clamped.dx;
    drag.node.__l1DragDy = clamped.dy;
    if (!drag.raf) {
      drag.raf = requestAnimationFrame(() => {
        drag.raf = 0;
        if (componentDrag !== drag) return;
        applyComponentTransform(drag.node);
        if (spatial.selected.size) refreshSpatialFrameGeometry();
        // The live translate3d moves both the component frame and its control
        // hit regions; coalesce a hit report in this same rAF before drop.
        queueHitReport();
      });
    }
    if (event.cancelable) event.preventDefault();
  }

  function onComponentDragPointerUp(event) {
    const drag = componentDrag;
    if (!drag) return;
    if (drag.pointerId !== undefined && event.pointerId !== undefined && event.pointerId !== drag.pointerId) return;
    finishComponentDrag(true);
  }

  function onComponentDragPointerCancel(event) {
    const drag = componentDrag;
    if (!drag) return;
    if (drag.pointerId !== undefined && event.pointerId !== undefined && event.pointerId !== drag.pointerId) return;
    finishComponentDrag(false);
  }

  function onComponentDragKeyDown(event) {
    if (!componentDrag || event.key !== 'Escape') return;
    if (event.cancelable) event.preventDefault();
    cancelComponentDrag();
  }

  function onComponentDragWindowBlur() {
    if (componentDrag) cancelComponentDrag();
  }

  function onComponentDragVisibilityChange() {
    if (!componentDrag) return;
    if (document && (document.hidden === true || document.visibilityState === 'hidden')) cancelComponentDrag();
  }

  function onComponentDragLostPointerCapture(event) {
    const drag = componentDrag;
    if (!drag) return;
    if (drag.pointerId !== undefined && event.pointerId !== undefined && event.pointerId !== drag.pointerId) return;
    cancelComponentDrag();
  }

  function attachComponentDragWindowListeners(drag) {
    if (!drag || drag.listenersAttached) return;
    drag.listenersAttached = true;
    window.addEventListener('pointermove', onComponentDragPointerMove, { passive: false });
    window.addEventListener('pointerup', onComponentDragPointerUp, true);
    window.addEventListener('pointercancel', onComponentDragPointerCancel, true);
    window.addEventListener('keydown', onComponentDragKeyDown, true);
    window.addEventListener('blur', onComponentDragWindowBlur);
    if (drag.node && typeof drag.node.addEventListener === 'function') {
      drag.node.addEventListener('lostpointercapture', onComponentDragLostPointerCapture);
      drag.lostCaptureAttached = true;
    }
    drag.visibilitychangeAttached = false;
    if (typeof document !== 'undefined' && document && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onComponentDragVisibilityChange);
      drag.visibilitychangeAttached = true;
    }
  }

  function detachComponentDragWindowListeners(drag) {
    if (!drag || !drag.listenersAttached) return;
    drag.listenersAttached = false;
    window.removeEventListener('pointermove', onComponentDragPointerMove);
    window.removeEventListener('pointerup', onComponentDragPointerUp, true);
    window.removeEventListener('pointercancel', onComponentDragPointerCancel, true);
    window.removeEventListener('keydown', onComponentDragKeyDown, true);
    window.removeEventListener('blur', onComponentDragWindowBlur);
    if (drag.lostCaptureAttached) {
      try { drag.node.removeEventListener('lostpointercapture', onComponentDragLostPointerCapture); } catch {}
      drag.lostCaptureAttached = false;
    }
    if (drag.visibilitychangeAttached) {
      try { document.removeEventListener('visibilitychange', onComponentDragVisibilityChange); } catch {}
      drag.visibilitychangeAttached = false;
    }
  }

  function installComponentDragHandlers() {
    root.addEventListener('pointerdown', (event) => {
      if (componentDrag) {
        // A second finger/pointer must not replace an active drag. A
        // new pointerdown from the own pointer still recovers a lost UP.
        if (componentDrag.pointerId !== undefined && event.pointerId !== undefined
          && componentDrag.pointerId !== event.pointerId) return;
        cancelComponentDrag();
      }
      beginComponentDrag(event);
    });
    // Native image/link drags would move a ghost cursor instead of the component;
    // the pointer-capture drag above owns the whole gesture (issue #99).
    root.addEventListener('dragstart', (event) => {
      if (event.target instanceof Element && event.target.closest('.l1-component')) event.preventDefault();
    });
    // Do not attach window pointer/key/blur listeners here: drag start attaches
    // the per-gesture set and every exit path detaches it (zero idle listeners).
  }


  // -----------------------------------------------------------------------
  // Universal spatial editing (issue #156): marquee box-select, targeted
  // delete + regenerate feedback, direct resize/move/curve handles and a
  // multi-point annotation queue compiled by a single Enter. Everything here
  // reads only component frames + state.components, so it is type-agnostic
  // (formulas, charts, UI, text, cards all get the same primitives). Edit
  // mode is explicit (spatial_edit message / __newtypeL1Host.spatial) so the
  // default pass-through overlay never captures clicks on empty space.
  // -----------------------------------------------------------------------
  const spatial = {
    active: false,
    selected: new Set(),
    annotating: false,
    pinTargetId: null,
    pins: [],
    baseline: new Map(),
    marquee: null,
    resize: null,
    adjust: null,
    feedback: null,
    seq: 0,
    // F12 / PPT-style in-place property editor state (issue #156). Nullable
    // entries are created by spatialOpenStyle when a single element is edited.
    style: {
      open: false,
      elementId: null,
      original: null,
      target: null,
      node: null,
      bar: null,
    },
  };
  const SPATIAL_MIN_WIDTH = 48;
  const SPATIAL_MIN_HEIGHT = 32;
  const spatialAdjustListeners = new Set();
  let spatialLayerNode = null;

  // <l1-spatial-pure>
  function spatialRectFromPoints(x1, y1, x2, y2) {
    const left = Math.min(Number(x1), Number(x2));
    const top = Math.min(Number(y1), Number(y2));
    return { x: left, y: top, width: Math.abs(Number(x2) - Number(x1)), height: Math.abs(Number(y2) - Number(y1)) };
  }

  function spatialRectsIntersect(a, b) {
    if (!a || !b) return false;
    return Number(a.x) < Number(b.x) + Number(b.width)
      && Number(b.x) < Number(a.x) + Number(a.width)
      && Number(a.y) < Number(b.y) + Number(b.height)
      && Number(b.y) < Number(a.y) + Number(a.height);
  }

  function spatialMarqueeSelection(items, box) {
    const hits = [];
    if (!Array.isArray(items) || !box) return hits;
    for (const item of items) {
      if (!item || item.elementId === undefined) continue;
      if (spatialRectsIntersect(item.bounds, box)) hits.push(item.elementId);
    }
    return hits;
  }

  function spatialResizeBounds(start, handle, dx, dy, limits) {
    const minW = limits && Number(limits.minWidth) > 0 ? Number(limits.minWidth) : 32;
    const minH = limits && Number(limits.minHeight) > 0 ? Number(limits.minHeight) : 24;
    const viewportW = limits && Number(limits.viewportWidth) > 0 ? Number(limits.viewportWidth) : Infinity;
    const viewportH = limits && Number(limits.viewportHeight) > 0 ? Number(limits.viewportHeight) : Infinity;
    const name = String(handle || '');
    let left = Number(start.x);
    let top = Number(start.y);
    let right = left + Number(start.width);
    let bottom = top + Number(start.height);
    if (name.indexOf('e') >= 0) right = Math.max(left + minW, Math.min(viewportW, right + Number(dx)));
    if (name.indexOf('w') >= 0) left = Math.min(right - minW, Math.max(0, left + Number(dx)));
    if (name.indexOf('s') >= 0) bottom = Math.max(top + minH, Math.min(viewportH, bottom + Number(dy)));
    if (name.indexOf('n') >= 0) top = Math.min(bottom - minH, Math.max(0, top + Number(dy)));
    return { x: left, y: top, width: right - left, height: bottom - top };
  }

  function spatialTransformDelta(originalBounds, targetBounds) {
    const o = originalBounds || {};
    const t = targetBounds || {};
    const round = (value) => Math.round(Number(value) * 1000) / 1000;
    const ow = Number(o.width) || 0;
    const oh = Number(o.height) || 0;
    return {
      dx: round((Number(t.x) || 0) - (Number(o.x) || 0)),
      dy: round((Number(t.y) || 0) - (Number(o.y) || 0)),
      dw: round((Number(t.width) || 0) - ow),
      dh: round((Number(t.height) || 0) - oh),
      scaleX: ow > 0 ? round((Number(t.width) || 0) / ow) : 1,
      scaleY: oh > 0 ? round((Number(t.height) || 0) / oh) : 1,
    };
  }

  function spatialCompileAnnotationPatch(elementId, originalBounds, targetBounds, annotations, styleDiff) {
    const copyBounds = (bounds) => ({
      x: Number(bounds && bounds.x) || 0,
      y: Number(bounds && bounds.y) || 0,
      width: Number(bounds && bounds.width) || 0,
      height: Number(bounds && bounds.height) || 0,
    });
    const original = copyBounds(originalBounds);
    const target = copyBounds(targetBounds);
    const normalizedStyleDiff = spatialStyleNormalizeDiff(styleDiff === undefined ? [] : styleDiff);
    return {
      elementId: String(elementId === undefined || elementId === null ? '' : elementId),
      originalBounds: original,
      targetBounds: target,
      transformDelta: spatialTransformDelta(original, target),
      annotations: (Array.isArray(annotations) ? annotations : []).map((entry, index) => ({ index: index, ...(entry || {}) })),
      // F12 / PPT-style field diff travels with the same Enter patch as geometry
      // and annotations so the coding agent receives one atomic source diff.
      // Omit the key entirely for legacy patches with no style edits.
      ...(Array.isArray(normalizedStyleDiff) && normalizedStyleDiff.length
        ? { styleDiff: normalizedStyleDiff }
        : {}),
    };
  }

  // Shared copies of bounds / delete / regenerate payloads. These stay in the
  // pure block so the event contracts are testable without a DOM.
  function spatialBoundsCopy(bounds) {
    return {
      x: Number(bounds && bounds.x) || 0,
      y: Number(bounds && bounds.y) || 0,
      width: Number(bounds && bounds.width) || 0,
      height: Number(bounds && bounds.height) || 0,
    };
  }

  function spatialOverlayDeletedPayload(items) {
    const normalized = [];
    for (const item of (Array.isArray(items) ? items : [])) {
      if (!item) continue;
      const rawId = item.elementId !== undefined ? item.elementId : item.id;
      const id = String(rawId === undefined || rawId === null ? '' : rawId);
      if (!id) continue;
      normalized.push({
        id: id,
        elementId: id,
        kind: String(item.kind === undefined || item.kind === null ? 'unknown' : item.kind),
        bounds: spatialBoundsCopy(item.bounds),
      });
    }
    let union = null;
    for (const item of normalized) {
      const b = item.bounds;
      if (!union) { union = { ...b }; continue; }
      const left = Math.min(union.x, b.x);
      const top = Math.min(union.y, b.y);
      const right = Math.max(union.x + union.width, b.x + b.width);
      const bottom = Math.max(union.y + union.height, b.y + b.height);
      union = { x: left, y: top, width: right - left, height: bottom - top };
    }
    return { ids: normalized.map((item) => item.id), bounds: union, items: normalized };
  }

  function spatialOverlayRegeneratePayload(id, feedback, bounds) {
    const elementId = String(id === undefined || id === null ? '' : id);
    const text = String(feedback === undefined || feedback === null ? '' : feedback).trim();
    if (!elementId || !text) return null;
    return { id: elementId, feedback: text, bounds: spatialBoundsCopy(bounds) };
  }

  function spatialFeedbackKeyAction(key) {
    const name = String(key || '').toLowerCase();
    if (name === 'enter' || name === 'return') return 'submit';
    if (name === 'escape' || name === 'esc') return 'dismiss';
    return 'none';
  }

  function spatialFeedbackPlacement(cssBounds, viewportWidth, viewportHeight) {
    const width = Number(viewportWidth) || 0;
    const height = Number(viewportHeight) || 0;
    const left = Number(cssBounds && cssBounds.x) || 0;
    const top = Number(cssBounds && cssBounds.y) || 0;
    return {
      left: Math.max(4, Math.min(Math.max(4, width - 280), left)),
      top: Math.max(4, Math.min(Math.max(4, height - 32), top)),
    };
  }
  // ---- F12 / PPT-style property diff pure helpers (issue #156) ----
  // Must mirror SPATIAL_STYLE_FIELDS / SPATIAL_STYLE_LIMITS in
  // runtime/src/spatial-patch.ts. Only this closed whitelist can be styled;
  // CSS text, selectors, URLs, expressions and arbitrary properties never
  // cross the wire boundary.
  const SPATIAL_STYLE_FIELDS = ['color', 'accent', 'fontSize', 'padding', 'spacing', 'width', 'height', 'radius'];
  const SPATIAL_STYLE_LIMITS = {
    fontSize: { min: 4, max: 512 },
    padding: { min: 0, max: 512 },
    spacing: { min: -512, max: 512 },
    width: { min: 1, max: 8192 },
    height: { min: 1, max: 8192 },
    radius: { min: 0, max: 4096 },
  };

  function spatialStyleIsField(field) {
    return typeof field === 'string' && SPATIAL_STYLE_FIELDS.indexOf(field) >= 0;
  }

  function spatialStyleColorToHex(value) {
    if (Array.isArray(value) && value.length >= 3) {
      const channels = value.slice(0, 3);
      if (!channels.every((channel) => typeof channel === 'number' && Number.isFinite(channel) && channel >= 0 && channel <= 255)) return null;
      return '#' + channels.map((channel) => Math.round(channel).toString(16).padStart(2, '0')).join('');
    }
    if (typeof value !== 'string') return null;
    const text = value.trim();
    if (/^#[0-9a-fA-F]{3}$/.test(text)) {
      return '#' + text.slice(1).split('').map((part) => part + part).join('').toLowerCase();
    }
    if (/^#[0-9a-fA-F]{6}$/.test(text)) return text.toLowerCase();
    // Computed CSS colors arrive as rgb(...) / rgba(...); CSS vars arrive as
    // the comma-separated triplet contract. Both parse strictly to #rrggbb.
    const rgb = text.match(/^rgba?\(\s*([0-9]+(?:\.[0-9]+)?)\s*,\s*([0-9]+(?:\.[0-9]+)?)\s*,\s*([0-9]+(?:\.[0-9]+)?)(?:\s*,\s*[0-9]+(?:\.[0-9]+)?)?\s*\)$/i);
    const triplet = text.match(/^([0-9]+(?:\.[0-9]+)?)\s*,\s*([0-9]+(?:\.[0-9]+)?)\s*,\s*([0-9]+(?:\.[0-9]+)?)$/);
    const match = rgb || triplet;
    if (!match) return null;
    const channels = [Number(match[1]), Number(match[2]), Number(match[3])];
    if (!channels.every((channel) => Number.isFinite(channel) && channel >= 0 && channel <= 255)) return null;
    return '#' + channels.map((channel) => Math.round(channel).toString(16).padStart(2, '0')).join('');
  }

  function spatialStyleRgbCsv(hex) {
    const value = spatialStyleColorToHex(hex);
    if (!value) return null;
    return [
      parseInt(value.slice(1, 3), 16),
      parseInt(value.slice(3, 5), 16),
      parseInt(value.slice(5, 7), 16),
    ].join(', ');
  }

  function spatialStyleNormalizeValue(field, value) {
    if (!spatialStyleIsField(field)) return null;
    if (field === 'color' || field === 'accent') return spatialStyleColorToHex(value);
    const limit = SPATIAL_STYLE_LIMITS[field];
    let number = null;
    if (typeof value === 'number') number = value;
    else if (typeof value === 'string' && /^-?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)$/.test(value.trim())) number = Number(value.trim());
    if (number === null || !Number.isFinite(number)) return null;
    if (number < limit.min || number > limit.max) return null;
    return Math.round(number * 1000) / 1000;
  }

  /** Validates + canonicalizes style diff entries; null on any invalid entry. */
  function spatialStyleNormalizeDiff(entries) {
    if (entries === undefined || entries === null) return [];
    if (!Array.isArray(entries)) return null;
    if (entries.length > SPATIAL_STYLE_FIELDS.length) return null;
    const byField = {};
    const seen = new Set();
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
      if (!spatialStyleIsField(entry.field) || seen.has(entry.field)) return null;
      seen.add(entry.field);
      const original = spatialStyleNormalizeValue(entry.field, entry.original);
      const target = spatialStyleNormalizeValue(entry.field, entry.target);
      if (original === null || target === null) return null;
      if (original === target) continue;
      byField[entry.field] = { field: entry.field, original: original, target: target };
    }
    const out = [];
    for (const field of SPATIAL_STYLE_FIELDS) {
      if (byField[field]) out.push(byField[field]);
    }
    return out;
  }

  function spatialStyleDeltaValue(field, value) {
    if (field === 'color' || field === 'accent') return String(value);
    return String(value) + 'px';
  }

  function spatialStyleDiffSummary(entries) {
    const normalized = spatialStyleNormalizeDiff(entries);
    if (normalized === null) return '';
    return normalized.map((entry) => entry.field + ' ' + spatialStyleDeltaValue(entry.field, entry.original) + ' -> ' + spatialStyleDeltaValue(entry.field, entry.target)).join('; ');
  }

  function spatialStyleBarPlacement(union, viewportWidth, viewportHeight) {
    const vw = Math.max(0, Number(viewportWidth) || 0);
    const vh = Math.max(0, Number(viewportHeight) || 0);
    const box = union || { x: 0, y: 0, width: 0, height: 0 };
    const barWidth = Math.min(600, Math.max(240, vw - 8));
    const left = Math.max(4, Math.min(Math.max(4, vw - barWidth - 4), Number(box.x) || 0));
    let top = (Number(box.y) || 0) + (Number(box.height) || 0) + 8;
    if (top + 36 > vh - 4) top = Math.max(4, (Number(box.y) || 0) - 36 - 8);
    return { left: left, top: top, width: barWidth };
  }
  // </l1-spatial-pure>

  function spatialUnionRect(a, b) {
    const left = Math.min(a.x, b.x);
    const top = Math.min(a.y, b.y);
    const right = Math.max(a.x + a.width, b.x + b.width);
    const bottom = Math.max(a.y + a.height, b.y + b.height);
    return { x: left, y: top, width: right - left, height: bottom - top };
  }

  function spatialUnionBounds(list) {
    let union = null;
    for (const rect of list) {
      if (!rect) continue;
      union = union ? spatialUnionRect(union, rect) : { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    }
    return union;
  }

  function spatialComponentNode(id) {
    return root.querySelector('.l1-component[data-component-id="' + CSS.escape(String(id)) + '"]');
  }

  function spatialElementBounds(id) {
    const key = String(id);
    const component = state.components.get(key);
    const node = spatialComponentNode(key);
    const dpr = window.devicePixelRatio || 1;
    if (component) {
      const bounds = componentPhysicalRect(component);
      if (bounds) return bounds;
    }
    if (node) {
      const rect = node.getBoundingClientRect();
      return { x: rect.x * dpr, y: rect.y * dpr, width: rect.width * dpr, height: rect.height * dpr };
    }
    return null;
  }

  function spatialLayer() {
    if (spatialLayerNode && spatialLayerNode.isConnected) return spatialLayerNode;
    let layer = root.querySelector('.l1-spatial-layer');
    if (!layer) {
      layer = el('div', 'l1-spatial-layer');
      root.appendChild(layer);
    }
    spatialLayerNode = layer;
    return layer;
  }

  function spatialUnionCss() {
    let union = null;
    for (const id of spatial.selected) {
      const node = spatialComponentNode(id);
      if (!node) continue;
      const rect = node.getBoundingClientRect();
      const box = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      union = union ? spatialUnionRect(union, box) : box;
    }
    return union;
  }

  const SPATIAL_HANDLES = [
    ['nw', 0, 0], ['n', 50, 0], ['ne', 100, 0], ['e', 100, 50],
    ['se', 100, 100], ['s', 50, 100], ['sw', 0, 100], ['w', 0, 50],
  ];

  function positionSpatialToolbar(toolbar, union) {
    const maxLeft = Math.max(4, window.innerWidth - 230);
    let left = clamp(union.x, 4, maxLeft);
    let top = union.y - 32;
    if (top < 4) top = Math.min(Math.max(4, window.innerHeight - 30), union.y + union.height + 8);
    toolbar.style.left = left + 'px';
    toolbar.style.top = top + 'px';
  }

  function positionSpatialPins() {
    const layer = spatialLayerNode;
    if (!layer) return;
    const targetNode = spatial.pinTargetId ? spatialComponentNode(spatial.pinTargetId) : null;
    if (!targetNode) return;
    const rect = targetNode.getBoundingClientRect();
    const pinEls = layer.querySelectorAll('.l1-spatial-pin');
    for (let i = 0; i < pinEls.length && i < spatial.pins.length; i++) {
      pinEls[i].style.left = (rect.x + spatial.pins[i].nx * rect.width) + 'px';
      pinEls[i].style.top = (rect.y + spatial.pins[i].ny * rect.height) + 'px';
    }
  }

  function refreshSpatialFrameGeometry() {
    if (!spatial.selected.size) return;
    const layer = spatialLayerNode;
    if (!layer || !layer.isConnected) { syncSpatialChrome(); return; }
    const frame = layer.querySelector('.l1-spatial-frame');
    const union = spatialUnionCss();
    if (!frame || !union) { syncSpatialChrome(); return; }
    frame.style.left = union.x + 'px';
    frame.style.top = union.y + 'px';
    frame.style.width = union.width + 'px';
    frame.style.height = union.height + 'px';
    const toolbar = layer.querySelector('.l1-spatial-toolbar');
    if (toolbar) positionSpatialToolbar(toolbar, union);
    positionSpatialPins();
    queueHitReport();
    if (typeof positionSpatialStyleBar === 'function' && spatial.style && spatial.style.open && spatial.style.bar) {
      positionSpatialStyleBar(spatial.style.bar, union);
    }
  }

  function syncSpatialChrome() {
    if (!spatial.selected.size) {
      if (spatialLayerNode && spatialLayerNode.isConnected) {
        const stale = spatialLayerNode.querySelector('.l1-spatial-selection');
        if (stale) {
          stale.textContent = '';
          queueHitReport();
        }
      }
      return;
    }
    const union = spatialUnionCss();
    if (!union) return;
    const layer = spatialLayer();
    let selection = layer.querySelector('.l1-spatial-selection');
    if (!selection) {
      selection = el('div', 'l1-spatial-selection');
      layer.appendChild(selection);
    }
    selection.textContent = '';
    const frame = el('div', 'l1-spatial-frame');
    frame.style.left = union.x + 'px';
    frame.style.top = union.y + 'px';
    frame.style.width = union.width + 'px';
    frame.style.height = union.height + 'px';
    selection.appendChild(frame);
    if (!spatial.annotating) {
      for (const entry of SPATIAL_HANDLES) {
        const handle = el('div', 'l1-spatial-handle is-' + entry[0]);
        handle.dataset.spatialHandle = entry[0];
        handle.dataset.hitAction = 'spatial_handle';
        handle.style.left = entry[1] + '%';
        handle.style.top = entry[2] + '%';
        handle.setAttribute('aria-hidden', 'true');
        frame.appendChild(handle);
      }
      if (spatial.selected.size === 1) {
        const curve = el('div', 'l1-spatial-handle l1-spatial-curve-handle', '~');
        curve.dataset.spatialHandle = 'curve';
        curve.dataset.hitAction = 'spatial_handle';
        curve.setAttribute('aria-hidden', 'true');
        frame.appendChild(curve);
      }
    }
    const targetNode = spatial.pinTargetId ? spatialComponentNode(spatial.pinTargetId) : null;
    if (targetNode) {
      const rect = targetNode.getBoundingClientRect();
      for (let i = 0; i < spatial.pins.length; i++) {
        const pin = el('div', 'l1-spatial-pin', String(i + 1));
        pin.style.left = (rect.x + spatial.pins[i].nx * rect.width) + 'px';
        pin.style.top = (rect.y + spatial.pins[i].ny * rect.height) + 'px';
        selection.appendChild(pin);
      }
    }
    const toolbar = el('div', 'l1-spatial-toolbar');
    positionSpatialToolbar(toolbar, union);
    toolbar.setAttribute('role', 'toolbar');
    toolbar.setAttribute('aria-label', 'Selection actions');
    const deleteButton = el('button', 'l1-spatial-delete', spatial.selected.size > 1 ? 'Delete selected (' + spatial.selected.size + ')' : 'Delete selected');
    deleteButton.type = 'button';
    deleteButton.dataset.hitAction = 'spatial_delete';
    deleteButton.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      spatialDeleteSelection();
    });
    toolbar.appendChild(deleteButton);
    const clearButton = el('button', 'l1-spatial-clear', 'Clear selection');
    clearButton.type = 'button';
    clearButton.dataset.hitAction = 'spatial_clear_selection';
    clearButton.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      spatialSetSelection([], 'replace');
    });
    toolbar.appendChild(clearButton);
    if (spatial.selected.size === 1) {
      const pinButton = el('button', 'l1-spatial-pin-toggle' + (spatial.annotating ? ' is-active' : ''), spatial.annotating ? 'Done pinning' : 'Pin');
      pinButton.type = 'button';
      pinButton.dataset.hitAction = 'spatial_pin_toggle';
      pinButton.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        spatialSetAnnotating(!spatial.annotating);
      });
      toolbar.appendChild(pinButton);
      if (spatial.annotating) {
        toolbar.appendChild(el('span', 'l1-spatial-hint', spatial.pins.length + ' pin' + (spatial.pins.length === 1 ? '' : 's') + ' - Enter to apply'));
      }
      if (typeof spatialStyleIsOpen === 'function') {
        const styleOpenNow = spatialStyleIsOpen();
        const styleButton = el('button', 'l1-spatial-style-toggle' + (styleOpenNow ? ' is-active' : ''), styleOpenNow ? 'Style on' : 'Style F12');
        styleButton.type = 'button';
        styleButton.dataset.hitAction = 'spatial_style_toggle';
        styleButton.setAttribute('aria-label', styleOpenNow ? 'Cancel F12 in-place style' : 'Open F12 in-place style');
        styleButton.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopPropagation();
          spatialToggleStyle();
        });
        toolbar.appendChild(styleButton);
      }
    }
    selection.appendChild(toolbar);
    queueHitReport();
    if (typeof spatialStyleIsOpen === 'function' && spatialStyleIsOpen() && spatial.style.elementId === [...spatial.selected][0]) {
      const styleBar = spatialBuildStyleBar(union);
      if (styleBar) {
        selection.appendChild(styleBar);
        queueHitReport();
      }
    }
  }

  function spatialSelectionChanged() {
    for (const id of [...spatial.baseline.keys()]) {
      if (!spatial.selected.has(id)) spatial.baseline.delete(id);
    }
    for (const id of spatial.selected) {
      if (spatial.baseline.has(id)) continue;
      const bounds = spatialElementBounds(id);
      if (bounds) spatial.baseline.set(id, bounds);
    }
    const target = spatial.selected.size === 1 ? [...spatial.selected][0] : null;
    if (target !== spatial.pinTargetId) {
      spatial.pinTargetId = target;
      spatial.pins = [];
      spatial.annotating = false;
    }
    if (spatial.style && spatial.style.open && spatial.style.elementId !== target
      && typeof spatialCancelStyle === 'function') spatialCancelStyle(true);
    syncSpatialChrome();
    queueHitReport();
  }

  function spatialSetSelection(ids, mode = 'replace') {
    const incoming = Array.isArray(ids) ? ids : (ids instanceof Set ? [...ids] : (ids === undefined || ids === null ? [] : [ids]));
    const valid = incoming.map(String).filter((id) => state.components.has(id));
    const next = (mode === 'add' || mode === 'toggle') ? new Set(spatial.selected) : new Set();
    for (const id of valid) {
      if (mode === 'toggle' && next.has(id)) next.delete(id);
      else next.add(id);
    }
    spatial.selected = next;
    spatialSelectionChanged();
  }

  // -----------------------------------------------------------------------
  // F12 / PPT-style in-place property micro-adjust (issue #156). The editor
  // is a generic selected-element primitive: no component kind checks, no
  // focus call and no popup. It only writes whitelisted CSS variables/data
  // attributes on the selected component node for immediate local preview.
  // -----------------------------------------------------------------------
  const SPATIAL_STYLE_CONTROLS = [
    { field: 'color', label: 'Ink', kind: 'color' },
    { field: 'accent', label: 'Accent', kind: 'color' },
    { field: 'fontSize', label: 'Font', kind: 'range', uiMax: 96, step: 1 },
    { field: 'padding', label: 'Pad', kind: 'range', uiMax: 64, step: 1 },
    { field: 'spacing', label: 'Space', kind: 'range', uiMax: 24, step: 0.5 },
    { field: 'width', label: 'Width', kind: 'range', uiMax: 1600, step: 1 },
    { field: 'height', label: 'Height', kind: 'range', uiMax: 900, step: 1 },
    { field: 'radius', label: 'Radius', kind: 'range', uiMax: 64, step: 1 },
  ];

  function spatialStyleDataKey(field) {
    return 'spatialStyle' + field.charAt(0).toUpperCase() + field.slice(1);
  }

  function spatialStyleCssVar(field) {
    if (field === 'color' || field === 'accent') return '--l1-style-' + field + '-rgb';
    return '--l1-style-' + field.replace(/[A-Z]/g, (letter) => '-' + letter.toLowerCase());
  }

  function spatialStyleCssValue(field, value) {
    if (field === 'color' || field === 'accent') return spatialStyleRgbCsv(value);
    return String(value) + 'px';
  }

  function spatialStyleReadout(field, value) {
    if (field === 'color' || field === 'accent') return String(value);
    return String(value) + 'px';
  }

  function spatialStyleGetCssVar(node, name) {
    const style = node && node.style;
    if (!style) return '';
    try {
      if (typeof style.getPropertyValue === 'function') return String(style.getPropertyValue(name) || '');
      return String(style[name] || '');
    } catch { return ''; }
  }

  function spatialStyleSetCssVar(node, name, value) {
    const style = node && node.style;
    if (!style) return;
    try {
      if (typeof style.setProperty === 'function') style.setProperty(name, value);
      else style[name] = value;
    } catch {}
  }

  function spatialStyleRemoveCssVar(node, name) {
    const style = node && node.style;
    if (!style) return;
    try {
      if (typeof style.removeProperty === 'function') style.removeProperty(name);
      else delete style[name];
    } catch {}
  }

  function spatialStyleState() {
    if (!spatial.style || typeof spatial.style !== 'object') {
      spatial.style = { open: false, elementId: null, original: null, target: null, node: null, bar: null, prior: null };
    }
    return spatial.style;
  }

  function spatialStyleIsOpen() {
    const styleState = spatial && spatial.style;
    return Boolean(styleState && styleState.open && styleState.elementId);
  }

  function spatialStyleReadValues(elementId) {
    const node = spatialComponentNode(elementId);
    let computed = null;
    try {
      if (node && window && typeof window.getComputedStyle === 'function') computed = window.getComputedStyle(node);
    } catch {}
    const readComputed = (name) => {
      try {
        const value = computed && computed[name];
        return value === undefined || value === null ? null : value;
      } catch { return null; }
    };
    const readVar = (name) => {
      try {
        return computed && typeof computed.getPropertyValue === 'function' ? String(computed.getPropertyValue(name) || '') : '';
      } catch { return ''; }
    };
    const rect = node && typeof node.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : null;
    const bounds = typeof spatialElementBounds === 'function' ? spatialElementBounds(elementId) : null;
    const theme = (state && state.theme) || {};
    const dpr = (window && Number(window.devicePixelRatio)) || 1;
    const fallbackInk = String(theme.polarity || 'dark') === 'light' ? [22, 28, 38] : [242, 247, 255];
    const color = spatialStyleColorToHex(readComputed('color'))
      || spatialStyleColorToHex(readVar('--l1-apca-ink-rgb'))
      || spatialStyleColorToHex(readVar('--l1-ink-rgb'))
      || spatialStyleColorToHex(fallbackInk)
      || '#000000';
    const accent = spatialStyleColorToHex(readVar('--l1-accent-rgb'))
      || spatialStyleColorToHex(theme.accentRgb)
      || '#70c4ff';
    const readNumber = (field, raw, fallback) => {
      const candidate = typeof raw === 'string' ? raw.replace(/px$/i, '') : raw;
      let value = candidate === null || candidate === undefined ? null : spatialStyleNormalizeValue(field, candidate);
      if (value === null) value = spatialStyleNormalizeValue(field, fallback);
      if (value === null) {
        const limit = SPATIAL_STYLE_LIMITS[field];
        value = Math.max(limit.min, Math.min(limit.max, Number(fallback) || limit.min));
      }
      return value;
    };
    const widthFallback = rect && Number(rect.width) > 0
      ? rect.width
      : (bounds ? bounds.width / dpr : 1);
    const heightFallback = rect && Number(rect.height) > 0
      ? rect.height
      : (bounds ? bounds.height / dpr : 1);
    return {
      color: spatialStyleNormalizeValue('color', color) || '#000000',
      accent: spatialStyleNormalizeValue('accent', accent) || '#70c4ff',
      fontSize: readNumber('fontSize', readComputed('fontSize'), 14 * (Number(theme.fontScale) || 1)),
      padding: readNumber('padding', readComputed('paddingTop'), 0),
      spacing: readNumber('spacing', readComputed('letterSpacing'), 0),
      width: readNumber('width', null, widthFallback),
      height: readNumber('height', null, heightFallback),
      radius: readNumber('radius', readComputed('borderTopLeftRadius'), 0),
    };
  }

  function spatialStyleCapturePrior(node) {
    const prior = {};
    const dataset = node && node.dataset ? node.dataset : null;
    for (const field of SPATIAL_STYLE_FIELDS) {
      const key = spatialStyleDataKey(field);
      const hasAttr = Boolean(dataset && Object.prototype.hasOwnProperty.call(dataset, key));
      prior[field] = {
        hasAttr: hasAttr,
        attrValue: hasAttr ? String(dataset[key]) : '',
        varValue: spatialStyleGetCssVar(node, spatialStyleCssVar(field)),
      };
    }
    return prior;
  }

  function spatialStyleRestorePriorField(styleState, field) {
    const node = styleState.node;
    if (!node) return;
    const prior = styleState.prior && styleState.prior[field];
    if (!prior) return;
    const dataset = node.dataset;
    const key = spatialStyleDataKey(field);
    if (dataset) {
      if (prior.hasAttr) dataset[key] = prior.attrValue;
      else { try { delete dataset[key]; } catch { dataset[key] = undefined; } }
    }
    if (prior.varValue) spatialStyleSetCssVar(node, spatialStyleCssVar(field), prior.varValue);
    else spatialStyleRemoveCssVar(node, spatialStyleCssVar(field));
  }

  function spatialStylePreviewField(styleState, field, targetValue) {
    const node = styleState.node;
    if (!node) return;
    const original = styleState.original ? styleState.original[field] : null;
    if (original === targetValue) {
      spatialStyleRestorePriorField(styleState, field);
      return;
    }
    const dataset = node.dataset;
    if (dataset) dataset[spatialStyleDataKey(field)] = '1';
    spatialStyleSetCssVar(node, spatialStyleCssVar(field), spatialStyleCssValue(field, targetValue));
  }

  function spatialStylePendingDiff() {
    const styleState = spatialStyleState();
    if (!styleState.open || !styleState.original || !styleState.target) return [];
    const entries = [];
    for (const field of SPATIAL_STYLE_FIELDS) {
      const original = styleState.original[field];
      const target = styleState.target[field];
      if (original !== target) entries.push({ field: field, original: original, target: target });
    }
    const normalized = spatialStyleNormalizeDiff(entries);
    return Array.isArray(normalized) ? normalized : [];
  }

  function spatialStyleSet(field, value) {
    if (!spatialStyleIsOpen()) return false;
    const normalized = spatialStyleNormalizeValue(field, value);
    if (normalized === null) return false;
    const styleState = spatialStyleState();
    styleState.target[field] = normalized;
    spatialStylePreviewField(styleState, field, normalized);
    queueHitReport();
    return true;
  }

  function spatialStyleStateSnapshot() {
    const styleState = spatialStyleState();
    const styleDiff = spatialStylePendingDiff();
    return {
      open: Boolean(styleState.open),
      elementId: styleState.open ? styleState.elementId : null,
      original: styleState.open && styleState.original ? { ...styleState.original } : null,
      target: styleState.open && styleState.target ? { ...styleState.target } : null,
      styleDiff: styleDiff.map((entry) => ({ ...entry })),
      summary: spatialStyleDiffSummary(styleDiff),
    };
  }

  function spatialOpenStyle(elementId) {
    if (!spatial.active) return false;
    let id = elementId === undefined || elementId === null ? '' : String(elementId);
    if (!id) id = spatial.selected.size === 1 ? [...spatial.selected][0] : '';
    if (!id || !state.components.has(id)) return false;
    if (spatial.selected.size !== 1 || !spatial.selected.has(id)) spatialSetSelection([id], 'replace');
    const node = spatialComponentNode(id);
    if (!node) return false;
    if (spatialStyleIsOpen()) {
      if (spatial.style.elementId === id) return true;
      spatialCancelStyle(true);
    }
    const styleState = spatialStyleState();
    const original = spatialStyleReadValues(id);
    styleState.open = true;
    styleState.elementId = id;
    styleState.original = original;
    styleState.target = { ...original };
    styleState.prior = spatialStyleCapturePrior(node);
    styleState.node = node;
    styleState.bar = null;
    syncSpatialChrome();
    queueHitReport();
    return true;
  }

  function spatialCancelStyle(skipSync) {
    const styleState = spatialStyleState();
    if (!styleState.open) return false;
    for (const field of SPATIAL_STYLE_FIELDS) spatialStyleRestorePriorField(styleState, field);
    styleState.open = false;
    styleState.elementId = null;
    styleState.original = null;
    styleState.target = null;
    styleState.prior = null;
    styleState.node = null;
    styleState.bar = null;
    if (!skipSync && typeof syncSpatialChrome === 'function') syncSpatialChrome();
    queueHitReport();
    return true;
  }

  function spatialStyleCloseCommitted() {
    const styleState = spatialStyleState();
    if (!styleState.open) return false;
    // Keep the live preview DOM values after a successful Enter. A later paint
    // or layout_sync may replace the node; the coding agent now owns the diff.
    styleState.open = false;
    styleState.elementId = null;
    styleState.original = null;
    styleState.target = null;
    styleState.prior = null;
    styleState.node = null;
    styleState.bar = null;
    return true;
  }

  function spatialToggleStyle() {
    if (spatialStyleIsOpen()) { spatialCancelStyle(); return false; }
    return spatialOpenStyle();
  }

  function positionSpatialStyleBar(bar, union) {
    if (!bar || !bar.style) return;
    const placement = spatialStyleBarPlacement(union, window.innerWidth, window.innerHeight);
    bar.style.left = placement.left + 'px';
    bar.style.top = placement.top + 'px';
    bar.style.width = placement.width + 'px';
  }

  function spatialBuildStyleBar(union) {
    const styleState = spatialStyleState();
    const id = styleState.elementId;
    const target = styleState.target || {};
    const wrap = el('div', 'l1-spatial-style');
    wrap.setAttribute('role', 'group');
    wrap.setAttribute('aria-label', 'F12 in-place style. Enter applies, Esc reverts.');
    wrap.title = 'F12 style · Enter apply · Esc revert';
    wrap.dataset.spatialStyleFor = String(id);
    positionSpatialStyleBar(wrap, union);
    for (const config of SPATIAL_STYLE_CONTROLS) {
      const field = config.field;
      const value = target[field];
      const label = el('label', 'l1-spatial-style-control');
      label.title = field;
      const caption = el('span', 'l1-spatial-style-label', config.label);
      const input = el('input', 'l1-spatial-style-input');
      if (config.kind === 'color') input.type = 'color';
      else input.type = 'range';
      if (config.kind === 'range') {
        const limit = SPATIAL_STYLE_LIMITS[field];
        input.min = String(limit.min);
        input.max = String(Math.min(limit.max, Math.max(config.uiMax, Math.ceil(Number(value) || 0))));
        input.step = String(config.step || 1);
      }
      input.value = String(value);
      input.dataset.spatialStyleField = field;
      input.dataset.hitAction = 'spatial_style_field';
      input.setAttribute('aria-label', config.label + ' (' + field + ')');
      const readout = el('span', 'l1-spatial-style-readout', spatialStyleReadout(field, value));
      input.addEventListener('input', (event) => {
        if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
        if (spatialStyleSet(field, input.value)) {
          const current = spatialStyleState().target;
          if (current && current[field] !== undefined) readout.textContent = spatialStyleReadout(field, current[field]);
        } else {
          const current = spatialStyleState().target;
          if (current && current[field] !== undefined) input.value = String(current[field]);
        }
      });
      label.appendChild(caption);
      label.appendChild(input);
      label.appendChild(readout);
      wrap.appendChild(label);
    }
    const applyButton = el('button', 'l1-spatial-style-apply', 'Apply ↵');
    applyButton.type = 'button';
    applyButton.dataset.hitAction = 'spatial_style_commit';
    applyButton.setAttribute('aria-label', 'Apply style diff (Enter)');
    applyButton.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      compileSpatialAnnotations();
    });
    const cancelButton = el('button', 'l1-spatial-style-cancel', 'Esc');
    cancelButton.type = 'button';
    cancelButton.dataset.hitAction = 'spatial_style_cancel';
    cancelButton.setAttribute('aria-label', 'Revert in-place style (Esc)');
    cancelButton.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      spatialCancelStyle();
    });
    wrap.appendChild(applyButton);
    wrap.appendChild(cancelButton);
    styleState.bar = wrap;
    return wrap;
  }

  function spatialSetAnnotating(active) {
    if (active && !spatial.pinTargetId) return;
    spatial.annotating = Boolean(active) && Boolean(spatial.pinTargetId);
    syncSpatialChrome();
  }

  function spatialAddPin(clientX, clientY) {
    const id = spatial.pinTargetId;
    if (!id) return;
    const node = spatialComponentNode(id);
    if (!node) return;
    const rect = node.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return;
    const nx = Math.round(clamp((clientX - rect.x) / rect.width, 0, 1) * 10000) / 10000;
    const ny = Math.round(clamp((clientY - rect.y) / rect.height, 0, 1) * 10000) / 10000;
    spatial.pins.push({ id: 'spatial-pin-' + (++spatial.seq), elementId: id, nx: nx, ny: ny, label: '' });
    if (!spatial.baseline.has(id)) {
      const bounds = spatialElementBounds(id);
      if (bounds) spatial.baseline.set(id, bounds);
    }
    syncSpatialChrome();
  }

  function compileSpatialAnnotations() {
    const styleOpen = typeof spatialStyleIsOpen === 'function' && spatialStyleIsOpen();
    const styleDiff = styleOpen && typeof spatialStylePendingDiff === 'function' ? spatialStylePendingDiff() : [];
    if (!spatial.pins.length && styleDiff.length === 0) return null;
    const elementId = spatial.pinTargetId
      || (styleOpen && spatial.style ? spatial.style.elementId : null)
      || (spatial.pins[0] && spatial.pins[0].elementId);
    const component = elementId ? state.components.get(elementId) : null;
    if (!component) return null;
    let targetBounds = spatialElementBounds(elementId);
    if (!targetBounds) return null;
    // Width/height style edits are also geometric: measure the previewed node
    // so the single Enter patch carries matching transformDelta + styleDiff.
    if (styleOpen && styleDiff.some((entry) => entry.field === 'width' || entry.field === 'height')) {
      const node = spatialComponentNode(elementId);
      if (node && typeof node.getBoundingClientRect === 'function') {
        const rect = node.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          const dpr = Number(window.devicePixelRatio) || 1;
          targetBounds = {
            x: Math.round(rect.x * dpr * 1000) / 1000,
            y: Math.round(rect.y * dpr * 1000) / 1000,
            width: Math.round(rect.width * dpr * 1000) / 1000,
            height: Math.round(rect.height * dpr * 1000) / 1000,
          };
        }
      }
    }
    const originalBounds = spatial.baseline.get(elementId) || targetBounds;
    const annotations = spatial.pins.map((pin, index) => {
      const nx = clamp(Number(pin.nx) || 0, 0, 1);
      const ny = clamp(Number(pin.ny) || 0, 0, 1);
      return {
        id: pin.id,
        index: index,
        label: String(pin.label === undefined ? '' : pin.label),
        nx: nx,
        ny: ny,
        x: Math.round(nx * targetBounds.width * 1000) / 1000,
        y: Math.round(ny * targetBounds.height * 1000) / 1000,
        px: Math.round((targetBounds.x + nx * targetBounds.width) * 1000) / 1000,
        py: Math.round((targetBounds.y + ny * targetBounds.height) * 1000) / 1000,
      };
    });
    const patch = spatialCompileAnnotationPatch(elementId, originalBounds, targetBounds, annotations, styleDiff);
    spatial.pins = [];
    spatial.annotating = false;
    spatial.baseline.set(elementId, targetBounds);
    if (styleOpen && typeof spatialStyleCloseCommitted === 'function') spatialStyleCloseCommitted();
    syncSpatialChrome();
    sendSpatialEvent('spatial_patch', elementId, patch);
    return patch;
  }

  function sendSpatialEvent(action, cardId, payload = {}) {
    sendUiEvent(cardId || 'spatial-edit', action, { event: action, ...payload, data: payload });
  }

  function spatialDeleteSelection() {
    if (!spatial.selected.size) return;
    const ids = [...spatial.selected];
    const items = [];
    let feedbackAnchor = null;
    for (const id of ids) {
      const component = state.components.get(id);
      const bounds = spatialElementBounds(id);
      if (!bounds) continue;
      items.push({ elementId: id, bounds: bounds, kind: component ? component.type : 'unknown' });
    }
    if (!items.length) return;
    const feedbackItem = items.length === 1 ? items[0] : null;
    if (feedbackItem) {
      const node = spatialComponentNode(feedbackItem.elementId);
      if (node) {
        const rect = node.getBoundingClientRect();
        feedbackAnchor = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      }
    }
    const overlayDeleted = spatialOverlayDeletedPayload(items);
    spatial.selected = new Set();
    spatial.baseline.clear();
    for (const item of items) removeComponent(item.elementId);
    spatial.pinTargetId = null;
    spatial.pins = [];
    spatial.annotating = false;
    spatialSelectionChanged();
    sendSpatialEvent('spatial_delete', items[0].elementId, { elementIds: ids, items: items, feedback: '' });
    if (overlayDeleted.ids.length) {
      sendSpatialEvent('overlay_deleted', items[0].elementId, overlayDeleted);
    }
    if (feedbackItem) spatialShowFeedback(feedbackItem.elementId, feedbackItem.bounds, feedbackAnchor);
    queueHitReport();
  }

  function spatialShowFeedback(elementId, bounds, cssAnchor) {
    spatialCloseFeedback();
    const layer = spatialLayer();
    const wrap = el('div', 'l1-spatial-feedback');
    wrap.dataset.spatialFeedbackFor = String(elementId);
    const dpr = window.devicePixelRatio || 1;
    const anchor = cssAnchor || {
      x: bounds.x / dpr,
      y: bounds.y / dpr,
      width: bounds.width / dpr,
      height: bounds.height / dpr,
    };
    const placement = spatialFeedbackPlacement(anchor, window.innerWidth, window.innerHeight);
    wrap.style.left = placement.left + 'px';
    wrap.style.top = placement.top + 'px';
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'l1-spatial-feedback-input';
    input.placeholder = 'not satisfied with this part';
    input.setAttribute('aria-label', 'Describe what should change');
    input.maxLength = 400;
    input.dataset.hitAction = 'spatial_feedback_input';
    const send = el('button', 'l1-spatial-feedback-send', 'Regenerate');
    send.type = 'button';
    send.dataset.hitAction = 'spatial_feedback_send';
    const dismiss = el('button', 'l1-spatial-feedback-dismiss', 'x');
    dismiss.type = 'button';
    dismiss.setAttribute('aria-label', 'Dismiss feedback');
    dismiss.dataset.hitAction = 'spatial_feedback_dismiss';
    input.addEventListener('keydown', (event) => {
      const intent = spatialFeedbackKeyAction(event.key);
      if (intent === 'submit') {
        event.preventDefault();
        event.stopPropagation();
        spatialSubmitFeedback();
      } else if (intent === 'dismiss') {
        event.preventDefault();
        event.stopPropagation();
        spatialCloseFeedback();
      }
    });
    send.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      spatialSubmitFeedback();
    });
    dismiss.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      spatialCloseFeedback();
    });
    wrap.appendChild(input);
    wrap.appendChild(send);
    wrap.appendChild(dismiss);
    layer.appendChild(wrap);
    spatial.feedback = { elementId: elementId, bounds: bounds, cssAnchor: anchor, input: input, node: wrap };
    queueHitReport();
  }

  function spatialCloseFeedback() {
    const feedback = spatial.feedback;
    if (!feedback) return;
    spatial.feedback = null;
    if (feedback.node) feedback.node.remove();
    queueHitReport();
  }

  function spatialSubmitFeedback() {
    const feedback = spatial.feedback;
    if (!feedback) return;
    const text = String(feedback.input ? feedback.input.value : '').trim();
    const elementId = feedback.elementId;
    const bounds = feedback.bounds;
    spatialCloseFeedback();
    const request = spatialOverlayRegeneratePayload(elementId, text, bounds);
    if (!request) return;
    sendSpatialEvent('targeted_regenerate', elementId, { elementId: elementId, bounds: bounds, feedback: request.feedback });
    sendSpatialEvent('overlay_regenerate_requested', elementId, request);
  }

  function spatialBeginMarquee(event) {
    const activeGesture = spatial.marquee || spatial.resize || spatial.adjust;
    if (activeGesture && activeGesture.pointerId !== undefined
      && event.pointerId !== undefined && activeGesture.pointerId !== event.pointerId) return;
    if (spatial.marquee) finishSpatialMarquee(false);
    if (spatial.resize) finishSpatialResize(false);
    if (spatial.adjust) finishSpatialAdjust(false);
    const layer = spatialLayer();
    const node = el('div', 'l1-spatial-marquee');
    node.style.left = event.clientX + 'px';
    node.style.top = event.clientY + 'px';
    layer.appendChild(node);
    spatial.marquee = {
      startX: event.clientX, startY: event.clientY, lastX: event.clientX, lastY: event.clientY,
      node: node, pointerId: event.pointerId, additive: event.shiftKey === true,
      moved: false, captured: false,
    };
    try {
      if (event.pointerId !== undefined) {
        document.documentElement.setPointerCapture(event.pointerId);
        spatial.marquee.captured = true;
      }
    } catch {}
    if (event.cancelable) event.preventDefault();
  }

  function finishSpatialMarquee(commit) {
    const marquee = spatial.marquee;
    if (!marquee) return;
    spatial.marquee = null;
    if (marquee.captured) {
      try { document.documentElement.releasePointerCapture(marquee.pointerId); } catch {}
    }
    if (marquee.node) marquee.node.remove();
    if (!commit) return;
    if (!marquee.moved) {
      if (!marquee.additive) spatialSetSelection([], 'replace');
      return;
    }
    const box = spatialRectFromPoints(marquee.startX, marquee.startY, marquee.lastX, marquee.lastY);
    const items = [];
    for (const [id, component] of state.components) {
      const node = spatialComponentNode(id);
      if (!node || node.classList.contains('is-layout-hidden')) continue;
      const rect = node.getBoundingClientRect();
      items.push({ elementId: id, bounds: { x: rect.x, y: rect.y, width: rect.width, height: rect.height } });
    }
    const hits = spatialMarqueeSelection(items, box);
    spatialSetSelection(hits, marquee.additive ? 'add' : 'replace');
  }

  function spatialWriteComponentBounds(component, bounds) {
    const viewportCss = component.rectCoordinateSpace === 'viewportCssPixels';
    const div = viewportCss ? layoutScale(component) : 1;
    component.rect = {
      ...(isPlainObject(component.rect) ? component.rect : {}),
      x: bounds.x / div, y: bounds.y / div, width: bounds.width / div, height: bounds.height / div,
    };
    component.x = bounds.x;
    component.y = bounds.y;
  }

  function spatialApplyNodeGeometry(node, component) {
    node.__l1LayoutTransform = { x: 0, y: 0 };
    node.__l1DragDx = 0;
    node.__l1DragDy = 0;
    applyPosition(node, component);
    applyComponentTransform(node);
    const rect = rectFor(component);
    if (rect) {
      const css = cssRect(rect, component.rectCoordinateSpace, component);
      node.dataset.layoutBaseX = String(css.x);
      node.dataset.layoutBaseY = String(css.y);
      node.dataset.layoutW = String(css.width);
      node.dataset.layoutH = String(css.height);
    }
  }

  function spatialArmResizeGuard(component, fromBounds, toBounds) {
    if (!component || !fromBounds || !toBounds) return;
    component.__l1SpatialGuard = {
      at: tsMs(),
      from: { x: fromBounds.x, y: fromBounds.y, width: fromBounds.width, height: fromBounds.height },
      to: { x: toBounds.x, y: toBounds.y, width: toBounds.width, height: toBounds.height },
    };
  }

  function spatialShouldIgnoreStaleSync(component, x, y, width, height, now) {
    const guard = component && component.__l1SpatialGuard;
    if (!guard) return false;
    const age = now - Number(guard.at || 0);
    const matches = (b) => Boolean(b) && Math.abs(x - b.x) <= 1 && Math.abs(y - b.y) <= 1
      && (width === null || Math.abs(width - b.width) <= 1)
      && (height === null || Math.abs(height - b.height) <= 1);
    if (age > PENDING_DROP_TTL_MS || matches(guard.to)) {
      component.__l1SpatialGuard = undefined;
      return false;
    }
    if (matches(guard.from)) return true;
    component.__l1SpatialGuard = undefined;
    return false;
  }

  function beginSpatialHandleGesture(event, handleEl) {
    if (event.button !== 0 || event.defaultPrevented) return;
    const activeGesture = spatial.marquee || spatial.resize || spatial.adjust;
    if (activeGesture && activeGesture.pointerId !== undefined
      && event.pointerId !== undefined && activeGesture.pointerId !== event.pointerId) return;
    if (spatial.marquee) finishSpatialMarquee(false);
    if (spatial.resize) finishSpatialResize(false);
    if (spatial.adjust) finishSpatialAdjust(false);
    const kind = handleEl.dataset.spatialHandle || '';
    if (kind === 'curve') { spatialBeginAdjust(event, handleEl); return; }
    if (!spatial.selected.size) return;
    if (!/^(n|s|e|w|nw|ne|sw|se)$/.test(kind)) return;
    event.preventDefault();
    event.stopPropagation();
    const items = [];
    let union = null;
    for (const id of spatial.selected) {
      const component = state.components.get(id);
      const node = spatialComponentNode(id);
      if (!component || !node) continue;
      const rect = node.getBoundingClientRect();
      const box = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      union = union ? spatialUnionRect(union, box) : box;
      items.push({ id: id, component: component, node: node, startCss: box, startBounds: spatialElementBounds(id) });
    }
    if (!union || !items.length) return;
    spatial.resize = {
      pointerId: event.pointerId, handle: kind, startX: event.clientX, startY: event.clientY,
      union: union, items: items, moved: false, captured: false, handleEl: handleEl,
    };
    try {
      if (event.pointerId !== undefined) {
        handleEl.setPointerCapture(event.pointerId);
        spatial.resize.captured = true;
      }
    } catch {}
  }

  function applySpatialResizeStep(resize, dx, dy) {
    const next = spatialResizeBounds(resize.union, resize.handle, dx, dy, {
      minWidth: SPATIAL_MIN_WIDTH, minHeight: SPATIAL_MIN_HEIGHT,
      viewportWidth: window.innerWidth, viewportHeight: window.innerHeight,
    });
    const sx = resize.union.width > 0 ? next.width / resize.union.width : 1;
    const sy = resize.union.height > 0 ? next.height / resize.union.height : 1;
    for (const item of resize.items) {
      const start = item.startCss;
      const base = item.startBounds;
      if (!base) continue;
      const kx = start.width > 0 ? base.width / start.width : 1;
      const ky = start.height > 0 ? base.height / start.height : 1;
      const cssX = next.x + (start.x - resize.union.x) * sx;
      const cssY = next.y + (start.y - resize.union.y) * sy;
      const bounds = {
        x: base.x + (cssX - start.x) * kx,
        y: base.y + (cssY - start.y) * ky,
        width: start.width > 0 ? start.width * sx * kx : base.width,
        height: start.height > 0 ? start.height * sy * ky : base.height,
      };
      spatialWriteComponentBounds(item.component, bounds);
      spatialApplyNodeGeometry(item.node, item.component);
    }
    resize.moved = true;
    resize.lastDx = dx;
    resize.lastDy = dy;
    refreshSpatialFrameGeometry();
  }

  function finishSpatialResize(commit) {
    const resize = spatial.resize;
    if (!resize) return;
    spatial.resize = null;
    if (resize.captured) {
      try { resize.handleEl.releasePointerCapture(resize.pointerId); } catch {}
    }
    if (!commit || !resize.moved) { syncSpatialChrome(); return; }
    const items = [];
    for (const item of resize.items) {
      const targetBounds = spatialElementBounds(item.id);
      if (!targetBounds || !item.startBounds) continue;
      const originalBounds = item.startBounds;
      items.push({
        elementId: item.id,
        originalBounds: originalBounds,
        targetBounds: targetBounds,
        transformDelta: spatialTransformDelta(originalBounds, targetBounds),
      });
      spatialArmResizeGuard(item.component, originalBounds, targetBounds);
    }
    if (!items.length) { syncSpatialChrome(); return; }
    const first = items[0];
    const payload = {
      elementIds: items.map((entry) => entry.elementId),
      items: items,
      handle: resize.handle,
      bounds: spatialUnionBounds(items.map((entry) => entry.targetBounds)),
    };
    if (items.length === 1) {
      payload.elementId = first.elementId;
      payload.originalBounds = first.originalBounds;
      payload.targetBounds = first.targetBounds;
      payload.transformDelta = first.transformDelta;
    }
    sendSpatialEvent('spatial_transform', first.elementId, payload);
    syncSpatialChrome();
    queueHitReport();
  }

  function spatialBeginAdjust(event, handleEl) {
    if (!spatial.selected.size) return;
    event.preventDefault();
    event.stopPropagation();
    const id = spatial.pinTargetId || [...spatial.selected][0];
    const bounds = spatialElementBounds(id);
    if (!bounds) return;
    spatial.adjust = {
      pointerId: event.pointerId, handle: 'curve', elementId: id,
      startX: event.clientX, startY: event.clientY,
      startBounds: bounds, originalBounds: spatial.baseline.get(id) || bounds,
      latestDx: 0, latestDy: 0, moved: false, captured: false, handleEl: handleEl,
    };
    try {
      if (event.pointerId !== undefined) {
        handleEl.setPointerCapture(event.pointerId);
        spatial.adjust.captured = true;
      }
    } catch {}
  }

  function spatialEmitAdjust(adjust, phase, dx, dy) {
    const payload = {
      elementId: adjust.elementId,
      handle: adjust.handle,
      phase: phase,
      dx: dx,
      dy: dy,
      bounds: spatialElementBounds(adjust.elementId) || adjust.startBounds,
      originalBounds: adjust.originalBounds,
      targetBounds: adjust.startBounds,
    };
    for (const listener of [...spatialAdjustListeners]) {
      try { listener({ ...payload }); } catch {}
    }
    try {
      window.dispatchEvent(new CustomEvent('l1-spatial-adjust', { detail: payload }));
    } catch {}
    if (phase === 'commit') sendSpatialEvent('spatial_adjust', adjust.elementId, payload);
  }

  function finishSpatialAdjust(commit) {
    const adjust = spatial.adjust;
    if (!adjust) return;
    spatial.adjust = null;
    if (adjust.captured) {
      try { adjust.handleEl.releasePointerCapture(adjust.pointerId); } catch {}
    }
    if (!commit || !adjust.moved) return;
    spatialEmitAdjust(adjust, 'commit', adjust.latestDx, adjust.latestDy);
  }

  function onSpatialPointerMove(event) {
    const marquee = spatial.marquee;
    if (marquee) {
      if (marquee.pointerId !== undefined && event.pointerId !== undefined && marquee.pointerId !== event.pointerId) return;
      marquee.lastX = event.clientX;
      marquee.lastY = event.clientY;
      const box = spatialRectFromPoints(marquee.startX, marquee.startY, marquee.lastX, marquee.lastY);
      marquee.node.style.left = box.x + 'px';
      marquee.node.style.top = box.y + 'px';
      marquee.node.style.width = box.width + 'px';
      marquee.node.style.height = box.height + 'px';
      marquee.moved = box.width >= 3 || box.height >= 3;
      if (event.cancelable) event.preventDefault();
      return;
    }
    const resize = spatial.resize;
    if (resize) {
      if (resize.pointerId !== undefined && event.pointerId !== undefined && resize.pointerId !== event.pointerId) return;
      const dx = event.clientX - resize.startX;
      const dy = event.clientY - resize.startY;
      if (!resize.moved && Math.hypot(dx, dy) < 2) return;
      applySpatialResizeStep(resize, dx, dy);
      if (event.cancelable) event.preventDefault();
      return;
    }
    const adjust = spatial.adjust;
    if (adjust) {
      if (adjust.pointerId !== undefined && event.pointerId !== undefined && adjust.pointerId !== event.pointerId) return;
      const dx = event.clientX - adjust.startX;
      const dy = event.clientY - adjust.startY;
      if (Math.hypot(dx, dy) < 1 && !adjust.moved) return;
      adjust.moved = true;
      adjust.latestDx = dx;
      adjust.latestDy = dy;
      spatialEmitAdjust(adjust, 'move', dx, dy);
      if (event.cancelable) event.preventDefault();
    }
  }

  function onSpatialPointerUp(event) {
    const marquee = spatial.marquee;
    if (marquee) {
      if (marquee.pointerId !== undefined && event.pointerId !== undefined && marquee.pointerId !== event.pointerId) return;
      marquee.lastX = event.clientX;
      marquee.lastY = event.clientY;
      finishSpatialMarquee(true);
      return;
    }
    const resize = spatial.resize;
    if (resize) {
      if (resize.pointerId !== undefined && event.pointerId !== undefined && resize.pointerId !== event.pointerId) return;
      finishSpatialResize(true);
      return;
    }
    if (spatial.adjust) {
      const adjust = spatial.adjust;
      if (adjust.pointerId !== undefined && event.pointerId !== undefined && adjust.pointerId !== event.pointerId) return;
      finishSpatialAdjust(true);
    }
  }

  function onSpatialPointerCancel(event) {
    const pointerId = event ? event.pointerId : undefined;
    const matches = (gesture) => Boolean(gesture)
      && (pointerId === undefined || gesture.pointerId === undefined || gesture.pointerId === pointerId);
    if (matches(spatial.marquee)) finishSpatialMarquee(false);
    if (matches(spatial.resize)) finishSpatialResize(false);
    if (matches(spatial.adjust)) finishSpatialAdjust(false);
  }

  function spatialHandleKey(key) {
    const name = String(key || '').toLowerCase();
    if (name === 'esc') { return spatialHandleKey('escape'); }
    if (name === 'f12') {
      if (spatial.active && spatial.selected.size === 1 && typeof spatialToggleStyle === 'function') {
        spatialToggleStyle();
        return true;
      }
      return false;
    }
    if (name === 'escape') {
      if (spatial.marquee) { finishSpatialMarquee(false); return true; }
      if (spatial.resize) { finishSpatialResize(false); return true; }
      if (spatial.adjust) { finishSpatialAdjust(false); return true; }
      if (spatial.style && spatial.style.open && typeof spatialCancelStyle === 'function') { spatialCancelStyle(); return true; }
      if (spatial.feedback) { spatialCloseFeedback(); return true; }
      if (spatial.annotating) { spatial.annotating = false; syncSpatialChrome(); return true; }
      if (spatial.pins.length) { spatial.pins = []; syncSpatialChrome(); return true; }
      if (spatial.selected.size) { spatialSetSelection([], 'replace'); return true; }
      if (spatial.active) { spatialSetActive(false); return true; }
      return false;
    }
    if (name === 'enter' || name === 'return') {
      if (spatial.pins.length || (spatial.style && spatial.style.open)) { compileSpatialAnnotations(); return true; }
      return false;
    }
    if (name === 'delete' || name === 'backspace') {
      if (spatial.selected.size) { spatialDeleteSelection(); return true; }
      return false;
    }
    return false;
  }

  function onSpatialWindowKeyDown(event) {
    if (componentDrag) return;
    if (activeChartScrubCancel) return;
    const target = event.target instanceof Element ? event.target : null;
    const key = String(event.key || '').toLowerCase();
    if ((key === 'f12' || String(event.code || '').toLowerCase() === 'f12')
      && spatial.active && spatial.selected.size === 1 && typeof spatialToggleStyle === 'function') {
      if (event.cancelable) event.preventDefault();
      spatialToggleStyle();
      return;
    }
    const inStyleBar = target && typeof target.closest === 'function' ? Boolean(target.closest('.l1-spatial-style')) : false;
    if (!inStyleBar && target && target.closest('input, textarea, [contenteditable="true"]')) return;
    if (key === 'escape') {
      if (spatialHandleKey('escape') && event.cancelable) event.preventDefault();
      return;
    }
    const styleOpen = Boolean(spatial.style && spatial.style.open);
    if ((key === 'enter' || key === 'return') && (spatial.pins.length || styleOpen)) {
      if (event.cancelable) event.preventDefault();
      compileSpatialAnnotations();
      return;
    }
    if (!inStyleBar && (key === 'delete' || key === 'backspace') && spatial.selected.size) {
      if (event.cancelable) event.preventDefault();
      spatialDeleteSelection();
    }
  }

  function abortSpatialGestures() {
    if (spatial.marquee) finishSpatialMarquee(false);
    if (spatial.resize) finishSpatialResize(false);
    if (spatial.adjust) finishSpatialAdjust(false);
  }

  function abortActiveHostGestures() {
    if (componentDrag) cancelComponentDrag();
    abortSpatialGestures();
  }

  // #99/#156 edge: a global blur/hidden switch/resize is not a pointerup.
  // Cancel both the free drag and every spatial gesture, releasing pointer
  // capture and removing the transient marquee node instead of leaving a
  // ghost selection rectangle or capture handle behind.
  function onSpatialWindowBlur() {
    abortActiveHostGestures();
  }

  function onSpatialVisibilityChange() {
    if (!document) return;
    if (document.hidden !== true && document.visibilityState !== 'hidden') return;
    abortActiveHostGestures();
    // rAF is commonly paused in a hidden document; flush the dirty (typically
    // empty) hit-region state now so the daemon never keeps stale regions.
    flushHitReportIfHidden();
  }

  function onSpatialWindowResize() {
    abortActiveHostGestures();
    queueHitReport();
  }

  function installSpatialHandlers() {
    window.addEventListener('pointerdown', (event) => {
      // A secondary pointer (a second finger / an unrelated mouse button)
      // must not replace or alter an active gesture.
      const activeGesture = spatial.marquee || spatial.resize || spatial.adjust;
      if (activeGesture && activeGesture.pointerId !== undefined
        && event.pointerId !== undefined && activeGesture.pointerId !== event.pointerId) {
        return;
      }
      const target = event.target instanceof Element ? event.target : null;
      // Clicking anywhere outside the inline prompt dismisses it without adding
      // a document-level listener or stealing focus from the host.
      if (spatial.feedback && (!target || !spatial.feedback.node.contains(target))) {
        spatialCloseFeedback();
      }
      const handleEl = target ? target.closest('.l1-spatial-handle') : null;
      if (handleEl) {
        beginSpatialHandleGesture(event, handleEl);
        return;
      }
      if (spatial.annotating && event.button === 0 && spatial.pinTargetId) {
        const targetNode = spatialComponentNode(spatial.pinTargetId);
        if (targetNode && target && targetNode.contains(target)) {
          event.preventDefault();
          event.stopPropagation();
          spatialAddPin(event.clientX, event.clientY);
          return;
        }
      }
      if (!spatial.active || event.button !== 0) return;
      const componentEl = target ? target.closest('.l1-component') : null;
      const insideChrome = target ? Boolean(target.closest('.l1-spatial-layer')) : false;
      if (componentEl) {
        // #156: a click anywhere on the object (including its data-hit-action
        // children) selects it in edit mode; shift toggles it in the group.
        const componentId = componentEl.dataset.componentId || '';
        if (componentId) spatialSetSelection([componentId], event.shiftKey ? 'toggle' : 'replace');
      } else if (!insideChrome) {
        spatialBeginMarquee(event);
      }
    }, true);
    window.addEventListener('pointermove', onSpatialPointerMove, { passive: false });
    window.addEventListener('pointerup', onSpatialPointerUp);
    window.addEventListener('pointercancel', onSpatialPointerCancel);
    window.addEventListener('keydown', onSpatialWindowKeyDown, true);
    if (typeof onSpatialWindowBlur === 'function') window.addEventListener('blur', onSpatialWindowBlur);
    if (typeof onSpatialWindowResize === 'function') window.addEventListener('resize', onSpatialWindowResize);
    if (typeof onSpatialVisibilityChange === 'function' && document && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onSpatialVisibilityChange);
    }
  }

  function spatialSetActive(active, options = {}) {
    const next = Boolean(active);
    if (!next) {
      if (spatial.style && spatial.style.open && typeof spatialCancelStyle === 'function') spatialCancelStyle(true);
      if (spatial.marquee) finishSpatialMarquee(false);
      if (spatial.resize) finishSpatialResize(false);
      if (spatial.adjust) finishSpatialAdjust(false);
      spatialCloseFeedback();
      spatial.selected = new Set();
      spatial.baseline.clear();
      spatial.pins = [];
      spatial.annotating = false;
      spatial.pinTargetId = null;
    }
    spatial.active = next;
    if (next) root.dataset.spatialEdit = '1';
    else delete root.dataset.spatialEdit;
    if (next && options.mode === 'annotate' && spatial.selected.size === 1) spatial.annotating = true;
    syncSpatialChrome();
    queueHitReport();
  }

  function onSpatialAdjustListener(listener) {
    if (typeof listener !== 'function') return () => {};
    spatialAdjustListeners.add(listener);
    return () => { spatialAdjustListeners.delete(listener); };
  }

  // -----------------------------------------------------------------------
  // Spatial ink typing (issue #96): frameless anywhere-typing. Blocks are bare
  // transparent text with ONLY a single 1px bottom hairline underline (hard UX
  // rule #374) — no card, background, box border, shadow or caret column. Key
  // input arrives as ink_key JSON (daemon LL hook);
  // v1 supports ASCII printable + editing keys. The submit chord follows
  // ink_activate.submitKey: Enter (default) or Ctrl+Enter (plain Enter then
  // inserts a newline). Submit sends every uncommitted block as one
  // spatialInkPrompt; Esc removes the newest block.
  // -----------------------------------------------------------------------
  const INK_MAX_TEXT_CHARS = 500;
  const inkState = {
    blocks: [], // {id, x, y, text, node, tsMs, hostHwnd}
    shift: false,
    ctrl: false,
    composing: false,
    listenersAttached: false,
    submitKey: 'enter', // issue #96: 'enter' (default) | 'ctrl_enter'
    hostHwnd: null,
    seq: 0,
  };

  // #323 Spatial Ink freehand: a host-owned SVG path layer on top of the same
  // frameless ink surface. Each live mark is generated by the vendored
  // perfect-freehand module (pressure/velocity-aware outline) and updates its
  // path d in place as samples arrive. The layer is pointer-transparent and
  // its paths are numeric-only; no innerHTML or event handlers are added.
  const inkStrokeState = { renderer: null };

  function inkStrokeRenderer() {
    if (inkStrokeState.renderer) return inkStrokeState.renderer;
    if (!spatialInkFreehandModule || typeof spatialInkFreehandModule.createSpatialInkStrokeLayer !== 'function') return null;
    try {
      inkStrokeState.renderer = spatialInkFreehandModule.createSpatialInkStrokeLayer({ document, root });
    } catch {
      inkStrokeState.renderer = null;
    }
    return inkStrokeState.renderer;
  }

  function inkStrokeOutline(points, options) {
    if (!spatialInkFreehandModule || typeof spatialInkFreehandModule.getSpatialInkStrokeOutline !== 'function') return [];
    return spatialInkFreehandModule.getSpatialInkStrokeOutline(points, options);
  }

  function inkStrokePath(points, options) {
    if (!spatialInkFreehandModule || typeof spatialInkFreehandModule.getSpatialInkStrokePath !== 'function') return '';
    return spatialInkFreehandModule.getSpatialInkStrokePath(points, options);
  }

  function inkStrokeStateSnapshot() {
    const renderer = inkStrokeState.renderer;
    const snapshot = renderer && typeof renderer.state === 'function' ? renderer.state() : { activeId: null, strokes: [] };
    return { ...snapshot, available: Boolean(spatialInkFreehandModule) };
  }

  function inkStrokeClear() {
    const renderer = inkStrokeState.renderer;
    if (renderer && typeof renderer.clear === 'function') {
      try { renderer.clear(); } catch {}
    }
    inkStrokeState.renderer = null;
    queueHitReport();
  }

  function inkStrokeBegin(input = {}) {
    const renderer = inkStrokeRenderer();
    if (!renderer) return '';
    const source = isPlainObject(input) ? input : {};
    const options = isPlainObject(source.options) ? source.options : source;
    const requestedId = source.id !== undefined ? source.id : source.strokeId;
    const id = renderer.begin(options, requestedId === undefined ? '' : String(requestedId));
    if (!id) return '';
    const points = source.points !== undefined ? source.points : source.samples;
    if (points !== undefined) renderer.append(id, points);
    if (source.complete === true || source.last === true) renderer.finish(id);
    queueHitReport();
    return id;
  }

  function inkStrokeAppend(idOrPoints, maybePoints) {
    const renderer = inkStrokeRenderer();
    if (!renderer) return false;
    let id = '';
    let points;
    if (typeof idOrPoints === 'string' && idOrPoints.length > 0) {
      id = idOrPoints;
      points = maybePoints;
    } else if (maybePoints !== undefined) {
      id = renderer.state().activeId || '';
      points = maybePoints;
    } else {
      id = renderer.state().activeId || '';
      points = idOrPoints;
    }
    if (!id) return false;
    if (!renderer.append(id, points)) return false;
    queueHitReport();
    return true;
  }

  function inkStrokeFinish(idOrOptions, maybeOptions) {
    const renderer = inkStrokeRenderer();
    if (!renderer) return false;
    let id = '';
    let overrides;
    if (typeof idOrOptions === 'string' && idOrOptions.length > 0) {
      id = idOrOptions;
      overrides = maybeOptions;
    } else if (maybeOptions !== undefined) {
      id = renderer.state().activeId || '';
      overrides = maybeOptions;
    } else {
      id = renderer.state().activeId || '';
      overrides = idOrOptions;
    }
    if (!id) return false;
    const source = isPlainObject(overrides) ? (isPlainObject(overrides.options) ? overrides.options : overrides) : {};
    const ok = renderer.finish(id, source);
    if (ok) queueHitReport();
    return ok;
  }

  function inkStrokeCancel(id) {
    const renderer = inkStrokeRenderer();
    if (!renderer) return false;
    const target = typeof id === 'string' && id.length > 0 ? id : (renderer.state().activeId || '');
    if (!target) return false;
    const ok = renderer.cancel(target);
    if (ok) queueHitReport();
    return ok;
  }

  function inkStrokeCommit(points, options, requestedId) {
    const renderer = inkStrokeRenderer();
    if (!renderer) return '';
    if (!spatialInkFreehandModule || typeof spatialInkFreehandModule.normalizeSpatialInkPoints !== 'function') return '';
    const normalized = spatialInkFreehandModule.normalizeSpatialInkPoints(points);
    if (normalized.length === 0) return '';
    const source = isPlainObject(options) ? options : {};
    const id = renderer.begin(source, typeof requestedId === 'string' ? requestedId : '');
    if (!id) return '';
    renderer.append(id, normalized);
    renderer.finish(id, source);
    queueHitReport();
    return id;
  }

  // Page-side endpoint for pointer samples captured by the daemon (or host API
  // tests): begin/append/finish/cancel/clear plus one-shot ink_stroke. Ops are
  // deliberately additive; without an ink_stroke message the rest of Spatial
  // Ink (ink_activate/ink_key/ink_text) is byte-for-byte unchanged.
  function inkStrokeMessage(message) {
    if (!isPlainObject(message)) return;
    const op = String(message.op ?? message.action ?? 'stroke').trim().toLowerCase();
    const id = message.id !== undefined ? message.id : message.strokeId;
    if (op === 'clear' || op === 'clear_all') { inkStrokeClear(); return; }
    if (op === 'begin' || op === 'start') { inkStrokeBegin(message); return; }
    if (op === 'append' || op === 'move' || op === 'delta' || op === 'point') {
      const points = message.points !== undefined ? message.points : (message.samples !== undefined ? message.samples : message);
      inkStrokeAppend(id, points);
      return;
    }
    if (op === 'finish' || op === 'end' || op === 'ready') {
      if (message.points !== undefined || message.samples !== undefined) {
        inkStrokeAppend(id, message.points !== undefined ? message.points : message.samples);
      }
      inkStrokeFinish(id, message.options !== undefined ? message.options : message);
      return;
    }
    if (op === 'cancel' || op === 'remove') { inkStrokeCancel(id); return; }
    if (op === 'stroke' || op === 'upsert' || op === '') {
      inkStrokeCommit(message.points !== undefined ? message.points : message.samples,
        message.options !== undefined ? message.options : message, id);
    }
  }

  // #96/#237: while at least one ink block is live, a temporary window
  // listener set covers Escape, window blur and an abnormal IME composition
  // end. Every exit path (last undo, blur, IME interrupt, ink_deactivate,
  // submit, clear_all, renderAll/unmount) removes all of them. No handler
  // focuses, selects or captures pointer/keyboard events on a target node.
  function inkOnWindowKeyDown(event) {
    if (!inkState.blocks.length || event.key !== 'Escape') return;
    if (event.cancelable) event.preventDefault();
    if (typeof event.stopPropagation === 'function') event.stopPropagation();
    inkUndoLast();
  }

  function inkOnWindowBlur() {
    if (inkState.blocks.length) inkDeactivate(true);
  }

  function inkOnCompositionStart() {
    if (inkState.blocks.length) inkState.composing = true;
  }

  function inkOnCompositionEnd() {
    inkState.composing = false;
    // An active spatial ink has no DOM editor: a composition ending here is an
    // interrupted IME session. Fail closed instead of leaving a stale caret.
    if (inkState.blocks.length) inkDeactivate(true);
  }

  function inkOnCompositionCancel() {
    inkState.composing = false;
    if (inkState.blocks.length) inkDeactivate(true);
  }

  function inkAttachWindowListeners() {
    if (inkState.listenersAttached) return;
    inkState.listenersAttached = true;
    window.addEventListener('keydown', inkOnWindowKeyDown, true);
    window.addEventListener('blur', inkOnWindowBlur);
    window.addEventListener('compositionstart', inkOnCompositionStart, true);
    window.addEventListener('compositionend', inkOnCompositionEnd, true);
    window.addEventListener('compositioncancel', inkOnCompositionCancel, true);
    root.dataset.inkActive = '1';
  }

  function inkDetachWindowListeners() {
    if (!inkState.listenersAttached) return;
    inkState.listenersAttached = false;
    window.removeEventListener('keydown', inkOnWindowKeyDown, true);
    window.removeEventListener('blur', inkOnWindowBlur);
    window.removeEventListener('compositionstart', inkOnCompositionStart, true);
    window.removeEventListener('compositionend', inkOnCompositionEnd, true);
    window.removeEventListener('compositioncancel', inkOnCompositionCancel, true);
    delete root.dataset.inkActive;
  }

  function inkResetTransientState() {
    inkState.shift = false;
    inkState.ctrl = false;
    inkState.composing = false;
    inkState.hostHwnd = null;
  }

  const VK_CHAR_MAP = {
    186: [';', ':'], 187: ['=', '+'], 188: [',', '<'], 189: ['-', '_'], 190: ['.', '>'],
    191: ['/', '?'], 192: ['`', '~'], 219: ['[', '{'], 220: ['\\', '|'], 221: [']', '}'], 222: ["'", '"'],
  };

  function vkToChar(vk, shift) {
    if (vk >= 65 && vk <= 90) {
      const base = String.fromCharCode(vk + 32);
      return shift ? base.toUpperCase() : base;
    }
    if (vk >= 48 && vk <= 57) {
      const shifted = [')', '!', '@', '#', '$', '%', '^', '&', '*', '('];
      return shift ? shifted[vk - 48] : String.fromCharCode(vk);
    }
    if (vk >= 96 && vk <= 105) return String.fromCharCode(vk - 96 + 48); // numpad
    if (vk === 32) return ' ';
    const pair = VK_CHAR_MAP[vk];
    if (pair) return shift ? pair[1] : pair[0];
    return null;
  }

  // Issue #96 submit-key policy: ink_activate carries the configured chord.
  // Accept the wire names plus obvious aliases; anything unknown keeps the
  // historical Enter-to-submit default.
  function inkNormalizeSubmitKey(value) {
    const compact = String(value ?? '').trim().toLowerCase().replace(/[\s+_-]+/g, '');
    return compact === 'ctrlenter' || compact === 'ctrlreturn' ? 'ctrl_enter' : 'enter';
  }

  function inkHostHwnd(value) {
    if (typeof value !== 'number' && typeof value !== 'string') return null;
    if (typeof value === 'string' && value.trim() === '') return null;
    const hwnd = finiteNumber(value);
    return hwnd === null || hwnd === 0 ? null : hwnd;
  }

  function inkRenderBlock(block) {
    // Zero-chrome ink: transparent text with a dual-tone shadow pair so it stays
    // readable over light paper AND dark wallpaper without any backing box. The
    // sole decoration is the CSS bottom hairline on the active block.
    const textNode = block.node.firstChild;
    if (textNode) textNode.textContent = block.text;
  }

  function inkActivate(message) {
    const dpr = layoutScale();
    const x = finiteNumber(message.x);
    const y = finiteNumber(message.y);
    if (x === null || y === null) return;
    inkState.submitKey = inkNormalizeSubmitKey(message.submitKey ?? message.submit_key);
    const hostHwnd = inkHostHwnd(message.hostHwnd ?? message.host_hwnd);
    inkState.hostHwnd = hostHwnd;
    const node = el('div', 'l1-ink-block');
    node.appendChild(document.createTextNode(''));
    // Composition output is dpi-scaled: css position = physical / dpr.
    node.style.left = `${x / dpr}px`;
    node.style.top = `${y / dpr}px`;
    root.appendChild(node);
    for (const block of inkState.blocks) {
      block.node.classList.add('is-pending');
    }
    const block = {
      id: `ink-${++inkState.seq}`,
      x,
      y,
      text: '',
      node,
      tsMs: tsMs(),
      hostHwnd,
    };
    const wasActive = inkState.blocks.length > 0;
    inkState.blocks.push(block);
    inkAttachWindowListeners();
    if (!wasActive) {
      post({ kind: 'ink_state', active: true });
    }
    // Issue #96: announce block creation on the generic interaction channel so
    // the runtime can prewarm this anchor's 512x512 ROI before submit. Payload
    // fields are top-level (never nested under data), like component_moved.
    sendUiEvent('spatial-ink', 'spatialInk.activated', {
      event: 'spatialInk.activated',
      id: block.id,
      x: block.x,
      y: block.y,
      tsMs: block.tsMs,
    });
  }

  function inkDeactivate(notify) {
    if (typeof inkStrokeClear === 'function') inkStrokeClear();
    for (const block of inkState.blocks) {
      block.node.remove();
    }
    inkState.blocks = [];
    inkDetachWindowListeners();
    inkResetTransientState();
    if (notify) {
      post({ kind: 'ink_state', active: false });
    }
  }

  function inkSubmit(trigger = 'enter') {
    const anchors = inkState.blocks
      .filter((block) => block.text.trim().length > 0)
      .map((block) => {
        const anchor = { id: block.id, text: block.text, x: block.x, y: block.y, tsMs: block.tsMs };
        // Issue #96: context the page already knows (runtime adds roiContext
        // once its async ROI prefetch for the anchor has warmed). Omit an
        // unknown HWND rather than inventing one.
        const hostHwnd = block.hostHwnd !== undefined ? block.hostHwnd : inkState.hostHwnd;
        if (hostHwnd !== null && hostHwnd !== undefined) anchor.hostHwnd = hostHwnd;
        anchor.hostBgRgb = [...state.theme.hostBgRgb];
        return anchor;
      });
    if (anchors.length > 0) {
      post({
        kind: 'spatialInkPrompt',
        anchors,
        submittedAtMs: tsMs(),
        // Protocol: submitTrigger is the chord that actually submitted, not
        // the configured policy (Ctrl+Enter submits in enter mode too).
        submitTrigger: trigger === 'ctrl_enter' ? 'ctrl_enter' : 'enter',
      });
    }
    inkDeactivate(false);
    post({ kind: 'ink_state', active: false });
  }

  function inkUndoLast() {
    const block = inkState.blocks.pop();
    if (!block) {
      inkDeactivate(false);
      post({ kind: 'ink_state', active: false });
      return;
    }
    block.node.remove();
    if (inkState.blocks.length === 0) {
      inkDetachWindowListeners();
      inkResetTransientState();
      post({ kind: 'ink_state', active: false });
    } else {
      // The block uncovered by the undo becomes the active caret again.
      inkState.blocks[inkState.blocks.length - 1].node.classList.remove('is-pending');
    }
  }

  function inkKey(message) {
    const vk = Number(message.vk);
    const down = message.down === true;
    if (!Number.isFinite(vk)) return;
    // Issue #96: native mirrors the real Ctrl state on every ink_key (like the
    // Shift sync) so Ctrl held across activation is seen on the first key.
    if (typeof message.ctrl === 'boolean') inkState.ctrl = message.ctrl;
    if (vk === 16) {
      inkState.shift = down;
      return;
    }
    // Issue #96: Ctrl is the submit modifier in ctrl_enter mode. Track both
    // edges BEFORE the key-down guard so a release can never leave the page
    // stuck in ctrl mode; covers generic + left/right VK codes.
    if (vk === 17 || vk === 162 || vk === 163) {
      inkState.ctrl = down;
      return;
    }
    if (!down) return;
    if (vk === 13) {
      const ctrlSubmit = inkState.ctrl === true;
      if (inkState.submitKey === 'ctrl_enter' && !ctrlSubmit) {
        // Ctrl+Enter submits; plain Enter is an intra-block newline (pre-wrap).
        const block = inkState.blocks[inkState.blocks.length - 1];
        if (!block) return;
        if (block.text.length < INK_MAX_TEXT_CHARS) {
          block.text += '\n';
          inkRenderBlock(block);
        }
        return;
      }
      inkSubmit(ctrlSubmit ? 'ctrl_enter' : 'enter');
      return;
    }
    if (vk === 27) { inkUndoLast(); return; }
    const block = inkState.blocks[inkState.blocks.length - 1];
    if (!block) return;
    if (vk === 8) {
      block.text = block.text.slice(0, -1);
      inkRenderBlock(block);
      return;
    }
    const ch = vkToChar(vk, inkState.shift);
    if (ch !== null && block.text.length < INK_MAX_TEXT_CHARS) {
      block.text += ch;
      inkRenderBlock(block);
    }
  }

  // ADR-2a: TSF commits arrive from the native host as unified ink_text JSON.
  // Append to the newest open ink block; the normal submit chord still uses
  // spatialInkPrompt via inkSubmit (no separate native pinyin state machine).
  function inkText(message) {
    const text = typeof message.text === 'string' ? message.text : '';
    if (!text) return;
    const block = inkState.blocks[inkState.blocks.length - 1];
    if (!block || block.text.length >= INK_MAX_TEXT_CHARS) return;
    block.text += text.slice(0, INK_MAX_TEXT_CHARS - block.text.length);
    inkRenderBlock(block);
  }

  function handleLayoutSync(patches) {
    // protocol.md §3.3: daemon pushes resolved-rect diffs in page-space physical
    // pixels. Reposition via translate3d against the component's mount-time CSS
    // position (cheap, no internal relayout). Ids absent from the patch set mean
    // the rect resolved empty — hide, never remove.
    if (!Array.isArray(patches)) return;
    const seen = new Set();
    for (const patch of patches) {
      if (!patch || patch.id === undefined || patch.id === null) continue;
      const id = String(patch.id);
      seen.add(id);
      const node = root.querySelector(`[data-component-id="${CSS.escape(id)}"]`);
      if (!node) continue;
      const component = state.components.get(id);
      const x = finiteNumber(patch.x);
      const y = finiteNumber(patch.y);
      if (x === null || y === null) continue;
      // #156: a layout_sync computed before the daemon drains our optimistic
      // resize must not snap the frame back. Ignore the pre-resize rect for a
      // short window (same TTL as the drag guard), then apply everything else.
      const guardW = finiteNumber(patch.width);
      const guardH = finiteNumber(patch.height);
      if (component && spatialShouldIgnoreStaleSync(component, x, y, guardW, guardH, tsMs())) continue;
      // Mixed-DPI multi-monitor (issue #113): the patch may name the DPR of the
      // display under this component; fall back to the component/window scale.
      const patchDpr = finiteNumber(patch.dpr ?? patch.devicePixelRatio);
      const dpr = patchDpr !== null && patchDpr > 0.25 && patchDpr < 8 ? patchDpr : layoutScale(component);
      // Issue #99 review: a stale layout_sync computed before the daemon drains
      // component_moved must not undo the optimistic drop. Ignore only a patch
      // still equal to the pre-drop rect; new/other rects, timeout and cancel
      // clear the guard inside shouldIgnoreStaleLayoutSync.
      if (shouldIgnoreStaleLayoutSync(node, component, x, y, tsMs())) continue;
      if (node.dataset.layoutBaseX === undefined) {
        const rect = rectFor(component ?? {});
        if (!rect) continue;
        const css = cssRect(rect, component?.rectCoordinateSpace, component);
        node.dataset.layoutBaseX = String(css.x);
        node.dataset.layoutBaseY = String(css.y);
      }
      node.__l1LayoutTransform = {
        x: x / dpr - Number(node.dataset.layoutBaseX),
        y: y / dpr - Number(node.dataset.layoutBaseY),
      };
      // Keep any in-flight drag offset (__l1DragDx/Dy is owned by the drag),
      // and route every transform write through the single helper (issue #99).
      applyComponentTransform(node);
      const w = finiteNumber(patch.width);
      const h = finiteNumber(patch.height);
      if (w !== null && h !== null) {
        const cw = Math.max(1, w / dpr);
        const ch = Math.max(1, h / dpr);
        // No offsetWidth/offsetHeight reads on this hot path (issue #92): layout
        // reads force synchronous reflow inside every layout_sync frame. The
        // applied size is tracked in dataset instead — patch width/height is
        // authoritative so nothing else can diverge the node's box.
        if (node.dataset.layoutW !== String(cw)) {
          node.style.width = `${cw}px`;
          node.dataset.layoutW = String(cw);
        }
        if (node.dataset.layoutH !== String(ch)) {
          node.style.height = `${ch}px`;
          node.dataset.layoutH = String(ch);
        }
      }
      // Sync the stored rect (issue #113): quiz clicks / table sorts re-render the
      // component from state.components, so a stale initial rect made it snap back
      // to its old coordinates on the first interaction.
      if (component) {
        const oldRect = rectFor(component);
        const patchW = w !== null ? w : finiteNumber(oldRect?.width);
        const patchH = h !== null ? h : finiteNumber(oldRect?.height);
        component.x = x;
        component.y = y;
        component.devicePixelRatio = dpr;
        if (patchW !== null && patchH !== null) {
          // Store in the component's declared coordinate space so applyPosition's
          // cssRect() reproduces x/dpr, y/dpr on the next mount.
          const viewportCss = component.rectCoordinateSpace === 'viewportCssPixels';
          const div = viewportCss ? dpr : 1;
          component.rect = { x: x / div, y: y / div, width: patchW / div, height: patchH / div };
        }
        component.__layoutHidden = false;
        component.__layoutDpr = dpr;
      }
      node.classList.remove('is-layout-hidden');
      // Arbitrary occlusion mask (issue #89 P2 / #92 / #113): visibleRects are
      // page-space physical-pixel fragments of the component not covered by other
      // windows. Convert them into component-local CSS boxes and clip with one
      // path() subpath per fragment — the exact union, zero DOM churn.
      if (Array.isArray(patch.visibleRects)) {
        const localRects = [];
        if (patch.visibleRects.length > 0) {
          const fallbackBox = component ? cssRect(rectFor(component) ?? {}, component.rectCoordinateSpace, component) : null;
          const cw2 = Math.max(1, Number(node.dataset.layoutW) || fallbackBox?.width || (w ?? 0) / dpr || 1);
          const ch2 = Math.max(1, Number(node.dataset.layoutH) || fallbackBox?.height || (h ?? 0) / dpr || 1);
          for (const frag of patch.visibleRects) {
            const fw = finiteNumber(frag?.width);
            const fh = finiteNumber(frag?.height);
            const fx = finiteNumber(frag?.x);
            const fy = finiteNumber(frag?.y);
            if (fw === null || fh === null || fx === null || fy === null || fw <= 0 || fh <= 0) continue;
            const left = Math.min(cw2, Math.max(0, (fx - x) / dpr));
            const top = Math.min(ch2, Math.max(0, (fy - y) / dpr));
            const right = Math.min(cw2, Math.max(0, (fx + fw - x) / dpr));
            const bottom = Math.min(ch2, Math.max(0, (fy + fh - y) / dpr));
            if (right - left <= 0.5 || bottom - top <= 0.5) continue;
            localRects.push({ left, top, right, bottom });
          }
        }
        const visible = patch.visibleRects.length > 0 && applyOcclusionClip(node, localRects);
        if (!visible) {
          node.classList.add('is-layout-hidden');
          node.style.clipPath = '';
          node.__l1VisibleRects = undefined;
          if (component) {
            component.__layoutHidden = true;
            component.__visibleCssRects = [];
          }
        } else {
          if (component) {
            component.__layoutHidden = false;
            component.__visibleCssRects = localRects;
          }
        }
      } else {
        node.style.clipPath = '';
        node.__l1VisibleRects = undefined;
        if (component) {
          component.__layoutHidden = false;
          component.__visibleCssRects = undefined;
        }
      }
      // hostBgRgb/hostPolarity and optional APCA ink/scrim fields (#251/#255)
      // are per-patch. A patch carrying any theme field is a full snapshot:
      // omitted APCA fields (e.g. the scrim trio at alpha 0) clear the previous
      // snapshot rather than leaving stale ink/scrim on the component.
      if (patch.hostBgRgb !== undefined || patch.hostPolarity !== undefined || hostApcaPatchPresent(patch)) {
        const theme = resolveHostThemePatch(patch);
        const apca = resolveHostApcaThemePatch(patch);
        apca.blendMode = effectiveHostOpticalBlendMode(patch, apca.blendMode);
        const hadLayoutApca = node.__l1ApcaApplied === true;
        // Live paper-color tracking (issue #91): replace_in_place surfaces must
        // fuse with the underlying document — push the daemon-sampled ambient
        // color straight onto the component so the opaque backdrop tracks the
        // paper even as the user scrolls across shaded regions. Malformed
        // hostBgRgb resolves to null and is ignored (never overwritten with black).
        if (theme.rgb !== null) {
          node.style.setProperty('--host-bg-rgb', theme.rgb.join(', '));
        }
        if (theme.polarity !== null) {
          // Omitted hostPolarity is inferred from linear-light luminance; pure
          // white therefore becomes light instead of being forced dark.
          node.style.setProperty('--host-polarity', theme.polarity);
          node.dataset.polarity = theme.polarity;
          node.dataset.hostPolarity = theme.polarity;
        }
        const hasLayoutApca = hostApcaStateHasValues(apca);
        if (hasLayoutApca || hadLayoutApca) {
          applyHostApcaThemeVars(node.style, apca);
          node.__l1ApcaApplied = hasLayoutApca;
        }
        // Persist the sampled theme on the component so an interaction re-render
        // (mountComponent) keeps fusing with the same paper color/polarity and
        // the same #251/#255 APCA ink/scrim/optical blend snapshot.
        if (component) {
          const host = isPlainObject(component.host) ? component.host : {};
          if (theme.rgb !== null) host.hostBgRgb = theme.rgb.join(', ');
          if (theme.polarity !== null) host.hostPolarity = theme.polarity;
          if (apca.inkRgb !== null) host.hostInkRgb = apca.inkRgb.slice();
          else delete host.hostInkRgb;
          if (apca.scrimRgb !== null && apca.scrimAlpha > 0) {
            host.hostScrimRgb = apca.scrimRgb.slice();
            host.hostScrimAlpha = apca.scrimAlpha;
          } else {
            delete host.hostScrimRgb;
            delete host.hostScrimAlpha;
          }
          if (apca.contrastLc !== null) host.hostContrastLc = apca.contrastLc;
          else delete host.hostContrastLc;
          if (apca.blendMode !== null) host.hostOpticalBlendMode = apca.blendMode;
          else delete host.hostOpticalBlendMode;
          delete host.hostScrim;
          component.host = host;
        }
      }
    }
    for (const [id, component] of state.components) {
      if (seen.has(id)) continue;
      const node = root.querySelector(`[data-component-id="${CSS.escape(id)}"]`);
      if (node) node.classList.add('is-layout-hidden');
      if (component) component.__layoutHidden = true;
    }
    if (spatial.selected.size) refreshSpatialFrameGeometry();
    queueHitReport();
    // No per-frame visibility diagnostics here (issues #92/#98/#113): the old
    // computed-style/bbox loop forced synchronous reflow on every layout_sync tick.
    // Occlusion state is tracked in component/dataset fields instead.
  }

  function parseMessage(data) {
    if (typeof data === 'string') {
      try {
        return JSON.parse(data);
      } catch {
        return null;
      }
    }
    return isPlainObject(data) ? data : null;
  }

  function handleLifecycle(message) {
    const op = String(message.op ?? '').toLowerCase();
    if (op === 'clear_all') {
      clearComponents();
      return;
    }
    if (op === 'remove' || op === 'cancel' || op === 'cancelled') {
      removeComponent(message.id ?? message.streamId);
    }
  }

  function handleMessage(data) {
    const message = parseMessage(data);
    if (!message) return;
    switch (String(message.kind ?? '')) {
      case 'render': {
        if (Array.isArray(message.components)) message.components.forEach(renderIncoming);
        else if (isPlainObject(message.component)) renderIncoming(message.component);
        break;
      }
      case 'lifecycle':
        handleLifecycle(message);
        break;
      case 'ink_activate':
        inkActivate(message);
        break;
      case 'ink_key':
        inkKey(message);
        break;
      case 'ink_text':
        inkText(message);
        break;
      case 'ink_stroke':
      case 'spatial_ink_stroke':
        inkStrokeMessage(message);
        break;
      case 'ink_deactivate':
        inkDeactivate(true);
        break;
      case 'layout_sync':
        handleLayoutSync(message.patches);
        break;
      case 'key': {
        // §3.4: daemon forwards swallowed-elsewhere keys (e.g. Esc over a hit
        // region). Esc cancels an in-flight component drag (issue #99).
        const keyName = String(message.key ?? '').toLowerCase();
        if (keyName === 'escape' && componentDrag) { cancelComponentDrag(); break; }
        // #156: Enter compiles the queued annotation pins into ONE patch;
        // Delete removes the selection; Esc walks the spatial edit state back.
        spatialHandleKey(keyName);
        break;
      }
      case 'spatial_edit':
        spatialSetActive(message.active !== false, message);
        break;
      case 'spatial_select':
        spatialSetSelection(
          Array.isArray(message.elementIds) ? message.elementIds : (message.elementId !== undefined ? [message.elementId] : []),
          String(message.mode ?? 'replace'),
        );
        break;
      case 'spatial_annotate':
        spatialSetAnnotating(message.active !== false);
        break;
      case 'spatial_style': {
        const styleAction = String(message.action ?? 'open').toLowerCase();
        if (styleAction === 'cancel' || styleAction === 'close' || message.active === false) spatialCancelStyle();
        else if (styleAction === 'commit' || styleAction === 'apply') compileSpatialAnnotations();
        else if (styleAction === 'toggle') spatialToggleStyle();
        else if (styleAction === 'set') spatialStyleSet(String(message.field ?? ''), message.value);
        else spatialOpenStyle(message.elementId !== undefined ? message.elementId : (message.id !== undefined ? message.id : undefined));
        break;
      }
      case 'theme':
        applyTheme(message.theme ?? message, { rerender: true });
        break;
      case 'request_hit_regions':
        hitReportGate.sendNow();
        break;
      case 'ping':
        post({ kind: 'pong', tsMs: tsMs() });
        break;
      case 'newtype.dev.reload': {
        // dev_watch host-asset hot reload fallback. Release daemons do not expose
        // layer1.debugHostMessage; the primary path is a dev-only CDP port.
        try {
          const next = new URL(window.location.href);
          next.searchParams.set('_newtype_dev_reload', String(Date.now()));
          window.location.replace(next.toString());
        } catch {
          window.location.reload();
        }
        break;
      }
      default:
        break;
    }
  }

  function installDemo() {
    if (!new URLSearchParams(window.location.search).has('demo')) return;
    renderIncoming({
      op: 'upsert',
      id: 'demo-quiz',
      x: 80,
      y: 80,
      w: 520,
      h: 260,
      quizDeck: {
        currentIndex: 0,
        questions: [{
          question: 'Which path answers in one frame? $x^2+y^2=z^2$',
          multiSelect: false,
          instantFeedback: false,
          hint: 'Local reflexes bypass the model round trip.',
          correctIds: ['local'],
          options: [
            { id: 'local', label: 'Local reflex' },
            { id: 'cloud', label: 'Cloud roundtrip' },
          ],
        }],
      },
    });
    renderIncoming({
      op: 'upsert',
      id: 'demo-chart',
      x: 80,
      y: 380,
      w: 520,
      h: 300,
      chart: {
        chartType: 'line',
        xLabel: 'month',
        yLabel: 'readers',
        xCategories: ['1月', '2月', '3月', '4月', '5月'],
        series: [{ label: 'Active readers', values: [8200, 12400, 23100, 19800, 28600] }],
      },
    });
    renderIncoming({
      op: 'upsert',
      id: 'demo-table',
      x: 640,
      y: 80,
      w: 460,
      h: 260,
      table: {
        columns: ['Component', 'Latency', 'State'],
        rows: [['local glint', '3.2ms', 'ready'], ['cloud roundtrip', '840ms', 'fallback'], ['shared memory', '0.1ms', 'ready']],
        sortable: true,
      },
    });
    renderIncoming({
      op: 'upsert',
      id: 'demo-math',
      x: 640,
      y: 380,
      w: 460,
      h: 110,
      diagram: { format: 'katex', content: '\\int_0^1 x^2\\,dx=\\frac{1}{3}' },
    });
    renderIncoming({
      op: 'upsert',
      id: 'demo-mermaid',
      x: 640,
      y: 520,
      w: 460,
      h: 230,
      diagram: { format: 'mermaid', content: 'flowchart LR\nGaze-->EVS[200ms EVS]\nVoice-->EVS\nEVS-->L1[L1 WebView2]' },
    });
  }

  function start() {
    applyTheme({}, { rerender: false });
    initializeReducedMotionPreference();
    initializeContrastPreference();
    const target = bridge();
    if (target && typeof target.addEventListener === 'function') {
      target.addEventListener('message', (event) => handleMessage(event.data));
      // Large payloads (>16 KiB) arrive over the WebView2 shared-buffer channel
      // (issue #141): additionalData is our marker and the UTF-8 JSON lives in the
      // ArrayBuffer. Decode it back to a string for handleMessage and release the
      // buffer on every path (including malformed/oversized messages).
      target.addEventListener('sharedbufferreceived', (event) => {
        const meta = event && event.additionalData;
        if (!meta || meta.newtypeL1SharedBuffer !== 1 || typeof event.getBuffer !== 'function') return;
        let buffer = null;
        try {
          buffer = event.getBuffer();
          if (meta.byteLength !== undefined && buffer.byteLength !== meta.byteLength) return;
          const text = new TextDecoder('utf-8').decode(new Uint8Array(buffer));
          if (typeof target.releaseBuffer === 'function') target.releaseBuffer(buffer);
          buffer = null;
          handleMessage(text);
        } catch {
          // Drop malformed shared-buffer payloads; finally still releases the buffer.
        } finally {
          if (buffer && typeof target.releaseBuffer === 'function') {
            try { target.releaseBuffer(buffer); } catch {}
          }
        }
      });
    }
    window.addEventListener('resize', queueHitReport);
    window.addEventListener('resize', refreshSpatialFrameGeometry);
    window.addEventListener('newtype-presence', (event) => {
      const detail = event ? event.detail : undefined;
      if (detail !== null && typeof detail === 'object') setAmbientPresence(detail.state, detail);
      else setAmbientPresence(detail);
    });
    root.addEventListener('newtype:ui-action', (event) => {
      forwardCatalogUiAction(event ? event.detail : null);
    });
    installComponentDragHandlers();
    installSpatialHandlers();
    // Only child-list mutations are observed (issues #92/#113): listening to
    // style/class attributes made every layout_sync translate3d/clipPath write
    // schedule a global hit-region recount. All style/class paths call
    // queueHitReport() explicitly after mutating geometry.
    new MutationObserver(queueHitReport).observe(root, {
      childList: true,
      subtree: true,
    });
    installDemo();
    post({
      kind: 'host_ready',
      capabilities: ['quiz_card', 'chart', 'table', 'figure', 'math', 'mermaid', 'html_fragment', 'live_surface', 'calibration_target', 'inline_mask_text', 'metric_strip', 'step_walkthrough', 'comparison_pair', 'key_value_grid', 'anchored_note', 'shared_buffer', 'spatial_edit', 'spatial_ink_freehand'],
      coordinateSpace: 'physicalScreenPixels',
      tsMs: tsMs(),
    });
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(queueHitReport).catch(() => {});
    queueHitReport();
  }

  window.__newtypeL1Host = {
    version: PROTOCOL_VERSION,
    render: renderIncoming,
    remove: removeComponent,
    clear: clearComponents,
    hitRegions: collectHitRegions,
    applyTheme,
    presence: {
      set: (state, options) => setAmbientPresence(state, options),
      configure: (options) => configureAmbientPresence(options),
      get: () => ({ enabled: ambientPresenceEnabled, state: ambientPresenceState }),
    },
    onSpatialAdjust: onSpatialAdjustListener,
    motion: {
      reduced: () => prefersReducedMotion(),
      reinitialize: () => initializeReducedMotionPreference().active,
    },
    contrast: {
      more: () => prefersMoreContrast(),
      reinitialize: () => initializeContrastPreference().active,
    },
    spatial: {
      activate: (options) => spatialSetActive(true, options || {}),
      deactivate: () => spatialSetActive(false),
      select: (ids, mode) => spatialSetSelection(ids, mode || 'replace'),
      clearSelection: () => spatialSetSelection([], 'replace'),
      deleteSelection: () => spatialDeleteSelection(),
      annotate: (active) => spatialSetAnnotating(active !== false),
      addPin: (clientX, clientY) => spatialAddPin(clientX, clientY),
      compile: () => compileSpatialAnnotations(),
      style: {
        open: (elementId) => spatialOpenStyle(elementId),
        toggle: () => spatialToggleStyle(),
        commit: () => compileSpatialAnnotations(),
        cancel: () => spatialCancelStyle(),
        close: () => spatialCancelStyle(),
        set: (field, value) => spatialStyleSet(field, value),
        state: () => spatialStyleStateSnapshot(),
      },
      state: () => ({
        active: spatial.active,
        selected: [...spatial.selected],
        annotating: spatial.annotating,
        pins: spatial.pins.map((pin) => ({ ...pin })),
        hasFeedback: Boolean(spatial.feedback),
        style: spatialStyleStateSnapshot(),
      }),
    },
    // #323: L1 Spatial Ink freehand geometry. Paths live in the local
    // .l1-ink-strokes SVG layer (pointer-events:none); all coordinates are CSS
    // page pixels, matching ordinary window pointer events and layout_sync.
    spatialInk: {
      isAvailable: () => Boolean(spatialInkFreehandModule),
      beginStroke: inkStrokeBegin,
      appendStroke: inkStrokeAppend,
      finishStroke: inkStrokeFinish,
      cancelStroke: inkStrokeCancel,
      clearStrokes: inkStrokeClear,
      stroke: inkStrokeCommit,
      outline: inkStrokeOutline,
      path: inkStrokePath,
      state: inkStrokeStateSnapshot,
    },
  };

  // Load the catalog (hot-reloadable ES modules) before host_ready so the first
  // paint cannot arrive before defaultCatalog.render is available. If the module
  // cannot load, the legacy host still starts with its built-in renderers.
  loadCatalogModule().then(start);
})();
