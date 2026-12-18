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
    },
  };

  const interactiveTypes = new Set(['quiz_card', 'chart', 'table', 'live_surface']);
  let hitReportQueued = false;
  let mermaidSerial = 0;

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

  function normalizeRgb(value, fallback) {
    if (Array.isArray(value) && value.length >= 3) {
      const rgb = value.slice(0, 3).map((part) => clamp(Math.round(Number(part) || 0), 0, 255));
      return rgb;
    }
    if (typeof value === 'string') {
      const parts = value.split(',').map((part) => Number(part.trim()));
      if (parts.length >= 3 && parts.slice(0, 3).every(Number.isFinite)) {
        return parts.slice(0, 3).map((part) => clamp(Math.round(part), 0, 255));
      }
    }
    if (isPlainObject(value)) {
      const rgb = [value.r, value.g, value.b].map((part) => Number(part));
      if (rgb.every(Number.isFinite)) return rgb.map((part) => clamp(Math.round(part), 0, 255));
    }
    return [...fallback];
  }

  function polarityForRgb(rgb) {
    const [r, g, b] = rgb.map((part) => part / 255);
    const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    return luminance > 0.52 ? 'light' : 'dark';
  }

  function applyTheme(theme = {}, options = {}) {
    const styleTheme = isPlainObject(theme.style) ? theme.style : {};
    const rgbInput = theme.hostBgRgb ?? theme.hostBackgroundRgb ?? theme.backgroundRgb ?? styleTheme.backgroundRgb ?? state.theme.hostBgRgb;
    const hostBgRgb = normalizeRgb(rgbInput, state.theme.hostBgRgb);
    const polarity = theme.hostPolarity ?? theme.polarity ?? polarityForRgb(hostBgRgb);
    const accentRgb = normalizeRgb(theme.accentRgb ?? styleTheme.accentRgb ?? state.theme.accentRgb, state.theme.accentRgb);
    const fontScale = clamp(Number(theme.fontScale ?? state.theme.fontScale) || 1, 0.75, 1.5);
    state.theme = { hostBgRgb, polarity: polarity === 'light' ? 'light' : 'dark', accentRgb, fontScale };
    const rootEl = document.documentElement;
    rootEl.style.setProperty('--host-bg-rgb', hostBgRgb.join(', '));
    rootEl.style.setProperty('--host-polarity', state.theme.polarity);
    rootEl.style.setProperty('--l1-accent-rgb', accentRgb.join(', '));
    rootEl.style.setProperty('--l1-font-scale', String(fontScale));
    rootEl.dataset.polarity = state.theme.polarity;
    if (options.rerender) renderAll();
  }

  function applyComponentTheme(element, component) {
    const style = isPlainObject(component.style) ? component.style : {};
    const host = isPlainObject(component.host) ? component.host : {};
    const rgbInput = host.hostBgRgb ?? host.hostBackgroundRgb ?? host.backgroundRgb ?? style.backgroundRgb;
    if (rgbInput !== undefined) {
      const hostBgRgb = normalizeRgb(rgbInput, state.theme.hostBgRgb);
      const polarity = host.hostPolarity ?? host.polarity ?? polarityForRgb(hostBgRgb);
      element.style.setProperty('--host-bg-rgb', hostBgRgb.join(', '));
      element.style.setProperty('--host-polarity', polarity === 'light' ? 'light' : 'dark');
      element.dataset.polarity = polarity === 'light' ? 'light' : 'dark';
    } else {
      element.dataset.polarity = state.theme.polarity;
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
    const fontScale = Number(host.fontScale ?? component.fontScale);
    if (Number.isFinite(fontScale)) element.style.setProperty('--l1-font-scale', String(clamp(fontScale, 0.75, 1.5)));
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

  // Layout scale (issue #73/#91 measured on PMv2 host): the composition
  // controller's output is NOT DPI-scaled by DWM — one CSS px lands on one
  // physical composition pixel. Paint/layout coordinates are physical px, so
  // the correct mapping is identity. window.devicePixelRatio remains the
  // browser's rendering density only — using it for layout double-shrinks
  // geometry by exactly the display scale factor.
  function layoutScale() {
    // Measured ground truth (verification battery, capture-aperture build): a card at
    // css (300,600) composited at physical (375,750) — exactly devicePixelRatio x — so
    // WebView2 composition output IS dpi-scaled and layout must divide by dpr. An
    // earlier "identity mapping" experiment misread a loose visual description as a
    // position bug; the divide-by-dpr behavior was correct all along.
    return window.devicePixelRatio || 1;
  }

  function cssRect(rect, coordinateSpace) {
    const scale = coordinateSpace === 'viewportCssPixels' ? 1 : layoutScale();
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
    const css = cssRect(rect, component.rectCoordinateSpace);
    element.style.left = `${css.x}px`;
    element.style.top = `${css.y}px`;
    element.style.width = `${Math.max(1, css.width)}px`;
    element.style.height = `${Math.max(1, css.height)}px`;
    element.classList.toggle('is-compact-x', css.width < 430);
    element.classList.toggle('is-compact-y', css.height < 245);
    element.classList.toggle('is-micro-y', css.height < 175);
    if (component.zIndex !== undefined) element.style.zIndex = String(Number(component.zIndex) || 0);
  }

  function inferType(component) {
    const explicit = component.type ?? component.componentType;
    if (explicit) return String(explicit);
    if (component.quizDeck || component.quiz || component.kind === 'quiz') return 'quiz_card';
    if (component.chart) return 'chart';
    if (component.table) return 'table';
    if (component.figure) {
      const format = String(component.figure.format ?? '').toLowerCase();
      if (format === 'mermaid') return 'mermaid';
      if (format === 'katex' || format === 'math') return 'math';
      if (format === 'html_fragment') return 'html_fragment';
      return 'figure';
    }
    const diagram = component.diagram;
    if (diagram && diagram.format) {
      const format = String(diagram.format).toLowerCase();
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
    if (!existing || (op !== 'delta' && op !== 'ready')) return normalizeComponent(incoming);
    const merged = mergeDefined(existing, incoming);
    if (typeof incoming.contentDelta === 'string') {
      merged.content = `${existing.content ?? ''}${incoming.contentDelta}`;
    }
    if (isPlainObject(incoming.diagram) && typeof incoming.diagram.contentDelta === 'string') {
      merged.diagram = {
        ...(existing.diagram ?? {}),
        ...incoming.diagram,
        content: `${existing.diagram?.content ?? ''}${incoming.diagram.contentDelta}`,
      };
    }
    return normalizeComponent(merged);
  }

  function appendRichText(target, text) {
    const source = String(text ?? '');
    const pattern = /(\\\([\s\S]+?\\\)|\$\$[\s\S]+?\$\$|\$[^$\n]+?\$)/g;
    let last = 0;
    for (const match of source.matchAll(pattern)) {
      if (match.index > last) target.appendChild(document.createTextNode(source.slice(last, match.index)));
      const token = match[0];
      const displayMode = token.startsWith('$$');
      const tex = displayMode ? token.slice(2, -2) : token.startsWith('\\(') ? token.slice(2, -2) : token.slice(1, -1);
      const span = document.createElement('span');
      if (window.katex) {
        try {
          window.katex.render(tex, span, { throwOnError: false, displayMode, strict: 'warn' });
        } catch {
          span.textContent = token;
        }
      } else {
        span.textContent = token;
      }
      target.appendChild(span);
      last = match.index + token.length;
    }
    if (last < source.length) target.appendChild(document.createTextNode(source.slice(last)));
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

  function normalizeQuizQuestions(component) {
    const deck = isPlainObject(component.quizDeck) ? component.quizDeck : null;
    const single = isPlainObject(component.quiz) ? component.quiz : null;
    const rawQuestions = Array.isArray(deck?.questions) ? deck.questions : single ? [single] : [];
    const questions = rawQuestions.map((question, index) => ({
      id: String(question.id ?? `q${index + 1}`),
      question: String(question.question ?? question.prompt ?? ''),
      options: (Array.isArray(question.options) ? question.options : []).map((option, optionIndex) => ({
        id: String(option.id ?? `o${optionIndex + 1}`),
        label: String(option.label ?? option.text ?? ''),
      })).filter((option) => option.id && option.label),
      multiSelect: question.multiSelect === true,
      instantFeedback: question.instantFeedback === true,
      correctIds: Array.isArray(question.correctIds) ? question.correctIds.map(String) : Array.isArray(question.correctId) ? [String(question.correctId)] : null,
      hint: typeof question.hint === 'string' ? question.hint : '',
      explanation: typeof question.explanation === 'string' ? question.explanation : '',
    })).filter((question) => question.question && question.options.length >= 2);
    return {
      questions,
      currentIndex: clamp(Number(deck?.currentIndex ?? component.currentIndex ?? 0) || 0, 0, Math.max(0, questions.length - 1)),
    };
  }

  function quizState(id, questionCount, initialIndex) {
    let current = state.quiz.get(id);
    if (!current) {
      current = {
        index: initialIndex,
        selections: new Map(),
        submitted: new Map(),
        hints: new Set(),
        score: { good: 0, bad: 0 },
      };
      state.quiz.set(id, current);
    }
    current.index = clamp(current.index, 0, Math.max(0, questionCount - 1));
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
    const qs = quizState(component.id, 1, 0);
    if (qs.submitted.get(question.id)) return;
    const selected = qs.selections.get(question.id) ?? [];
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
    const { questions, currentIndex } = normalizeQuizQuestions(component);
    const surface = el('div', 'l1-quiz l1-surface l1-interactive');
    if (!questions.length) {
      surface.appendChild(el('div', 'l1-error', 'quiz payload contains no questions'));
      return surface;
    }
    const qs = quizState(component.id, questions.length, currentIndex);
    if (component.quizDeck && Number.isInteger(component.quizDeck.currentIndex)) {
      qs.index = clamp(component.quizDeck.currentIndex, 0, questions.length - 1);
    }
    const question = questions[qs.index];
    const submitted = qs.submitted.get(question.id);
    const selected = new Set(qs.selections.get(question.id) ?? []);

    const top = el('div', 'l1-quiz-topline');
    const progress = el('div', 'l1-progress');
    const progressBar = el('span');
    progressBar.style.width = `${((qs.index + 1) / questions.length) * 100}%`;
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
      optionButton.addEventListener('click', () => {
        const current = new Set(qs.selections.get(question.id) ?? []);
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
      });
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
    prev.addEventListener('click', () => {
      qs.index = Math.max(0, qs.index - 1);
      sendUiEvent(component.id, 'quiz_previous', { questionIndex: qs.index });
      refreshComponent(component.id);
    });
    next.addEventListener('click', () => {
      qs.index = Math.min(questions.length - 1, qs.index + 1);
      sendUiEvent(component.id, 'quiz_next', { questionIndex: qs.index });
      refreshComponent(component.id);
    });
    nav.append(prev, next);
    actions.appendChild(nav);

    const right = el('div', 'l1-quiz-navgroup');
    if (question.hint) {
      const hintButton = hit(el('button', 'l1-hint-toggle', qs.hints.has(question.id) ? '提示 ∧' : '提示 ∨'), 'quiz_toggle_hint', `${question.id}:hint`);
      hintButton.type = 'button';
      hintButton.addEventListener('click', () => {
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
      submit.addEventListener('click', () => {
        submitQuiz(component, question, qs.index);
        refreshComponent(component.id);
      });
      right.appendChild(submit);
    }
    actions.appendChild(right);
    surface.appendChild(actions);
    return surface;
  }

  function svgNode(name, attrs = {}) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', name);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
    return node;
  }

  function normalizeChart(component) {
    const spec = isPlainObject(component.chart) ? component.chart : {};
    const series = (Array.isArray(spec.series) ? spec.series : []).map((entry, index) => ({
      label: String(entry.label ?? `Series ${index + 1}`),
      values: (Array.isArray(entry.values) ? entry.values : []).map((value) => Number(value) || 0),
    })).filter((entry) => entry.values.length);
    return {
      chartType: spec.chartType === 'bar' ? 'bar' : 'line',
      series,
      xLabel: String(spec.xLabel ?? ''),
      yLabel: String(spec.yLabel ?? ''),
      xCategories: Array.isArray(spec.xCategories) ? spec.xCategories.map(String) : [],
    };
  }

  function formatChartValue(value) {
    if (Math.abs(value) >= 10000) return `${(value / 10000).toFixed(value >= 100000 ? 0 : 1)} 万`;
    if (Math.abs(value) >= 100) return value.toFixed(0);
    return value.toFixed(Math.abs(value) < 10 ? 2 : 1).replace(/\.0+$/, '');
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
    const allValues = spec.series.flatMap((series) => series.values);
    let min = Math.min(0, ...allValues);
    let max = Math.max(...allValues);
    if (max === min) max = min + 1;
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
    svg.append(crosshair, tooltip, plotHit);
    wrap.appendChild(svg);

    let lastInspectSent = 0;
    const inspect = (clientX) => {
      const bounds = svg.getBoundingClientRect();
      if (!bounds.width) return;
      const svgX = ((clientX - bounds.left) / bounds.width) * width;
      const ratio = (svgX - margin.left) / plotW;
      const index = clamp(Math.round(ratio * (count - 1)), 0, count - 1);
      const value = primary.values[index];
      const x = xAt(index);
      crosshair.setAttribute('x1', String(x));
      crosshair.setAttribute('x2', String(x));
      crosshair.setAttribute('visibility', 'visible');
      tooltip.setAttribute('x', String(clamp(x + 8, margin.left, width - 120)));
      tooltip.setAttribute('y', String(clamp(yAt(value) - 10, 14, height - 20)));
      tooltip.setAttribute('visibility', 'visible');
      tooltip.textContent = `${spec.xCategories[index] ?? index + 1}: ${formatChartValue(value)}`;
      kpiValue.textContent = formatChartValue(value);
      kpiLabel.textContent = `${primary.label} · ${spec.xCategories[index] ?? index + 1}`;
      const now = tsMs();
      if (now - lastInspectSent > 160) {
        lastInspectSent = now;
        sendUiEvent(component.id, 'chart_inspect', { pointIndex: index, value, label: spec.xCategories[index] ?? String(index + 1) });
      }
    };
    plotHit.addEventListener('pointermove', (event) => inspect(event.clientX));
    plotHit.addEventListener('pointerleave', () => {
      crosshair.setAttribute('visibility', 'hidden');
      tooltip.setAttribute('visibility', 'hidden');
    });
    plotHit.addEventListener('click', (event) => {
      inspect(event.clientX);
      sendUiEvent(component.id, 'chart_click', {});
    });
    return wrap;
  }

  function normalizeTable(component) {
    const spec = isPlainObject(component.table) ? component.table : {};
    return {
      columns: (Array.isArray(spec.columns) ? spec.columns : []).map(String),
      rows: (Array.isArray(spec.rows) ? spec.rows : []).map((row) => Array.isArray(row) ? row.map(String) : [String(row)]),
      sortable: spec.sortable !== false,
      title: String(spec.title ?? component.content ?? ''),
    };
  }

  function tableState(id) {
    let current = state.table.get(id);
    if (!current) {
      current = { sortIndex: -1, ascending: true, filter: '' };
      state.table.set(id, current);
    }
    return current;
  }

  function renderTable(component) {
    const spec = normalizeTable(component);
    const wrap = el('div', 'l1-table-wrap l1-interactive');
    if (!spec.columns.length) {
      wrap.appendChild(el('div', 'l1-error', 'table payload contains no columns'));
      return wrap;
    }
    const ts = tableState(component.id);
    const toolbar = el('div', 'l1-table-toolbar');
    const title = el('div', 'l1-title', spec.title || 'Table');
    toolbar.appendChild(title);
    const search = hit(el('input', 'l1-table-search'), 'table_filter', 'filter');
    search.type = 'search';
    search.placeholder = 'Filter…';
    search.value = ts.filter;
    search.addEventListener('input', () => {
      ts.filter = search.value;
      const needle = search.value.trim().toLowerCase();
      wrap.querySelectorAll('tbody tr').forEach((row) => {
        row.style.display = !needle || row.textContent.toLowerCase().includes(needle) ? '' : 'none';
      });
      sendUiEvent(component.id, 'table_filter', { value: search.value });
      queueHitReport();
    });
    toolbar.appendChild(search);
    wrap.appendChild(toolbar);

    const scroll = el('div', 'l1-table-scroll');
    const table = el('table', 'l1-table');
    const thead = document.createElement('thead');
    const headRow = document.createElement('tr');
    spec.columns.forEach((column, index) => {
      const th = document.createElement('th');
      if (spec.sortable) {
        const button = hit(el('button', '', `${column}${ts.sortIndex === index ? (ts.ascending ? ' ↑' : ' ↓') : ''}`), 'table_sort', `column:${index}`, { columnIndex: index });
        button.type = 'button';
        button.addEventListener('click', () => {
          if (ts.sortIndex === index) ts.ascending = !ts.ascending;
          else {
            ts.sortIndex = index;
            ts.ascending = true;
          }
          sendUiEvent(component.id, 'table_sort', { columnIndex: index, ascending: ts.ascending });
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
    const rows = [...spec.rows];
    if (ts.sortIndex >= 0) {
      rows.sort((a, b) => {
        const cmp = String(a[ts.sortIndex] ?? '').localeCompare(String(b[ts.sortIndex] ?? ''), undefined, { numeric: true, sensitivity: 'base' });
        return ts.ascending ? cmp : -cmp;
      });
    }
    rows.forEach((row, rowIndex) => {
      const tr = hit(document.createElement('tr'), 'table_row_click', `row:${rowIndex}`, { rowIndex });
      tr.addEventListener('click', () => sendUiEvent(component.id, 'table_row_click', { rowIndex, values: row }));
      spec.columns.forEach((_column, columnIndex) => {
        const td = document.createElement('td');
        td.textContent = row[columnIndex] ?? '';
        hit(td, 'table_cell_inspect', `cell:${rowIndex}:${columnIndex}`, { rowIndex, columnIndex });
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    });
    if (!rows.length) {
      const tr = document.createElement('tr');
      const td = el('td', 'l1-table-empty', 'No rows');
      td.colSpan = spec.columns.length;
      tr.appendChild(td);
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    scroll.appendChild(table);
    wrap.appendChild(scroll);
    return wrap;
  }

  // Whitelist sanitization (issue #97): DOMPurify (MIT, vendored offline) replaces
  // the old blacklist — covering xlink:href/formaction/style-escape and SVG vectors.
  // FORBID_TAGS keeps the component inside its declared rect: nothing may escape
  // into fixed/overlay positioning contexts or inject document-level style.
  function sanitizeHtml(html) {
    const input = String(html ?? '');
    if (typeof DOMPurify !== 'undefined' && DOMPurify.sanitize) {
      return DOMPurify.sanitize(input, {
        FORBID_TAGS: ['style', 'form', 'input', 'textarea', 'select', 'button', 'audio', 'video', 'iframe', 'object', 'embed', 'link', 'meta', 'base'],
        FORBID_ATTR: ['srcdoc', 'formaction', 'xlink:href', 'style'],
        ALLOW_DATA_ATTR: false,
        SAFE_FOR_TEMPLATES: true,
      });
    }
    // Fallback when the vendored bundle is missing: strip everything risky by
    // dropping the payload entirely rather than rendering unsanitized HTML —
    // fail closed, never half-clean.
    return '';
  }

  // SVG-flavored sanitization for mermaid/figure output: same whitelist engine but
  // keeps SVG primitives while still stripping scripts, events and foreignObject.
  function sanitizeSvg(svg) {
    const input = String(svg ?? '');
    if (typeof DOMPurify !== 'undefined' && DOMPurify.sanitize) {
      return DOMPurify.sanitize(input, {
        USE_PROFILES: { svg: true, svgFilters: true },
        FORBID_TAGS: ['foreignObject', 'style'],
        FORBID_ATTR: ['srcdoc', 'formaction', 'xlink:href'],
        ALLOW_DATA_ATTR: false,
      });
    }
    return '';
  }

  function renderFigure(component) {
    const spec = isPlainObject(component.figure) ? component.figure : {};
    const diagram = isPlainObject(component.diagram) ? component.diagram : {};
    const format = String(spec.format ?? diagram.format ?? '').toLowerCase();
    const content = String(spec.content ?? diagram.content ?? component.content ?? '');
    const wrap = el('div', 'l1-figure');
    const img = document.createElement('img');
    img.alt = String(spec.alt ?? spec.caption ?? component.content ?? 'figure');
    let imageError = '';
    if (format === 'svg' || content.trimStart().startsWith('<svg')) {
      // Sanitize before encoding (issue #97): svg can carry script/foreignObject —
      // inside an <img> it is inert anyway, but defense in depth costs nothing.
      img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(sanitizeSvg(content))}`;
    } else if (/^data:image\//i.test(content) || /^(\.\/|\/)/.test(content)) {
      img.src = content;
    } else if (/^(png|jpe?g|gif|webp|bmp)$/.test(format) && /^[a-z0-9+/=\r\n]+$/i.test(content) && content.length > 32) {
      const mime = format.startsWith('jp') ? 'jpeg' : format;
      img.src = `data:image/${mime};base64,${content.replace(/\s+/g, '')}`;
    } else if (content) {
      imageError = 'figure image reference is not directly renderable by the offline host; provide SVG/data-image content or extend the daemon bridge';
    }
    if (spec.opticalBlend !== false) img.classList.add(state.theme.polarity === 'dark' ? 'blend-invert' : 'blend-multiply');
    img.addEventListener('load', queueHitReport);
    if (img.src) wrap.appendChild(img);
    if (imageError) wrap.appendChild(el('div', 'l1-error', imageError));
    const caption = el('div', 'l1-figure-caption');
    const captionText = el('span');
    appendRichText(captionText, spec.caption ?? component.content ?? '');
    caption.appendChild(captionText);
    if (spec.sourceLabel) caption.appendChild(el('span', 'l1-source', `来源: ${spec.sourceLabel}`));
    wrap.appendChild(caption);
    return wrap;
  }

  function renderMath(component) {
    const diagram = isPlainObject(component.diagram) ? component.diagram : {};
    const tex = String(component.math ?? diagram.content ?? component.figure?.content ?? component.content ?? '');
    const wrap = el('div', 'l1-math');
    if (!tex.trim()) {
      wrap.appendChild(el('div', 'l1-error', 'empty KaTeX payload'));
      return wrap;
    }
    if (window.katex) {
      try {
        window.katex.render(tex, wrap, {
          throwOnError: false,
          displayMode: component.displayMode !== false,
          strict: 'warn',
        });
      } catch (error) {
        wrap.textContent = tex;
        wrap.appendChild(el('div', 'l1-error', String(error)));
      }
    } else {
      wrap.textContent = tex;
    }
    return wrap;
  }

  function renderMermaid(component) {
    const diagram = isPlainObject(component.diagram) ? component.diagram : {};
    const code = String(component.mermaid ?? diagram.content ?? component.figure?.content ?? component.content ?? '');
    const wrap = el('div', 'l1-mermaid');
    if (!code.trim()) {
      wrap.appendChild(el('div', 'l1-error', 'empty Mermaid payload'));
      return wrap;
    }
    if (!window.mermaid) {
      wrap.appendChild(el('pre', 'l1-body-text', code));
      return wrap;
    }
    const serial = ++mermaidSerial;
    const renderId = `l1-mermaid-${serial}`;
    window.mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      theme: state.theme.polarity === 'dark' ? 'dark' : 'neutral',
    });
    wrap.appendChild(el('div', 'l1-muted', 'Rendering diagram…'));
    window.mermaid.render(renderId, code).then((result) => {
      if (!wrap.isConnected) return;
      wrap.textContent = '';
      const container = document.createElement('div');
      container.innerHTML = sanitizeSvg(result.svg);
      wrap.appendChild(container);
      queueHitReport();
    }).catch((error) => {
      if (!wrap.isConnected) return;
      wrap.textContent = '';
      wrap.appendChild(el('div', 'l1-error', `Mermaid render failed: ${error?.message ?? error}`));
      wrap.appendChild(el('pre', 'l1-body-text', code));
    });
    return wrap;
  }

  function renderText(component) {
    const node = el('div', 'l1-body-text');
    appendRichText(node, component.content);
    return node;
  }

  // ---------- Live Surface (issue #91 gap 3): zero-token local interaction ----------
  // Declarative parametric curve + slider bank, or draggable node graph. All
  // recompute happens locally in the WebView at rAF cadence — zero LLM round
  // trips; the final state is debounce-reported as a uiEvent on release.
  // Safe whitelist math evaluator (issue #93): expressions come over MCP and can be
  // prompt-injected — new Function() would allow arbitrary JS, freezing the L1 layer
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

  function renderLiveSurface(component) {
    const spec = component.liveSurface ?? component.live_surface ?? {};
    const wrap = el('div', 'l1-live-surface l1-interactive');
    const canvas = el('canvas', 'l1-live-canvas');
    // component.rect arrives in PHYSICAL pixels (hit-test space); the page layout
    // divides by devicePixelRatio for css placement, so the canvas must too — raw
    // physical values overflow the element (clipped by overflow:hidden) and push
    // the slider rows out of the visible area.
    const unitScale = layoutScale();
    const width = Math.max(120, Number(component.width ?? (component.rect?.width ? component.rect.width / unitScale : undefined) ?? 320) - 16);
    const height = Math.max(80, Number(component.height ?? (component.rect?.height ? component.rect.height / unitScale : undefined) ?? 200) - 16);
    // HiDPI backing store (issue #93): canvas raster at devicePixelRatio or curves
    // blur on scaled displays; the ctx transform keeps drawing coordinates in CSS px.
    const canvasDpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * canvasDpr);
    canvas.height = Math.round(height * canvasDpr);
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    const params = {};
    const sliders = Array.isArray(spec.sliders) ? spec.sliders : [];
    for (const slider of sliders) {
      params[String(slider.id ?? slider.label ?? 'p')] = Number(slider.value ?? slider.default ?? slider.min ?? 0) || 0;
    }
    const xRange = Array.isArray(spec.xRange) && spec.xRange.length >= 2 ? spec.xRange : [0, 10];
    const exprFn = compileExpression(spec.expression ?? spec.fn ?? '');
    const nodes = Array.isArray(spec.nodes) ? spec.nodes.map((n) => ({ ...n })) : null;

    // Canvas 2D does not parse var() (issue #93): 'rgb(var(--l1-accent-rgb))' is
    // silently dropped to pure black — invisible curves on dark paper. Resolve the
    // real computed accent once per draw from the live custom property.
    function accentStroke() {
      const raw = getComputedStyle(document.documentElement).getPropertyValue('--l1-accent-rgb').trim()
        || getComputedStyle(wrap).getPropertyValue('--l1-accent-rgb').trim();
      const parts = raw.split(/[\s,]+/).filter(Boolean).map(Number).filter((n) => Number.isFinite(n));
      if (parts.length >= 3) return `rgb(${parts[0]}, ${parts[1]}, ${parts[2]})`;
      return 'rgb(90, 160, 255)';
    }

    function draw() {
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.setTransform(canvasDpr, 0, 0, canvasDpr, 0, 0);
      ctx.clearRect(0, 0, width, height);
      if (exprFn) {
        ctx.strokeStyle = accentStroke();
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
        ctx.fillStyle = accentStroke();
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

    function reportFinal() {
      post({
        kind: 'uiEvent',
        event: 'liveSurface.state',
        id: component.id,
        params: { ...params },
        nodes: nodes ? nodes.map((n) => ({ id: n.id, x: n.x, y: n.y })) : undefined,
        tsMs: tsMs(),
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

    // Draggable nodes — pointer capture keeps the drag alive even off-node.
    if (nodes) {
      canvas.classList.add('l1-interactive');
      let dragIndex = -1;
      canvas.addEventListener('pointerdown', (ev) => {
        const rect = canvas.getBoundingClientRect();
        const mx = ev.clientX - rect.left;
        const my = ev.clientY - rect.top;
        for (let i = 0; i < nodes.length; i += 1) {
          const nx = (Number(nodes[i].x) || 0) * width;
          const ny = (Number(nodes[i].y) || 0) * height;
          if ((mx - nx) ** 2 + (my - ny) ** 2 < 14 ** 2) {
            dragIndex = i;
            canvas.setPointerCapture(ev.pointerId);
            ev.preventDefault();
            break;
          }
        }
      });
      canvas.addEventListener('pointermove', (ev) => {
        if (dragIndex < 0) return;
        const rect = canvas.getBoundingClientRect();
        nodes[dragIndex].x = clamp((ev.clientX - rect.left) / width, 0, 1);
        nodes[dragIndex].y = clamp((ev.clientY - rect.top) / height, 0, 1);
        draw();
      });
      const endDrag = () => {
        if (dragIndex >= 0) { dragIndex = -1; reportFinal(); }
      };
      canvas.addEventListener('pointerup', endDrag);
      canvas.addEventListener('pointercancel', endDrag);
    }

    // Dissolve toggle (issue #91 gap 4): one-click live↔original switching —
    // the surface fades out revealing the untouched dead pixels underneath.
    const toggle = el('button', 'l1-live-toggle l1-interactive', '◐');
    toggle.title = 'dissolve live surface';
    let dissolved = false;
    toggle.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      dissolved = !dissolved;
      wrap.classList.toggle('l1-dissolved', dissolved);
      post({ kind: 'uiEvent', event: 'liveSurface.dissolved', id: component.id, dissolved, tsMs: tsMs() });
    });
    wrap.appendChild(toggle);

    wrap.appendChild(canvas);
    return wrap;
  }

  function buildContent(component) {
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
        const node = el('div', 'l1-html-fragment l1-interactive');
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
      case 'diagram':
        if (component.diagram?.format === 'mermaid') return renderMermaid(component);
        if (component.diagram?.format === 'katex') return renderMath(component);
        if (component.diagram?.format === 'svg') return renderFigure(component);
        if (component.diagram?.format === 'html_fragment') {
          const node = el('div', 'l1-html-fragment l1-interactive');
          node.innerHTML = sanitizeHtml(component.diagram.content ?? component.figure?.content ?? component.content);
          return node;
        }
        return renderText(component);
      default:
        return renderText(component);
    }
  }

  function buildComponent(component) {
    const section = el('section', `l1-component l1-type-${component.type}`);
    section.dataset.componentId = component.id;
    section.dataset.componentType = component.type;
    if (interactiveTypes.has(component.type) || component.type === 'html_fragment') section.classList.add('l1-interactive-host');
    applyComponentTheme(section, component);
    applyPosition(section, component);
    try {
      section.appendChild(buildContent(component));
    } catch (error) {
      section.appendChild(el('div', 'l1-error', `L1 render failed: ${error?.message ?? error}`));
    }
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

  function mountComponent(rawComponent) {
    const component = normalizeComponent(rawComponent);
    if (!component.id) return;
    state.components.set(component.id, component);
    const node = buildComponent(component);
    const selector = `[data-component-id="${CSS.escape(component.id)}"]`;
    const existing = root.querySelector(selector);
    if (existing) existing.replaceWith(node);
    else root.appendChild(node);
    if (component.type === 'quiz_card') scheduleQuizFit(node);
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
    const merged = mergeStreamingComponent(rawComponent);
    mountComponent(merged);
  }

  function removeComponent(id) {
    if (!id) return;
    state.components.delete(String(id));
    state.quiz.delete(String(id));
    state.table.delete(String(id));
    state.chart.delete(String(id));
    const existing = root.querySelector(`[data-component-id="${CSS.escape(String(id))}"]`);
    if (existing) existing.remove();
    queueHitReport();
  }

  function clearComponents() {
    state.components.clear();
    state.quiz.clear();
    state.table.clear();
    state.chart.clear();
    root.textContent = '';
    queueHitReport();
  }

  function renderAll() {
    const components = [...state.components.values()];
    root.textContent = '';
    for (const component of components) {
      const node = buildComponent(component);
      root.appendChild(node);
      if (component.type === 'quiz_card') scheduleQuizFit(node);
    }
    queueHitReport();
  }

  function collectHitRegions() {
    const regions = [];
    const dpr = layoutScale(); // hit geometry must match layout space — physical px under identity mapping
    const pushRect = (node, componentId, regionId, action, extra = {}) => {
      const rect = node.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) return;
      regions.push({
        componentId,
        regionId,
        action,
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        devicePixelRatio: window.devicePixelRatio || 1,
        physicalX: rect.x * dpr,
        physicalY: rect.y * dpr,
        physicalWidth: rect.width * dpr,
        physicalHeight: rect.height * dpr,
        consumesPointer: true,
        ...extra,
      });
    };
    for (const componentNode of root.querySelectorAll('.l1-component')) {
      const componentId = componentNode.dataset.componentId ?? '';
      const interactive = componentNode.classList.contains('l1-interactive-host') || Boolean(componentNode.querySelector('[data-hit-action]'));
      if (interactive) pushRect(componentNode, componentId, 'component_frame', 'component_frame', { role: 'frame' });
      for (const node of componentNode.querySelectorAll('[data-hit-action]')) {
        pushRect(node, componentId, node.dataset.hitId ?? node.dataset.hitAction, node.dataset.hitAction, {
          optionId: node.dataset.optionId,
          questionId: node.dataset.questionId,
          rowIndex: node.dataset.rowIndex ? Number(node.dataset.rowIndex) : undefined,
          columnIndex: node.dataset.columnIndex ? Number(node.dataset.columnIndex) : undefined,
        });
      }
    }
    return regions;
  }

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

  function queueHitReport() {
    if (hitReportQueued) return;
    hitReportQueued = true;
    requestAnimationFrame(() => {
      hitReportQueued = false;
      sendHitRegions();
    });
  }

  // -----------------------------------------------------------------------
  // Spatial ink typing (issue #96): frameless anywhere-typing. Blocks are bare
  // transparent spans — no card, no background, no border; text prints straight
  // onto the host visual. Key input arrives as ink_key JSON (daemon LL hook);
  // v1 supports ASCII printable + editing keys. Enter submits every uncommitted
  // block as one spatialInkPrompt; Esc removes the newest block.
  // -----------------------------------------------------------------------
  const inkState = {
    blocks: [], // {id, x, y, text, node, tsMs}
    shift: false,
    seq: 0,
  };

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

  function inkRenderBlock(block) {
    // Zero-chrome ink: transparent text with a dual-tone shadow pair so it stays
    // readable over light paper AND dark wallpaper without any backing box.
    const textNode = block.node.firstChild;
    if (textNode) textNode.textContent = block.text;
  }

  function inkActivate(message) {
    const dpr = layoutScale();
    const x = finiteNumber(message.x);
    const y = finiteNumber(message.y);
    if (x === null || y === null) return;
    const node = el('div', 'l1-ink-block');
    node.appendChild(document.createTextNode(''));
    const caret = el('span', 'l1-ink-caret');
    node.appendChild(caret);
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
    };
    inkState.blocks.push(block);
  }

  function inkDeactivate(notify) {
    for (const block of inkState.blocks) {
      block.node.remove();
    }
    inkState.blocks = [];
    if (notify) {
      post({ kind: 'ink_state', active: false });
    }
  }

  function inkSubmit() {
    const anchors = inkState.blocks
      .filter((block) => block.text.trim().length > 0)
      .map((block) => ({ id: block.id, text: block.text, x: block.x, y: block.y, tsMs: block.tsMs }));
    if (anchors.length > 0) {
      post({
        kind: 'spatialInkPrompt',
        anchors,
        submittedAtMs: tsMs(),
        submitTrigger: 'enter',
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
      post({ kind: 'ink_state', active: false });
    }
  }

  function inkKey(message) {
    const vk = Number(message.vk);
    const down = message.down === true;
    if (!Number.isFinite(vk)) return;
    if (vk === 16) {
      inkState.shift = down;
      return;
    }
    if (!down) return;
    if (vk === 13) { inkSubmit(); return; }
    if (vk === 27) { inkUndoLast(); return; }
    const block = inkState.blocks[inkState.blocks.length - 1];
    if (!block) return;
    if (vk === 8) {
      block.text = block.text.slice(0, -1);
      inkRenderBlock(block);
      return;
    }
    const ch = vkToChar(vk, inkState.shift);
    if (ch !== null && block.text.length < 500) {
      block.text += ch;
      inkRenderBlock(block);
    }
  }

  function handleLayoutSync(patches) {
    // protocol.md §3.3: daemon pushes resolved-rect diffs in page-space physical
    // pixels. Reposition via translate3d against the component's mount-time CSS
    // position (cheap, no internal relayout). Ids absent from the patch set mean
    // the rect resolved empty — hide, never remove.
    if (!Array.isArray(patches)) return;
    const dpr = layoutScale();
    const seen = new Set();
    for (const patch of patches) {
      if (!patch || patch.id === undefined || patch.id === null) continue;
      const id = String(patch.id);
      seen.add(id);
      const node = root.querySelector(`[data-component-id="${CSS.escape(id)}"]`);
      if (!node) continue;
      const x = finiteNumber(patch.x);
      const y = finiteNumber(patch.y);
      if (x === null || y === null) continue;
      if (node.dataset.layoutBaseX === undefined) {
        const component = state.components.get(id);
        const rect = rectFor(component ?? {});
        if (!rect) continue;
        const css = cssRect(rect, component?.rectCoordinateSpace);
        node.dataset.layoutBaseX = String(css.x);
        node.dataset.layoutBaseY = String(css.y);
      }
      node.style.transform = `translate3d(${x / dpr - Number(node.dataset.layoutBaseX)}px, ${y / dpr - Number(node.dataset.layoutBaseY)}px, 0)`;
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
      const component = state.components.get(id);
      if (component) {
        component.x = x;
        component.y = y;
      }
      node.classList.remove('is-layout-hidden');
      // Arbitrary occlusion mask (issue #89 P2): visibleRects are page-space
      // physical-pixel fragments of the component not covered by other windows.
      // Clip to the largest fragment in component-local CSS space — the common
      // partial-occlusion case is a single rect and becomes pixel-exact.
      if (Array.isArray(patch.visibleRects)) {
        if (patch.visibleRects.length === 0) {
          node.classList.add('is-layout-hidden');
        } else {
          // Multi-fragment occlusion (issue #92): L-shaped partial occlusion
          // cannot be expressed as a single inset — the largest-rect shortcut
          // blacked out the rest. A single path() with one subpath per visible
          // fragment is the exact union (nonzero fill), still zero DOM churn.
          const cw2 = Math.max(1, Number(node.dataset.layoutW) || (finiteNumber(patch.width) ?? 0) / dpr || 1);
          const ch2 = Math.max(1, Number(node.dataset.layoutH) || (finiteNumber(patch.height) ?? 0) / dpr || 1);
          const subpaths = [];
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
            subpaths.push(
              `M${left.toFixed(2)} ${top.toFixed(2)}h${(right - left).toFixed(2)}v${(bottom - top).toFixed(2)}h${(-(right - left)).toFixed(2)}z`,
            );
          }
          if (subpaths.length === 0) {
            node.classList.add('is-layout-hidden');
            node.style.clipPath = '';
          } else {
            node.style.clipPath = `path("${subpaths.join(' ')}")`;
          }
        }
      } else if (node.style.clipPath) {
        node.style.clipPath = '';
      }
      // hostBgRgb/hostPolarity are optional per-patch fields (upgrade B); the page
      // keeps working without them — stored for the theme adapter to consume.
      if (patch.hostBgRgb !== undefined || patch.hostPolarity !== undefined) {
        node.dataset.hostPolarity = String(patch.hostPolarity ?? '');
        // Live paper-color tracking (issue #91): replace_in_place surfaces must
        // fuse with the underlying document — push the daemon-sampled ambient
        // color straight onto the component so the opaque backdrop tracks the
        // paper even as the user scrolls across shaded regions.
        const rgb = patch.hostBgRgb !== undefined ? normalizeRgb(patch.hostBgRgb, [0, 0, 0]) : null;
        if (rgb) {
          node.style.setProperty('--host-bg-rgb', rgb.join(', '));
          node.dataset.polarity = patch.hostPolarity === 'light' ? 'light' : 'dark';
        }
      }
    }
    for (const id of state.components.keys()) {
      if (seen.has(id)) continue;
      const node = root.querySelector(`[data-component-id="${CSS.escape(id)}"]`);
      if (node) node.classList.add('is-layout-hidden');
    }
    queueHitReport();
    // Visibility self-diagnosis (debug): reports exactly why each component would or
    // would not rasterize — hidden class, clip-path, computed opacity/display/rect.
    try {
      const rows = [];
      for (const [id] of state.components) {
        const node = root.querySelector(`[data-component-id="${CSS.escape(id)}"]`);
        if (!node) { rows.push({ id, dom: false }); continue; }
        const cs = getComputedStyle(node);
        const r = node.getBoundingClientRect();
        rows.push({
          id,
          hidden: node.classList.contains('is-layout-hidden'),
          clip: (node.style.clipPath || '').slice(0, 80),
          opacity: cs.opacity,
          display: cs.display,
          visibility: cs.visibility,
          rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)],
          transform: (node.style.transform || '').slice(0, 60),
        });
      }
      post({ kind: 'debug_visibility', rows });
    } catch { /* diagnostics must never break layout */ }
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
      case 'ink_deactivate':
        inkDeactivate(true);
        break;
      case 'layout_sync':
        handleLayoutSync(message.patches);
        break;
      case 'key': {
        // §3.4: daemon forwards swallowed-elsewhere keys (e.g. Esc over a hit
        // region). Current semantics: Esc cancels any in-progress component
        // interaction — for now a no-op hook point kept for the quiz overlay.
        break;
      }
      case 'theme':
        applyTheme(message.theme ?? message, { rerender: true });
        break;
      case 'request_hit_regions':
        sendHitRegions();
        break;
      case 'ping':
        post({ kind: 'pong', tsMs: tsMs() });
        break;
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
    const target = bridge();
    if (target && typeof target.addEventListener === 'function') {
      target.addEventListener('message', (event) => handleMessage(event.data));
    }
    window.addEventListener('resize', queueHitReport);
    new MutationObserver(queueHitReport).observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['style', 'class'],
    });
    installDemo();
    post({
      kind: 'host_ready',
      capabilities: ['quiz_card', 'chart', 'table', 'figure', 'math', 'mermaid', 'html_fragment'],
      coordinateSpace: 'physicalScreenPixels',
      tsMs: tsMs(),
    });
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(queueHitReport).catch(() => {});
    queueHitReport();
  }

  window.__inframeL1Host = {
    version: PROTOCOL_VERSION,
    render: renderIncoming,
    remove: removeComponent,
    clear: clearComponents,
    hitRegions: collectHitRegions,
    applyTheme,
  };

  start();
})();
