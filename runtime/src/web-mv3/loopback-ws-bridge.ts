/**
 * #374: runtime-side production loopback WebSocket listener for web-mv3.
 *
 * The extension service worker's bridge is opt-in and has no default endpoint.
 * This module supplies the missing runtime listener: an OSS-first `ws` server
 * that only accepts loopback bind hosts/remote addresses and loopback or
 * extension origins, then feeds validated hello/data frames into WebMv3Bridge
 * and correlates runtime applyText commands with commandResult frames.
 *
 * It adds no top-level MCP primitive; it is a standalone seam to be exported from
 * the web-mv3 index by the next integration change.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import type { NodeTargetRef } from '../living-node.js';
import { isStrictIPv4LoopbackHost, isStrictLoopbackHost } from '../bridge.js';
import { WebMv3Bridge, WebMv3BridgeError, type WebMv3BridgeUpdate } from './bridge.js';
import {
  WebMv3ProtocolError,
  WEB_MV3_PROTOCOL,
  WEB_MV3_PROTOCOL_VERSION,
  validateWebTextInjectionResult,
  type WebTextInjectionResult,
} from './protocol.js';
import type { WebNodeProjectionLayout } from './structure.js';

export const WEB_MV3_LOOPBACK_BRIDGE_PROTOCOL = 'newtype.web-mv3.loopback-bridge.v1' as const;
export const WEB_MV3_LOOPBACK_DEFAULT_HOST = '127.0.0.1' as const;
export const WEB_MV3_LOOPBACK_DEFAULT_PATH = '/bridge' as const;
export const WEB_MV3_LOOPBACK_DEFAULT_COMMAND_TIMEOUT_MS = 5000;

export type WebMv3LoopbackBridgeErrorCode =
  | 'WEB_MV3_LOOPBACK_INVALID_HOST'
  | 'WEB_MV3_LOOPBACK_INVALID_PORT'
  | 'WEB_MV3_LOOPBACK_INVALID_PATH'
  | 'WEB_MV3_LOOPBACK_BAD_ADDRESS'
  | 'WEB_MV3_LOOPBACK_BAD_ORIGIN'
  | 'WEB_MV3_LOOPBACK_BAD_HOST_HEADER'
  | 'WEB_MV3_LOOPBACK_NOT_STARTED'
  | 'WEB_MV3_LOOPBACK_NO_PEER'
  | 'WEB_MV3_LOOPBACK_HELLO_REQUIRED'
  | 'WEB_MV3_LOOPBACK_BAD_HELLO'
  | 'WEB_MV3_LOOPBACK_INVALID_JSON'
  | 'WEB_MV3_LOOPBACK_INVALID_FRAME'
  | 'WEB_MV3_LOOPBACK_PEER_CLOSED'
  | 'WEB_MV3_LOOPBACK_COMMAND_TIMEOUT'
  | 'WEB_MV3_LOOPBACK_STOPPED';

export class WebMv3LoopbackBridgeError extends Error {
  readonly code: WebMv3LoopbackBridgeErrorCode;
  constructor(code: WebMv3LoopbackBridgeErrorCode, message: string) {
    super(code + ': ' + message);
    this.name = 'WebMv3LoopbackBridgeError';
    this.code = code;
  }
}

export interface WebMv3LoopbackHello {
  readonly type: 'newtype-web-mv3:hello';
  readonly protocol: typeof WEB_MV3_PROTOCOL;
  readonly version: typeof WEB_MV3_PROTOCOL_VERSION;
}

export interface WebMv3LoopbackBridgeOptions {
  readonly layout: WebNodeProjectionLayout;
  /** Strict loopback bind host: dotted 127.0.0.0/8, localhost, or ::1. Default 127.0.0.1. */
  readonly host?: string;
  /** 0 requests an ephemeral port. */
  readonly port?: number;
  readonly path?: string;
  readonly maxPayloadBytes?: number;
  readonly commandTimeoutMs?: number;
  readonly onUpdate?: (update: WebMv3BridgeUpdate) => void;
  readonly onError?: (error: Error) => void;
}

export interface WebMv3LoopbackBridgeAddress {
  readonly host: string;
  readonly port: number;
  readonly url: string;
}

export interface WebMv3LoopbackBridgeStats {
  readonly listening: boolean;
  readonly host: string | null;
  readonly port: number | null;
  readonly url: string | null;
  readonly activeConnections: number;
  readonly acceptedConnections: number;
  readonly rejectedUpgrades: number;
  readonly helloCount: number;
  readonly snapshotCount: number;
  readonly deltaCount: number;
  readonly rejectedFrameCount: number;
  readonly commandCount: number;
  readonly commandResultCount: number;
  readonly pendingCommands: number;
  readonly revision: number;
  readonly lastHello: WebMv3LoopbackHello | null;
  readonly lastError: string | null;
}

export interface WebMv3ApplyTextOptions { readonly timeoutMs?: number; }

export interface WebMv3LoopbackBridge {
  readonly bridge: WebMv3Bridge;
  readonly listening: boolean;
  start(): Promise<WebMv3LoopbackBridgeAddress>;
  stop(): Promise<void>;
  /** Send an epoch-guarded applyText command to the peer that supplied the snapshot and await its commandResult. */
  applyText(target: NodeTargetRef, text: string, options?: WebMv3ApplyTextOptions): Promise<WebTextInjectionResult>;
  stats(): WebMv3LoopbackBridgeStats;
}

interface PeerState {
  readonly id: number;
  readonly socket: WebSocket;
  readonly remoteAddress: string;
  hello: WebMv3LoopbackHello | null;
  helloTimer: ReturnType<typeof setTimeout> | null;
}

interface PendingCommand {
  readonly requestId: string;
  readonly peer: PeerState;
  readonly resolve: (value: WebTextInjectionResult) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

function stripBrackets(value: string): string {
  return value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value;
}

/** Normalize and validate a bind host; rejects 0.0.0.0 and any non-loopback name. */
export function normalizeStrictLoopbackBindHost(host: string): string {
  if (typeof host !== 'string') throw new WebMv3LoopbackBridgeError('WEB_MV3_LOOPBACK_INVALID_HOST', 'host must be a string');
  const normalized = stripBrackets(host.trim().toLowerCase());
  if (normalized.length === 0 || normalized.length > 255 || !isStrictLoopbackHost(normalized)) {
    throw new WebMv3LoopbackBridgeError('WEB_MV3_LOOPBACK_INVALID_HOST', 'refusing non-loopback bind host ' + JSON.stringify(host));
  }
  return normalized;
}

function isLoopbackIPv6Literal(value: string): boolean {
  try {
    // URL host serialization canonicalizes expanded IPv6 forms to [::1].
    return new URL('http://[' + value + ']:1').hostname === '[::1]';
  } catch { return false; }
}

function isLoopbackIPv4MappedIPv6(value: string): boolean {
  if (!value.startsWith('::ffff:')) return false;
  const rest = value.slice(7);
  if (rest.includes('.')) return isStrictIPv4LoopbackHost(rest);
  try {
    const host = new URL('http://[' + value + ']:1').hostname; // [::ffff:7f00:1]
    const match = /^\[::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/.exec(host);
    if (!match) return false;
    const high = parseInt(match[1]!, 16);
    return (high >> 8) === 0x7f;
  } catch { return false; }
}

/**
 * Validate the peer address from the accepted socket. Accepts exactly dotted
 * IPv4 127.0.0.0/8, ::1 (canonical or expanded), and IPv4-mapped ::ffff:127/8.
 * Never prefix-matches hostnames or trusts forwarded headers.
 */
export function isStrictLoopbackPeerAddress(address: string | null | undefined): boolean {
  if (typeof address !== 'string') return false;
  const value = stripBrackets(address.trim().toLowerCase());
  if (value.length === 0) return false;
  if (value.includes('.')) return isStrictIPv4LoopbackHost(value) || isLoopbackIPv4MappedIPv6(value);
  if (value === '::1') return true;
  if (value.startsWith('::ffff:')) return isLoopbackIPv4MappedIPv6(value);
  return isLoopbackIPv6Literal(value);
}

/** Host header must be a loopback authority; rejects DNS-rebinding host names. */
export function isStrictLoopbackHostHeader(hostHeader: string | undefined | null): boolean {
  if (typeof hostHeader !== 'string' || hostHeader.length === 0 || hostHeader.length > 512) return false;
  try {
    const parsed = new URL('http://' + hostHeader);
    if (parsed.username || parsed.password) return false;
    return isStrictLoopbackHost(parsed.hostname);
  } catch { return false; }
}

/**
 * Browser Origin gate: absent Origin (CLI/service-worker transport) is allowed;
 * extension origins are allowed for the extension service worker; all http(s)
 * origins must be loopback. A malicious web page Origin is rejected.
 */
export function isAllowedWebMv3BridgeOrigin(origin: string | undefined | null): boolean {
  if (origin === undefined || origin === null || origin === '') return true;
  if (typeof origin !== 'string' || origin.length > 512) return false;
  const lower = origin.trim().toLowerCase();
  if (lower.startsWith('chrome-extension://') || lower.startsWith('moz-extension://')) return true;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return isStrictLoopbackHost(parsed.hostname);
  } catch { return false; }
}

function formatWsUrl(host: string, port: number, path: string): string {
  const authority = host.includes(':') ? '[' + host + ']' : host;
  return 'ws://' + authority + ':' + port + path;
}

function rawDataToString(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

function toErrorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function rejectUpgrade(socket: Socket, status: number, reason: string): void {
  try { socket.write('HTTP/1.1 ' + status + ' ' + reason + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); } catch { /* socket already gone */ }
  try { socket.destroy(); } catch { /* ignore */ }
}

/**
 * Create a production loopback WS listener for web-mv3. Nothing is bound until
 * start(); stop() closes peers, rejects pending commands and releases the port.
 */
export function createWebMv3LoopbackBridge(options: WebMv3LoopbackBridgeOptions): WebMv3LoopbackBridge {
  if (!options || typeof options !== 'object' || !options.layout) throw new TypeError('web-mv3 loopback bridge options.layout is required');
  const host = normalizeStrictLoopbackBindHost(options.host ?? WEB_MV3_LOOPBACK_DEFAULT_HOST);
  const port = options.port ?? 0;
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new WebMv3LoopbackBridgeError('WEB_MV3_LOOPBACK_INVALID_PORT', 'port must be an integer in [0, 65535]');
  const path = options.path ?? WEB_MV3_LOOPBACK_DEFAULT_PATH;
  if (typeof path !== 'string' || !path.startsWith('/') || path.includes('?') || path.includes('#')) throw new WebMv3LoopbackBridgeError('WEB_MV3_LOOPBACK_INVALID_PATH', 'path must be an absolute WebSocket path without query/hash');
  const commandTimeoutMs = options.commandTimeoutMs ?? WEB_MV3_LOOPBACK_DEFAULT_COMMAND_TIMEOUT_MS;
  if (!Number.isFinite(commandTimeoutMs) || commandTimeoutMs <= 0) throw new RangeError('commandTimeoutMs must be positive');

  const bridge = new WebMv3Bridge({ layout: options.layout, onUpdate: (update) => { try { options.onUpdate?.(update); } catch { /* observers must not break transport */ } } });
  let server: ReturnType<typeof createServer> | null = null;
  let wss: WebSocketServer | null = null;
  let hostBound: string | null = null;
  let portBound: number | null = null;
  let url: string | null = null;
  let started = false;
  let stopping = false;
  let acceptingUpgrade = false;
  let peerSequence = 0;
  let lastDataPeer: PeerState | null = null;
  let lastHello: WebMv3LoopbackHello | null = null;
  let lastError: string | null = null;
  let acceptedConnections = 0;
  let rejectedUpgrades = 0;
  let helloCount = 0;
  let snapshotCount = 0;
  let deltaCount = 0;
  let rejectedFrameCount = 0;
  let commandCount = 0;
  let commandResultCount = 0;
  const peers = new Set<PeerState>();
  const pending = new Map<string, PendingCommand>();

  const reportError = (error: Error): void => { lastError = toErrorText(error); try { options.onError?.(error); } catch { /* ignore */ } };
  const rejectFrame = (peer: PeerState, code: string, message: string): void => {
    rejectedFrameCount += 1;
    const error = new WebMv3LoopbackBridgeError('WEB_MV3_LOOPBACK_INVALID_FRAME', code + ': ' + message);
    reportError(error);
    try { peer.socket.send(JSON.stringify({ type: 'newtype-web-mv3:error', code, message })); } catch { /* peer gone */ }
  };
  const closePeer = (peer: PeerState, code = 1008, reason = 'protocol error'): void => {
    try { peer.socket.close(code, reason); } catch { /* ignore */ }
  };
  const rejectPending = (peer: PeerState | null, error: Error): void => {
    for (const [requestId, entry] of pending) {
      if (peer !== null && entry.peer !== peer) continue;
      clearTimeout(entry.timer);
      pending.delete(requestId);
      entry.reject(error);
    }
  };
  const onPeerClosed = (peer: PeerState): void => {
    if (peer.helloTimer !== null) { clearTimeout(peer.helloTimer); peer.helloTimer = null; }
    peers.delete(peer);
    if (lastDataPeer === peer) lastDataPeer = null;
    rejectPending(peer, new WebMv3LoopbackBridgeError('WEB_MV3_LOOPBACK_PEER_CLOSED', 'bridge peer closed before commandResult'));
  };

  const handleData = (peer: PeerState, message: Record<string, unknown>): void => {
    try {
      const update = bridge.ingest(message.message);
      if (update.source === 'snapshot') snapshotCount += 1; else deltaCount += 1;
      lastDataPeer = peer;
    } catch (error) {
      rejectFrame(peer, error instanceof WebMv3ProtocolError ? error.code : 'WEB_MV3_LOOPBACK_DATA_REJECTED', toErrorText(error));
    }
  };

  const handleCommandResult = (peer: PeerState, message: Record<string, unknown>): void => {
    let result: WebTextInjectionResult;
    try { result = validateWebTextInjectionResult(message.result); } catch (error) {
      rejectFrame(peer, 'WEB_MV3_LOOPBACK_BAD_COMMAND_RESULT', toErrorText(error));
      return;
    }
    commandResultCount += 1;
    const entry = pending.get(result.requestId);
    if (!entry || entry.peer !== peer) return;
    clearTimeout(entry.timer);
    pending.delete(result.requestId);
    entry.resolve(result);
  };

  const handleMessage = (peer: PeerState, data: RawData, isBinary: boolean): void => {
    if (isBinary) { rejectFrame(peer, 'WEB_MV3_LOOPBACK_BINARY_FRAME', 'binary frames are not supported'); closePeer(peer, 1003, 'text frames only'); return; }
    let frame: unknown;
    try { frame = JSON.parse(rawDataToString(data)); } catch {
      rejectedFrameCount += 1; reportError(new WebMv3LoopbackBridgeError('WEB_MV3_LOOPBACK_INVALID_JSON', 'invalid JSON frame'));
      closePeer(peer, 1007, 'invalid JSON'); return;
    }
    if (!frame || typeof frame !== 'object' || Array.isArray(frame)) { rejectFrame(peer, 'WEB_MV3_LOOPBACK_INVALID_FRAME', 'frame must be an object'); closePeer(peer); return; }
    const message = frame as Record<string, unknown>;
    if (peer.hello === null) {
      if (message.type !== 'newtype-web-mv3:hello') { rejectFrame(peer, 'WEB_MV3_LOOPBACK_HELLO_REQUIRED', 'hello frame must precede data frames'); closePeer(peer); return; }
      if (message.protocol !== WEB_MV3_PROTOCOL || message.version !== WEB_MV3_PROTOCOL_VERSION) { rejectFrame(peer, 'WEB_MV3_LOOPBACK_BAD_HELLO', 'unsupported hello protocol/version'); closePeer(peer); return; }
      if (peer.helloTimer !== null) { clearTimeout(peer.helloTimer); peer.helloTimer = null; }
      const hello: WebMv3LoopbackHello = { type: 'newtype-web-mv3:hello', protocol: WEB_MV3_PROTOCOL, version: WEB_MV3_PROTOCOL_VERSION };
      peer.hello = hello; lastHello = hello; helloCount += 1;
      try { peer.socket.send(JSON.stringify({ type: 'newtype-web-mv3:helloAck', protocol: WEB_MV3_PROTOCOL, version: WEB_MV3_PROTOCOL_VERSION })); } catch { /* ignore */ }
      return;
    }
    if (message.type === 'newtype-web-mv3:data') { handleData(peer, message); return; }
    if (message.type === 'newtype-web-mv3:commandResult') { handleCommandResult(peer, message); return; }
    if (message.type === 'newtype-web-mv3:hello') { return; }
    rejectFrame(peer, 'WEB_MV3_LOOPBACK_UNKNOWN_FRAME', 'unsupported bridge frame type');
  };

  const handleUpgrade = (req: IncomingMessage, socket: Socket, head: Buffer): void => {
    if (!acceptingUpgrade || stopped()) { rejectUpgrade(socket, 503, 'Service Unavailable'); return; }
    const remote = req.socket.remoteAddress;
    if (!isStrictLoopbackPeerAddress(remote)) { rejectedUpgrades += 1; reportError(new WebMv3LoopbackBridgeError('WEB_MV3_LOOPBACK_BAD_ADDRESS', 'refusing non-loopback peer ' + JSON.stringify(remote))); rejectUpgrade(socket, 403, 'Forbidden'); return; }
    const hostHeader = typeof req.headers.host === 'string' ? req.headers.host : undefined;
    if (!isStrictLoopbackHostHeader(hostHeader)) { rejectedUpgrades += 1; reportError(new WebMv3LoopbackBridgeError('WEB_MV3_LOOPBACK_BAD_HOST_HEADER', 'refusing non-loopback Host')); rejectUpgrade(socket, 403, 'Forbidden'); return; }
    const origin = Array.isArray(req.headers.origin) ? req.headers.origin[0] : req.headers.origin;
    if (!isAllowedWebMv3BridgeOrigin(origin)) { rejectedUpgrades += 1; reportError(new WebMv3LoopbackBridgeError('WEB_MV3_LOOPBACK_BAD_ORIGIN', 'refusing non-loopback origin ' + JSON.stringify(origin))); rejectUpgrade(socket, 403, 'Forbidden'); return; }
    let requestPath = '';
    try { requestPath = new URL(req.url ?? '/', 'ws://127.0.0.1').pathname; } catch { requestPath = ''; }
    if (requestPath !== path) { rejectedUpgrades += 1; rejectUpgrade(socket, 404, 'Not Found'); return; }
    wss!.handleUpgrade(req, socket, head, (ws: WebSocket) => { onConnection(ws, req); });
  };

  const onConnection = (ws: WebSocket, req: IncomingMessage): void => {
    acceptedConnections += 1;
    const peer: PeerState = { id: ++peerSequence, socket: ws, remoteAddress: req.socket.remoteAddress ?? '', hello: null, helloTimer: null };
    peers.add(peer);
    peer.helloTimer = setTimeout(() => { if (peer.hello === null) closePeer(peer, 1008, 'hello required'); }, 5000);
    peer.helloTimer.unref?.();
    ws.on('message', (data: RawData, isBinary: boolean) => { try { handleMessage(peer, data, isBinary); } catch (error) { reportError(error instanceof Error ? error : new Error(String(error))); rejectPending(peer, error instanceof Error ? error : new WebMv3LoopbackBridgeError('WEB_MV3_LOOPBACK_INVALID_FRAME', 'unexpected framing error')); closePeer(peer, 1011, 'internal error'); } });
    ws.on('close', () => onPeerClosed(peer));
    ws.on('error', (error: Error) => { reportError(error); });
  };

  function stopped(): boolean { return !started || stopping; }

  const closeServer = (): Promise<void> => new Promise((resolveClose) => {
    const s = server;
    if (!s || !s.listening) { resolveClose(); return; }
    let finished = false;
    const done = (): void => { if (finished) return; finished = true; clearTimeout(fallback); resolveClose(); };
    const fallback = setTimeout(() => { try { s.closeAllConnections?.(); } catch { /* ignore */ } done(); }, 1500);
    fallback.unref?.();
    s.close(() => done());
    for (const peer of peers) { try { peer.socket.close(1001, 'bridge stopped'); } catch { /* ignore */ } }
    setImmediate(() => { for (const peer of peers) { try { peer.socket.terminate(); } catch { /* ignore */ } } });
  });

  return {
    bridge,
    get listening(): boolean { return hostBound !== null && server !== null && server.listening; },
    start(): Promise<WebMv3LoopbackBridgeAddress> {
      if (started) { if (hostBound !== null && portBound !== null) return Promise.resolve({ host: hostBound, port: portBound, url: url! }); return Promise.reject(new WebMv3LoopbackBridgeError('WEB_MV3_LOOPBACK_NOT_STARTED', 'bridge start already in progress')); }
      started = true; acceptingUpgrade = true;
      const httpServer = createServer((req: IncomingMessage, res: ServerResponse) => {
        res.writeHead(426, { 'content-type': 'text/plain; charset=utf-8', 'connection': 'close' });
        res.end('WebSocket upgrade required');
      });
      const wsServer = new WebSocketServer({ noServer: true, maxPayload: options.maxPayloadBytes ?? 64 * 1024 * 1024 });
      httpServer.on('upgrade', handleUpgrade);
      httpServer.on('clientError', (_err, socket) => { try { socket.destroy(); } catch { /* ignore */ } });
      httpServer.on('error', (error) => { reportError(error); });
      wsServer.on('error', (error) => { reportError(error); });
      server = httpServer; wss = wsServer;
      return new Promise<WebMv3LoopbackBridgeAddress>((resolveStart, rejectStart) => {
        const onError = (error: Error): void => { started = false; acceptingUpgrade = false; server = null; wss = null; try { httpServer.close(); } catch { /* ignore */ } rejectStart(error); };
        httpServer.once('error', onError);
        httpServer.listen(port, host, () => {
          httpServer.removeListener('error', onError);
          const address = httpServer.address();
          if (!address || typeof address === 'string' || !isStrictLoopbackPeerAddress(address.address)) {
            started = false; acceptingUpgrade = false; try { httpServer.close(); } catch { /* ignore */ } rejectStart(new WebMv3LoopbackBridgeError('WEB_MV3_LOOPBACK_BAD_ADDRESS', 'bind resolved to non-loopback address')); return;
          }
          hostBound = address.address; portBound = address.port; url = formatWsUrl(hostBound, address.port, path);
          resolveStart({ host: hostBound, port: address.port, url });
        });
      });
    },
    async stop(): Promise<void> {
      if (stopping) return;
      stopping = true; acceptingUpgrade = false;
      started = false;
      rejectPending(null, new WebMv3LoopbackBridgeError('WEB_MV3_LOOPBACK_STOPPED', 'loopback bridge stopped before commandResult'));
      await closeServer();
      try { wss?.close(); } catch { /* ignore */ }
      for (const peer of peers) { try { peer.socket.terminate(); } catch { /* ignore */ } }
      peers.clear();
      server = null; wss = null; hostBound = null; portBound = null; url = null; lastDataPeer = null;
      stopping = false;
    },
    async applyText(target: NodeTargetRef, text: string, applyOptions?: WebMv3ApplyTextOptions): Promise<WebTextInjectionResult> {
      if (!started || hostBound === null) throw new WebMv3LoopbackBridgeError('WEB_MV3_LOOPBACK_NOT_STARTED', 'start the loopback bridge before applyText');
      const peer = lastDataPeer;
      if (!peer || !peers.has(peer) || peer.socket.readyState !== WebSocket.OPEN) throw new WebMv3LoopbackBridgeError('WEB_MV3_LOOPBACK_NO_PEER', 'no connected peer has supplied the current snapshot');
      const command = bridge.planTextInjection(target, text);
      if (pending.has(command.requestId)) throw new Error('duplicate pending requestId ' + command.requestId);
      const timeout = applyOptions?.timeoutMs ?? commandTimeoutMs;
      if (!Number.isFinite(timeout) || timeout <= 0) throw new RangeError('applyText timeoutMs must be positive');
      const resultPromise = new Promise<WebTextInjectionResult>((resolveCommand, rejectCommand) => {
        const timer = setTimeout(() => { pending.delete(command.requestId); rejectCommand(new WebMv3LoopbackBridgeError('WEB_MV3_LOOPBACK_COMMAND_TIMEOUT', 'timed out waiting for commandResult ' + command.requestId)); }, timeout);
        timer.unref?.();
        pending.set(command.requestId, { requestId: command.requestId, peer, resolve: resolveCommand, reject: rejectCommand, timer });
      });
      commandCount += 1;
      try { peer.socket.send(JSON.stringify({ type: 'newtype-web-mv3:command', command })); } catch (error) {
        const entry = pending.get(command.requestId);
        if (entry) { clearTimeout(entry.timer); pending.delete(command.requestId); entry.reject(error instanceof Error ? error : new Error(String(error))); }
      }
      return resultPromise;
    },
    stats(): WebMv3LoopbackBridgeStats {
      return { listening: hostBound !== null && server !== null && server.listening, host: hostBound, port: portBound, url, activeConnections: peers.size, acceptedConnections, rejectedUpgrades, helloCount, snapshotCount, deltaCount, rejectedFrameCount, commandCount, commandResultCount, pendingCommands: pending.size, revision: bridge.revision, lastHello, lastError };
    },
  };
}

export const createWebMv3LoopbackServer = createWebMv3LoopbackBridge;
