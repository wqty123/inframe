/**
 * Newtype Web MV3 adapter - service worker (Refs #374).
 *
 * Modules: MV3 service_worker with "type": "module".
 *  - answers content-script hello with the sender tabId;
 *  - validates tab-scoped snapshot/delta envelopes (epoch monotonicity);
 *  - optionally forwards frames over a loopback WebSocket bridge to the
 *    Newtype runtime (URL configured in chrome.storage.local under
 *    newtypeWebMv3BridgeUrl; no default endpoint);
 *  - routes runtime-issued applyText commands to the right tab and returns
 *    the content script acknowledgement upstream.
 *
 * The pure hub helpers are exported and exercised by Node unit tests; Chrome
 * listeners are installed only when the chrome API exists.
 */

export const WEB_MV3_EXTENSION_PROTOCOL = 'newtype.web-mv3';
export const WEB_MV3_EXTENSION_VERSION = 1;

/**
 * In-memory per-tab document generation tracker. It deliberately stores only
 * identity/epoch metadata (not page text) so the worker stays small.
 */
export function createWebMv3Hub() {
  const tabs = new Map();
  return {
    tabs,
    latest(tabId) {
      return tabs.get(tabId) || null;
    },
    remove(tabId) {
      return tabs.delete(tabId);
    },
    /**
     * Validate and record one content envelope. Returns { ok, reason }.
     * A snapshot with a new documentKey starts a new generation; a delta must
     * match the current documentKey and increase epoch strictly.
     */
    ingest(tabId, message) {
      if (!message || typeof message !== 'object' || Array.isArray(message)) {
        return { ok: false, reason: 'WEB_MV3_MALFORMED_MESSAGE' };
      }
      if (message.protocol !== WEB_MV3_EXTENSION_PROTOCOL || message.version !== WEB_MV3_EXTENSION_VERSION) {
        return { ok: false, reason: 'WEB_MV3_BAD_PROTOCOL' };
      }
      if (message.kind !== 'snapshot' && message.kind !== 'delta') {
        return { ok: false, reason: 'WEB_MV3_BAD_KIND' };
      }
      if (message.tabId !== tabId) {
        return { ok: false, reason: 'WEB_MV3_TAB_MISMATCH' };
      }
      if (typeof message.documentKey !== 'string' || message.documentKey.length === 0) {
        return { ok: false, reason: 'WEB_MV3_MISSING_DOCUMENT_KEY' };
      }
      if (!Number.isSafeInteger(message.epoch) || message.epoch < 0) {
        return { ok: false, reason: 'WEB_MV3_BAD_EPOCH' };
      }
      const prev = tabs.get(tabId) || null;
      if (message.kind === 'snapshot') {
        if (prev && prev.documentKey === message.documentKey && message.epoch <= prev.epoch) {
          return { ok: false, reason: 'WEB_MV3_STALE_EPOCH' };
        }
      } else {
        if (!prev) return { ok: false, reason: 'WEB_MV3_DELTA_WITHOUT_BASE' };
        if (prev.documentKey !== message.documentKey) return { ok: false, reason: 'WEB_MV3_DOCUMENT_MISMATCH' };
        if (message.epoch <= prev.epoch) return { ok: false, reason: 'WEB_MV3_STALE_EPOCH' };
      }
      tabs.set(tabId, {
        tabId,
        documentKey: message.documentKey,
        epoch: message.epoch,
        kind: message.kind,
        url: typeof message.url === 'string' ? message.url : (prev ? prev.url : ''),
        updatedAt: Date.now(),
      });
      return { ok: true };
    },
  };
}

/** True only for loopback ws:// bridge endpoints (no remote code/data sinks). */
export function isLoopbackBridgeUrl(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) return false;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'ws:') return false;
  const host = parsed.hostname.toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
}

/** Minimal shape check for an upstream runtime -> extension command envelope. */
export function isApplyTextCommand(value) {
  if (!value || typeof value !== 'object') return false;
  if (value.kind !== 'applyText') return false;
  if (value.protocol !== WEB_MV3_EXTENSION_PROTOCOL || value.version !== WEB_MV3_EXTENSION_VERSION) return false;
  if (typeof value.requestId !== 'string' || value.requestId.length === 0) return false;
  if (!Number.isSafeInteger(value.tabId)) return false;
  if (typeof value.documentKey !== 'string' || value.documentKey.length === 0) return false;
  if (!Number.isSafeInteger(value.epoch)) return false;
  if (typeof value.ref !== 'string' || typeof value.selector !== 'string') return false;
  if (typeof value.expectedText !== 'string' || typeof value.text !== 'string') return false;
  return true;
}

// ---- Chrome wiring (skipped when imported by Node tests) ----

const hasChrome = typeof chrome !== 'undefined' && chrome && chrome.runtime && chrome.runtime.id;
let hub = null;
let bridgeSocket = null;
let bridgeUrl = null;
let reconnectTimer = null;

function chromeStorageGet(keys) {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get(keys, (value) => resolve(value || {}));
    } catch {
      resolve({});
    }
  });
}

function sendUpstream(payload) {
  if (!bridgeSocket || bridgeSocket.readyState !== 1) return false;
  try {
    bridgeSocket.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

function connectBridge(url) {
  if (!isLoopbackBridgeUrl(url)) return;
  if (bridgeSocket && bridgeSocket.readyState <= 1) return;
  bridgeUrl = url;
  try {
    bridgeSocket = new WebSocket(url);
  } catch {
    bridgeSocket = null;
    return;
  }
  bridgeSocket.addEventListener('open', () => {
    bridgeSocket.send(JSON.stringify({ type: 'newtype-web-mv3:hello', protocol: WEB_MV3_EXTENSION_PROTOCOL, version: WEB_MV3_EXTENSION_VERSION }));
  });
  bridgeSocket.addEventListener('message', (event) => {
    let frame;
    try { frame = JSON.parse(String(event.data)); } catch { return; }
    const command = frame && frame.type === 'newtype-web-mv3:command' ? frame.command : frame;
    if (!isApplyTextCommand(command)) return;
    try {
      chrome.tabs.sendMessage(command.tabId, { type: 'newtype-web-mv3:command', command }, (result) => {
        if (chrome.runtime.lastError) return;
        if (result && result.result) {
          sendUpstream({ type: 'newtype-web-mv3:commandResult', result: result.result });
        }
      });
    } catch { /* tab vanished */ }
  });
  bridgeSocket.addEventListener('close', () => {
    bridgeSocket = null;
    if (reconnectTimer !== null) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => { if (bridgeUrl) connectBridge(bridgeUrl); }, 3000);
  });
  bridgeSocket.addEventListener('error', () => { try { bridgeSocket.close(); } catch { /* ignore */ } });
}

function installChromeWiring() {
  if (!hasChrome || hub !== null) return;
  hub = createWebMv3Hub();

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || typeof message.type !== 'string') return undefined;
    if (message.type === 'newtype-web-mv3:hello') {
      const tabId = sender && sender.tab && Number.isInteger(sender.tab.id) ? sender.tab.id : 0;
      sendResponse({ ok: true, tabId, protocol: WEB_MV3_EXTENSION_PROTOCOL, version: WEB_MV3_EXTENSION_VERSION });
      return undefined;
    }
    if (message.type === 'newtype-web-mv3:data') {
      const tabId = sender && sender.tab && Number.isInteger(sender.tab.id) ? sender.tab.id : 0;
      const result = hub.ingest(tabId, message.message);
      if (result.ok) sendUpstream({ type: 'newtype-web-mv3:data', message: message.message });
      sendResponse(result);
      return undefined;
    }
    if (message.type === 'newtype-web-mv3:commandResult') {
      sendUpstream({ type: 'newtype-web-mv3:commandResult', result: message.result });
      sendResponse({ ok: true });
      return undefined;
    }
    return undefined;
  });

  chrome.runtime.onMessageExternal &&
    chrome.runtime.onMessageExternal.addListener((message, _sender, sendResponse) => {
      if (message && message.type === 'newtype-web-mv3:status') {
        sendResponse({ ok: true, documents: [...hub.tabs.values()], bridgeConfigured: Boolean(bridgeUrl) });
      }
      return undefined;
    });

  if (chrome.tabs && chrome.tabs.onRemoved) {
    chrome.tabs.onRemoved.addListener((tabId) => { hub.remove(tabId); });
  }

  chromeStorageGet(['newtypeWebMv3BridgeUrl']).then((stored) => {
    if (isLoopbackBridgeUrl(stored.newtypeWebMv3BridgeUrl)) connectBridge(stored.newtypeWebMv3BridgeUrl);
  });
}

if (hasChrome) installChromeWiring();
