/**
 * #374: instant stale-overlay cleanup for the Web MV3 content runtime.
 *
 * A small, DOM-oriented recovery controller: while an overlay is transient,
 * scroll, window blur, visibilitychange, resize, history/navigation context
 * switches and URL changes synchronously remove any marked stale overlay.
 * Every clear is siteless (no rAF, timer, or microtask) and records exact
 * event-to-removal evidence so a stale pill cannot survive the event turn.
 *
 * The browser content script imports the compiled mirror at
 * extensions/web-mv3/stale-cleanup.js; the two copies are compared by tests.
 */
export const STALE_OVERLAY_ATTRIBUTE = 'data-newtype-web-mv3-overlay';
export const STALE_OVERLAY_SELECTOR = '[' + STALE_OVERLAY_ATTRIBUTE + ']';
function defaultNow() {
    if (typeof performance !== 'undefined' && typeof performance.now === 'function')
        return performance.now();
    return Date.now();
}
/** Synchronously remove transient overlay nodes and record exact clear timing. */
export function clearStaleOverlays(documentRef, selector = STALE_OVERLAY_SELECTOR) {
    let removed = 0;
    let matches;
    try {
        matches = documentRef.querySelectorAll(selector);
    }
    catch {
        return 0;
    }
    const nodes = [];
    for (let i = 0; i < (matches.length || 0); i += 1)
        nodes.push(matches[i]);
    for (const node of nodes) {
        if (!node || typeof node !== 'object')
            continue;
        const element = node;
        try {
            if (typeof element.remove === 'function')
                element.remove();
            else if (element.parentNode && typeof element.parentNode.removeChild === 'function')
                element.parentNode.removeChild(element);
            else
                continue;
            removed += 1;
        }
        catch { /* transient overlay cleanup is best effort and must not break input */ }
    }
    return removed;
}
/**
 * Create a synchronous stale-overlay cleanup controller for a web-mv3 content
 * runtime. Scroll uses capture because scroll does not bubble; blur, visibility,
 * resize, history/navigation context switches all call clear immediately.
 */
export function createStaleOverlayCleanup(options) {
    if (!options || !options.window || !options.document)
        throw new TypeError('createStaleOverlayCleanup needs window and document');
    const win = options.window;
    const doc = options.document;
    const selector = typeof options.selector === 'string' && options.selector.length > 0 ? options.selector : STALE_OVERLAY_SELECTOR;
    const now = typeof options.now === 'function' ? options.now : defaultNow;
    let started = false;
    let lastClear = null;
    let clearCount = 0;
    let totalCleared = 0;
    let sequence = 0;
    let navigationTarget = null;
    const clear = (reason = 'manual') => {
        const startedAt = now();
        const cleared = clearStaleOverlays(doc, selector);
        const finishedAt = now();
        sequence += 1;
        clearCount += 1;
        totalCleared += cleared;
        let visibilityState = null;
        try {
            visibilityState = typeof doc.visibilityState === 'string' ? doc.visibilityState : null;
        }
        catch { /* ignore */ }
        const evidence = {
            reason, cleared, startedAt, finishedAt,
            elapsedMs: Math.max(0, finishedAt - startedAt),
            sequence, visibilityState,
        };
        lastClear = evidence;
        try {
            if (typeof options.onClear === 'function')
                options.onClear(evidence);
        }
        catch { /* never break the event path */ }
        return evidence;
    };
    const onScroll = () => { clear('scroll'); };
    const onBlur = () => { clear('blur'); };
    const onVisibility = () => { clear('visibilitychange'); };
    const onResize = () => { clear('resize'); };
    const onContext = () => { clear('context-switch'); };
    const start = () => {
        if (started)
            return;
        started = true;
        win.addEventListener('scroll', onScroll, { passive: true, capture: true });
        win.addEventListener('blur', onBlur);
        win.addEventListener('resize', onResize, { passive: true });
        win.addEventListener('popstate', onContext);
        win.addEventListener('hashchange', onContext);
        win.addEventListener('pagehide', onContext);
        doc.addEventListener('visibilitychange', onVisibility);
        const navigation = win.navigation;
        if (navigation && typeof navigation.addEventListener === 'function') {
            navigationTarget = navigation;
            navigation.addEventListener('navigate', onContext);
        }
    };
    const stop = () => {
        if (!started)
            return;
        clear('teardown');
        started = false;
        win.removeEventListener('scroll', onScroll, { passive: true, capture: true });
        win.removeEventListener('blur', onBlur);
        win.removeEventListener('resize', onResize, { passive: true });
        win.removeEventListener('popstate', onContext);
        win.removeEventListener('hashchange', onContext);
        win.removeEventListener('pagehide', onContext);
        doc.removeEventListener('visibilitychange', onVisibility);
        if (navigationTarget && typeof navigationTarget.removeEventListener === 'function') {
            navigationTarget.removeEventListener('navigate', onContext);
        }
        navigationTarget = null;
    };
    return {
        start, stop, clear,
        get started() { return started; },
        get lastClear() { return lastClear; },
        get clearCount() { return clearCount; },
        get totalCleared() { return totalCleared; },
    };
}
