import { applyLegacyEnvAliases } from './env-compat.js';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { z } from 'zod';
import type { PermissionMode } from './types.js';

/** Round70: versioned local settings file written atomically by the loopback settings page. */
export const NEWTYPE_SETTINGS_VERSION = 1;
export const NEWTYPE_SETTINGS_FILE_NAME = 'settings.json';
export const DEFAULT_NEWTYPE_HTTP_PORT = 39271;

/** Environment variables remain startup defaults or explicit overrides (existing scripts keep working). */
export const NEWTYPE_SETTINGS_ENV_KEYS = {
  gazeEnabled: 'NEWTYPE_GAZE',
  gazeSidecarEnabled: 'NEWTYPE_GAZE_SIDECAR',
  reflexInkEnabled: 'NEWTYPE_REFLEX_INK',
  ambientTyping: 'NEWTYPE_AMBIENT_TYPING',
  ambientMouse: 'NEWTYPE_AMBIENT_MOUSE',
  ambientClick: 'NEWTYPE_AMBIENT_CLICK',
  overlayCaptureVisible: 'NEWTYPE_OVERLAY_CAPTURE_VISIBLE',
  permissionMode: 'NEWTYPE_PERMISSION_MODE',
  httpPort: 'NEWTYPE_MCP_PORT',
  webMv3BridgeUrl: 'NEWTYPE_WEB_MV3_BRIDGE_URL',
  spatialInkEditFocusProxy: 'NEWTYPE_TSF_FOCUS_PROXY',
} as const;

export const NEWTYPE_SETTINGS_KEYS = [
  'gazeEnabled',
  'gazeSidecarEnabled',
  'reflexInkEnabled',
  'ambientTyping',
  'ambientMouse',
  'ambientClick',
  'overlayCaptureVisible',
  'permissionMode',
  'webMv3BridgeUrl',
  'spatialInkEditFocusProxy',
] as const;

export type NewtypeSettingKey = typeof NEWTYPE_SETTINGS_KEYS[number];
export type NewtypePermissionMode = PermissionMode;
export type NewtypeSettingsEnvPriority = 'override' | 'default';

/** Non-enumerable marker used to carry an explicit CLI lock without mutating the real env. */
const CLI_PERMISSION_LOCK_KEY = Symbol.for('newtype.settings.cliPermissionMode');
const PERMISSION_MODE_VALUES = ['read_only', 'confirm_writes', 'full_access'] as const;

export function markCliPermissionModeEnv(
  env: NodeJS.ProcessEnv,
  cliPermissionMode: string,
): NodeJS.ProcessEnv {
  if (!(PERMISSION_MODE_VALUES as readonly string[]).includes(cliPermissionMode)) {
    throw new RangeError(`invalid permission mode: ${cliPermissionMode}`);
  }
  const copy: NodeJS.ProcessEnv = { ...env, NEWTYPE_PERMISSION_MODE: cliPermissionMode };
  Object.defineProperty(copy, CLI_PERMISSION_LOCK_KEY, { value: cliPermissionMode, enumerable: false });
  return copy;
}

function cliPermissionLockFromEnv(env: NodeJS.ProcessEnv): NewtypePermissionMode | undefined {
  const value = (env as unknown as Record<symbol, unknown>)[CLI_PERMISSION_LOCK_KEY];
  return typeof value === 'string' && (PERMISSION_MODE_VALUES as readonly string[]).includes(value)
    ? value as NewtypePermissionMode
    : undefined;
}
export type NewtypeSettingSource = 'env' | 'file' | 'default';
export type NewtypeSettingsLoadStatus = 'missing' | 'loaded' | 'invalid_fallback';

export interface NewtypeWritableSettings {
  readonly gazeEnabled: boolean;
  readonly gazeSidecarEnabled: boolean;
  readonly reflexInkEnabled: boolean;
  readonly ambientTyping: boolean;
  readonly ambientMouse: boolean;
  readonly ambientClick: boolean;
  /** Opt-in capture visibility; fail-closed false hides overlay in screenshots. */
  readonly overlayCaptureVisible: boolean;
  readonly permissionMode: NewtypePermissionMode;
  /** Empty disables; non-empty must be a strict loopback ws:// URL. */
  readonly webMv3BridgeUrl: string;
  /** Default-enabled (2027-01-03 d0f6668 promotion) Spatial Ink EDIT focus-proxy; explicit false is the opt-out. */
  readonly spatialInkEditFocusProxy: boolean;
}

export interface NewtypeSettings extends NewtypeWritableSettings {
  /** Read-only display: determined by --port / NEWTYPE_MCP_PORT; changes apply next start. */
  readonly httpPort: number;
}

/** Built-in fail-closed defaults: preserve current startup behavior when no file/env exists. */
export const DEFAULT_NEWTYPE_SETTINGS: NewtypeWritableSettings = Object.freeze({
  gazeEnabled: true,
  gazeSidecarEnabled: true,
  reflexInkEnabled: true,
  ambientTyping: true,
  ambientMouse: true,
  ambientClick: true,
  overlayCaptureVisible: false,
  permissionMode: 'confirm_writes' as const,
  webMv3BridgeUrl: '',
  spatialInkEditFocusProxy: true,
});

export interface NewtypeSettingsSnapshot {
  /** Effective values after env/file/default precedence, including read-only httpPort. */
  readonly settings: NewtypeSettings;
  /** Values stored in the local file (defaults when the file is missing/invalid). */
  readonly persisted: NewtypeWritableSettings;
  readonly sources: Readonly<Record<NewtypeSettingKey, NewtypeSettingSource>>;
  /** Effective keys currently sourced from an environment variable. */
  readonly envOverrides: readonly NewtypeSettingKey[];
  readonly httpPortSource: 'env' | 'default' | 'option';
  readonly envPriority: NewtypeSettingsEnvPriority;
  readonly loadStatus: NewtypeSettingsLoadStatus;
  readonly loadError: string | null;
  readonly filePath: string;
  /** Writable fields whose effective value differs from the running/applied baseline. */
  readonly restartRequired: boolean;
  readonly restartRequiredFields: readonly NewtypeSettingKey[];
  /** Writable fields applied live through a registered runtime applier (never env-locked). */
  readonly appliedLiveFields: readonly NewtypeSettingKey[];
  /** Fields locked by an explicit CLI option (currently only permissionMode). */
  readonly cliLockedFields: readonly NewtypeSettingKey[];
  /** Persisted MCP port (next startup); kept separate from the read-only effective httpPort. */
  readonly mcpPort: number;
  readonly mcpPortSource: 'file' | 'default';
}

export interface NewtypeSettingsStoreOptions {
  readonly filePath?: string;
  /** Injectable for tests; production reads process.env. */
  readonly env?: NodeJS.ProcessEnv;
  /** override: env > file > defaults. default: file > env > defaults. */
  readonly envPriority?: NewtypeSettingsEnvPriority;
  /** Explicit startup port (e.g. --port) for read-only display. */
  readonly httpPort?: number;
  /** Optional live-apply hook; see setLiveApplier() for the runtime-owned wiring seam. */
  readonly liveApplier?: NewtypeSettingsLiveApplier;
  /** Explicit CLI lock; normally propagated via settingsEnvWithCliPermissionMode. */
  readonly cliPermissionMode?: NewtypePermissionMode;
}

export class SettingsValidationError extends Error {
  readonly issues: readonly string[];
  constructor(message: string, issues: readonly string[] = []) {
    super(issues.length > 0 ? `${message}: ${issues.join('; ')}` : message);
    this.name = 'SettingsValidationError';
    this.issues = issues;
  }
}

export const WEB_MV3_BRIDGE_URL_MAX_CHARS = 512;

/**
 * Strict local bridge endpoint: only ws:// to exactly 127.0.0.1 / localhost /
 * [::1], with a valid port and no credentials. Empty means disabled and is
 * handled by isValidWebMv3BridgeUrlSetting / the settings schemas.
 */
export function isLoopbackWebMv3BridgeUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > WEB_MV3_BRIDGE_URL_MAX_CHARS) return false;
  let parsed: URL;
  try { parsed = new URL(value); } catch { return false; }
  if (parsed.protocol !== 'ws:') return false;
  if (parsed.username !== '' || parsed.password !== '') return false;
  if (parsed.port === '') return false;
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  const host = parsed.hostname.toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
}

/** Settings value: trimmed empty string disables; anything else must be a loopback ws:// URL. */
export function isValidWebMv3BridgeUrlSetting(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed.length === 0 || isLoopbackWebMv3BridgeUrl(trimmed);
}

const permissionModeSchema = z.enum(['read_only', 'confirm_writes', 'full_access']);
const webMv3BridgeUrlSchema = z.string().trim().max(WEB_MV3_BRIDGE_URL_MAX_CHARS).refine(
  (value) => value === '' || isLoopbackWebMv3BridgeUrl(value),
  { message: 'must be empty (disabled) or a loopback ws:// URL: 127.0.0.1 / localhost / [::1] with an explicit port and no credentials' },
);
const persistedSettingsSchema = z.object({
  version: z.literal(NEWTYPE_SETTINGS_VERSION),
  gazeEnabled: z.boolean(),
  gazeSidecarEnabled: z.boolean(),
  reflexInkEnabled: z.boolean(),
  ambientTyping: z.boolean(),
  ambientMouse: z.boolean(),
  ambientClick: z.boolean(),
  // Optional for backward compatibility with existing settings files; default false.
  overlayCaptureVisible: z.boolean().default(false),
  permissionMode: permissionModeSchema,
  // Optional for backward compatibility with existing settings files; default enabled after the d0f6668 promotion. Explicit false opts out.
  webMv3BridgeUrl: webMv3BridgeUrlSchema.default(''),
  spatialInkEditFocusProxy: z.boolean().default(true),
  // Optional to keep existing settings files readable; newly written files include it.
  mcpPort: z.number().int().min(1).max(65535).optional(),
}).strict();

const rawSettingsPatchSchema = z.object({
  gazeEnabled: z.boolean().optional(),
  gazeSidecarEnabled: z.boolean().optional(),
  reflexInkEnabled: z.boolean().optional(),
  ambientTyping: z.boolean().optional(),
  ambientMouse: z.boolean().optional(),
  ambientClick: z.boolean().optional(),
  overlayCaptureVisible: z.boolean().optional(),
  permissionMode: permissionModeSchema.optional(),
  webMv3BridgeUrl: webMv3BridgeUrlSchema.optional(),
  spatialInkEditFocusProxy: z.boolean().optional(),
  mcpPort: z.number().int().min(1).max(65535).optional(),
}).strict();
const settingsPatchSchema = rawSettingsPatchSchema.refine(
  (patch) => Object.keys(patch).length > 0,
  { message: 'at least one setting is required' },
);

export type NewtypeSettingsPatch = z.infer<typeof rawSettingsPatchSchema>;

export interface NewtypeSettingsLiveApplyEvent {
  readonly patch: NewtypeSettingsPatch;
  /** Effective writable fields changed by this update and eligible for live application. */
  readonly changedFields: readonly NewtypeSettingKey[];
  readonly previous: NewtypeSettingsSnapshot;
  /** Effective snapshot after persistence, before acknowledgement. */
  readonly next: NewtypeSettingsSnapshot;
}

/** Apply hot-capable switches to the active runtime; return the keys actually applied. */
export type NewtypeSettingsLiveApplier = (
  event: NewtypeSettingsLiveApplyEvent,
) => readonly NewtypeSettingKey[] | Promise<readonly NewtypeSettingKey[]>;

function zodIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => `${issue.path.length > 0 ? issue.path.join('.') : '(root)'}: ${issue.message}`);
}

/** Strict patch validation for POST /api/settings (unknown keys, wrong types and empty patches fail). */
export function parseNewtypeSettingsPatch(input: unknown): NewtypeSettingsPatch {
  if (input !== null && typeof input === 'object' && !Array.isArray(input) && Object.prototype.hasOwnProperty.call(input, 'httpPort')) {
    throw new SettingsValidationError('httpPort is read-only; use --port or NEWTYPE_MCP_PORT and restart', [
      'httpPort: read-only (changes apply on next start)',
    ]);
  }
  const parsed = settingsPatchSchema.safeParse(input);
  if (!parsed.success) {
    throw new SettingsValidationError('invalid settings payload', zodIssues(parsed.error));
  }
  return parsed.data;
}

function parseEnvBoolean(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim().toLowerCase();
  if (['0', 'false', 'off', 'no'].includes(value)) return false;
  if (['1', 'true', 'on', 'yes'].includes(value)) return true;
  return undefined;
}

function parsePort(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 && value <= 65535 ? value : undefined;
}

function resolveSettingsFilePath(env: NodeJS.ProcessEnv): string {
  const explicitDir = env.NEWTYPE_DATA_DIR?.trim();
  if (explicitDir) return join(explicitDir, NEWTYPE_SETTINGS_FILE_NAME);
  const home = homedir();
  const newPath = join(home, '.newtype', NEWTYPE_SETTINGS_FILE_NAME);
  const legacyPath = join(home, '.inframe', NEWTYPE_SETTINGS_FILE_NAME);
  // #126 compatibility: keep using an existing legacy settings file until the
  // user migrates it; a fresh install always uses ~/.newtype.
  if (!existsSync(newPath) && existsSync(legacyPath)) return legacyPath;
  return newPath;
}

function isSettingKey(key: string): key is NewtypeSettingKey {
  return (NEWTYPE_SETTINGS_KEYS as readonly string[]).includes(key);
}

interface ParsedNewtypeSettingsFile {
  readonly settings: NewtypeWritableSettings;
  readonly mcpPort: number;
}

function parsePersistedFile(raw: string): ParsedNewtypeSettingsFile {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (error) {
    throw new Error(`invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const parsed = persistedSettingsSchema.safeParse(json);
  if (!parsed.success) throw new Error(`invalid settings schema: ${zodIssues(parsed.error).join('; ')}`);
  const { version: _version, mcpPort, ...settings } = parsed.data;
  return {
    settings: Object.freeze(settings) as NewtypeWritableSettings,
    mcpPort: mcpPort ?? DEFAULT_NEWTYPE_HTTP_PORT,
  };
}

function serializePersistedSettings(settings: NewtypeWritableSettings, mcpPort: number): string {
  return `${JSON.stringify({ version: NEWTYPE_SETTINGS_VERSION, ...settings, mcpPort }, null, 2)}\n`;
}

/** temp + fsync + same-directory rename so readers never observe a partially written JSON file. */
async function writeSettingsFileAtomically(
  filePath: string,
  settings: NewtypeWritableSettings,
  mcpPort: number = DEFAULT_NEWTYPE_HTTP_PORT,
): Promise<void> {
  const directory = dirname(filePath);
  await mkdir(directory, { recursive: true });
  const tempPath = join(directory, `.${basename(filePath)}.${process.pid}.${randomUUID()}.tmp`);
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(tempPath, 'wx', 0o600);
    await handle.writeFile(serializePersistedSettings(settings, mcpPort), 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(tempPath, filePath);
  } catch (error) {
    if (handle) {
      try { await handle.close(); } catch { /* best-effort close */ }
    }
    try { await rm(tempPath, { force: true }); } catch { /* best-effort temp cleanup */ }
    throw error;
  }
}

/**
 * Local persistent settings source. Reads once into memory (the hot path only reads the
 * cached snapshot); writes are serialized and atomic; change listeners provide the seam
 * for future hot application without touching disk on every tool call.
 */
export class NewtypeSettingsStore {
  readonly filePath: string;
  readonly envPriority: NewtypeSettingsEnvPriority;
  private readonly env: NodeJS.ProcessEnv;
  private readonly envValues: Partial<NewtypeWritableSettings>;
  private readonly cliPermissionLock: NewtypePermissionMode | undefined;
  private mcpPortValue: number = DEFAULT_NEWTYPE_HTTP_PORT;
  private readonly configuredHttpPort: number;
  private readonly httpPortSource: 'env' | 'default' | 'option';
  private persisted: NewtypeWritableSettings;
  private hasFileValues = false;
  private loadStatus: NewtypeSettingsLoadStatus = 'missing';
  private loadError: string | null = null;
  private appliedSettings: NewtypeWritableSettings;
  private snapshotValue!: NewtypeSettingsSnapshot;
  private liveApplier: NewtypeSettingsLiveApplier | null;
  private readonly appliedLiveFieldSet = new Set<NewtypeSettingKey>();
  private readonly listeners = new Set<(snapshot: NewtypeSettingsSnapshot) => void>();
  private writeChain: Promise<void> = Promise.resolve();

  constructor(options: NewtypeSettingsStoreOptions = {}) {
    this.env = options.env ?? process.env;
    applyLegacyEnvAliases(this.env);
    this.envPriority = options.envPriority ?? 'override';
    this.filePath = options.filePath ?? resolveSettingsFilePath(this.env);
    this.cliPermissionLock = options.cliPermissionMode ?? cliPermissionLockFromEnv(this.env);
    this.envValues = this.readEnvValues();
    const envPort = parsePort(this.env[NEWTYPE_SETTINGS_ENV_KEYS.httpPort]);
    if (options.httpPort !== undefined && Number.isInteger(options.httpPort) && options.httpPort >= 0 && options.httpPort <= 65535) {
      this.configuredHttpPort = options.httpPort;
      this.httpPortSource = 'option';
    } else if (envPort !== undefined) {
      this.configuredHttpPort = envPort;
      this.httpPortSource = 'env';
    } else {
      this.configuredHttpPort = DEFAULT_NEWTYPE_HTTP_PORT;
      this.httpPortSource = 'default';
    }
    this.persisted = DEFAULT_NEWTYPE_SETTINGS;
    this.readInitialFile();
    this.appliedSettings = this.effectiveWritableSettings();
    this.liveApplier = options.liveApplier ?? null;
    this.snapshotValue = this.buildSnapshot();
  }

  /** Cached in-memory view; safe to call on the hot path (no file I/O, no RPC). */
  snapshot(): NewtypeSettingsSnapshot {
    return this.snapshotValue;
  }

  /** Subscribe to successful persisted updates. Returns an unsubscribe function. */
  onChange(listener: (snapshot: NewtypeSettingsSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Register (or clear) the runtime live-apply hook; returns a safe disposer. */
  setLiveApplier(applier: NewtypeSettingsLiveApplier | null): () => void {
    const previous = this.liveApplier;
    this.liveApplier = applier;
    return () => {
      if (this.liveApplier === applier) this.liveApplier = previous;
    };
  }

  /** Mark the current effective writable values as applied (manual acknowledgement seam). */
  acknowledgeApplied(settings: Partial<NewtypeWritableSettings> = this.effectiveWritableSettings()): void {
    const applied: { -readonly [K in NewtypeSettingKey]?: NewtypeWritableSettings[K] } = { ...this.appliedSettings };
    for (const [key, value] of Object.entries(settings)) {
      if (isSettingKey(key) && value !== undefined) {
        applied[key] = value as never;
        this.appliedLiveFieldSet.delete(key);
      }
    }
    this.appliedSettings = Object.freeze({ ...this.appliedSettings, ...applied });
    this.snapshotValue = this.buildSnapshot();
  }

  /** Validate, serialize and atomically persist a partial update, apply live hooks, then notify listeners. */
  async update(input: unknown): Promise<NewtypeSettingsSnapshot> {
    const patch = parseNewtypeSettingsPatch(input);
    const work = async (): Promise<NewtypeSettingsSnapshot> => {
      const previous = this.snapshotValue;
      // First write with envPriority='default': env values are the effective
      // startup defaults while no file exists. Materialize that effective
      // baseline (env defaults + built-in defaults for unset keys) instead of
      // expanding the hard-coded DEFAULT_NEWTYPE_SETTINGS and silently wiping
      // unrelated env defaults such as NEWTYPE_GAZE=0. Keeping the baseline
      // equal to the already-applied env-derived values also avoids a false
      // restartRequired flag for untouched keys.
      const baseline: NewtypeWritableSettings = !this.hasFileValues && this.envPriority === 'default'
        ? this.effectiveWritableSettings()
        : this.persisted;
      const { mcpPort, ...writablePatch } = patch;
      const next: NewtypeWritableSettings = Object.freeze({ ...baseline, ...writablePatch });
      const nextMcpPort = mcpPort ?? this.mcpPortValue;
      await writeSettingsFileAtomically(this.filePath, next, nextMcpPort);
      this.persisted = next;
      this.mcpPortValue = nextMcpPort;
      this.hasFileValues = true;
      this.loadStatus = 'loaded';
      this.loadError = null;
      const beforeApply = this.buildSnapshot();
      // Env-sourced values are startup-locked and are never sent to the live applier.
      const changedFields = NEWTYPE_SETTINGS_KEYS.filter((key) =>
        patch[key] !== undefined
        && beforeApply.sources[key] !== 'env'
        && beforeApply.settings[key] !== this.appliedSettings[key]);
      const appliedKeys: NewtypeSettingKey[] = [];
      if (this.liveApplier !== null && changedFields.length > 0) {
        try {
          const result = await this.liveApplier({
            patch,
            changedFields: Object.freeze([...changedFields]),
            previous,
            next: beforeApply,
          });
          if (Array.isArray(result)) {
            const seen = new Set<NewtypeSettingKey>();
            for (const key of result) {
              if (typeof key === 'string' && isSettingKey(key) && changedFields.includes(key) && !seen.has(key)) {
                seen.add(key);
                appliedKeys.push(key);
              }
            }
          }
        } catch {
          // Fail closed: no acknowledgement, so the fields remain restartRequired.
        }
      }
      if (appliedKeys.length > 0) {
        const applied: { -readonly [K in NewtypeSettingKey]?: NewtypeWritableSettings[K] } = { ...this.appliedSettings };
        for (const key of appliedKeys) {
          applied[key] = beforeApply.settings[key] as never;
          this.appliedLiveFieldSet.add(key);
        }
        this.appliedSettings = Object.freeze({ ...this.appliedSettings, ...applied });
      }
      this.snapshotValue = this.buildSnapshot();
      for (const listener of [...this.listeners]) {
        try { listener(this.snapshotValue); } catch { /* a listener must not break the write/response */ }
      }
      return this.snapshotValue;
    };
    const operation = this.writeChain.then(work, work);
    this.writeChain = operation.then(() => undefined, () => undefined);
    return operation;
  }

  private readEnvValues(): Partial<NewtypeWritableSettings> {
    const values: { -readonly [K in NewtypeSettingKey]?: NewtypeWritableSettings[K] } = {};
    for (const key of NEWTYPE_SETTINGS_KEYS) {
      if (key === 'permissionMode') {
        const raw = this.env[NEWTYPE_SETTINGS_ENV_KEYS.permissionMode]?.trim();
        if (raw && (raw === 'read_only' || raw === 'confirm_writes' || raw === 'full_access')) values.permissionMode = raw;
      } else if (key === 'webMv3BridgeUrl') {
        const raw = this.env[NEWTYPE_SETTINGS_ENV_KEYS[key]];
        if (raw !== undefined) {
          const trimmed = raw.trim();
          // Fail closed: an invalid env endpoint disables the bridge instead of
          // ever handing a non-loopback or malformed URL to the runtime.
          values.webMv3BridgeUrl = trimmed === '' || isLoopbackWebMv3BridgeUrl(trimmed) ? trimmed : '';
        }
      } else if (key === 'spatialInkEditFocusProxy') {
        const parsed = parseEnvBoolean(this.env[NEWTYPE_SETTINGS_ENV_KEYS[key]]);
        if (parsed !== undefined) values.spatialInkEditFocusProxy = parsed;
      } else {
        const parsed = parseEnvBoolean(this.env[NEWTYPE_SETTINGS_ENV_KEYS[key]]);
        if (parsed !== undefined) values[key] = parsed;
      }
    }
    return Object.freeze(values);
  }

  private readInitialFile(): void {
    let raw: string;
    try {
      raw = readFileSync(this.filePath, 'utf8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        this.loadStatus = 'missing';
        this.loadError = null;
      } else {
        this.loadStatus = 'invalid_fallback';
        this.loadError = `unable to read settings file: ${error instanceof Error ? error.message : String(error)}`;
      }
      return;
    }
    try {
      const parsed = parsePersistedFile(raw);
      this.persisted = parsed.settings;
      this.mcpPortValue = parsed.mcpPort;
      this.hasFileValues = true;
      this.loadStatus = 'loaded';
      this.loadError = null;
    } catch (error) {
      // Fail closed: keep built-in defaults, never crash startup on a corrupt local file.
      this.persisted = DEFAULT_NEWTYPE_SETTINGS;
      this.mcpPortValue = DEFAULT_NEWTYPE_HTTP_PORT;
      this.hasFileValues = false;
      this.loadStatus = 'invalid_fallback';
      this.loadError = error instanceof Error ? error.message : String(error);
    }
  }

  private effectiveWritableSettings(): NewtypeWritableSettings {
    const values: Record<NewtypeSettingKey, boolean | string> = { ...DEFAULT_NEWTYPE_SETTINGS };
    for (const key of NEWTYPE_SETTINGS_KEYS) {
      const envValue = this.envValues[key];
      if (key === 'permissionMode' && this.cliPermissionLock !== undefined) {
        values[key] = this.cliPermissionLock;
      } else if (this.envPriority === 'override' && envValue !== undefined) {
        values[key] = envValue;
      } else if (this.hasFileValues) {
        values[key] = this.persisted[key];
      } else if (envValue !== undefined) {
        values[key] = envValue;
      }
    }
    return Object.freeze(values) as NewtypeWritableSettings;
  }

  private buildSnapshot(): NewtypeSettingsSnapshot {
    const effective = this.effectiveWritableSettings();
    const sources: { -readonly [K in NewtypeSettingKey]: NewtypeSettingSource } = { ...({} as Record<NewtypeSettingKey, NewtypeSettingSource>) };
    const envOverrides: NewtypeSettingKey[] = [];
    for (const key of NEWTYPE_SETTINGS_KEYS) {
      const envValue = this.envValues[key];
      if (key === 'permissionMode' && this.cliPermissionLock !== undefined) {
        sources[key] = 'env';
        envOverrides.push(key);
      } else if (this.envPriority === 'override' && envValue !== undefined) {
        sources[key] = 'env';
        envOverrides.push(key);
      } else if (this.hasFileValues) {
        sources[key] = 'file';
      } else if (envValue !== undefined) {
        sources[key] = 'env';
        envOverrides.push(key);
      } else {
        sources[key] = 'default';
      }
    }
    const restartRequiredFields = NEWTYPE_SETTINGS_KEYS.filter((key) => effective[key] !== this.appliedSettings[key]);
    const appliedLiveFields = NEWTYPE_SETTINGS_KEYS.filter((key) =>
      this.appliedLiveFieldSet.has(key) && !restartRequiredFields.includes(key));
    const cliLockedFields: NewtypeSettingKey[] = this.cliPermissionLock !== undefined ? ['permissionMode'] : [];
    return Object.freeze({
      settings: Object.freeze({ ...effective, httpPort: this.configuredHttpPort }),
      persisted: this.persisted,
      sources: Object.freeze(sources),
      envOverrides: Object.freeze(envOverrides),
      httpPortSource: this.httpPortSource,
      envPriority: this.envPriority,
      loadStatus: this.loadStatus,
      loadError: this.loadError,
      filePath: this.filePath,
      restartRequired: restartRequiredFields.length > 0,
      restartRequiredFields: Object.freeze(restartRequiredFields),
      appliedLiveFields: Object.freeze(appliedLiveFields),
      cliLockedFields: Object.freeze(cliLockedFields),
      mcpPort: this.mcpPortValue,
      mcpPortSource: this.hasFileValues ? 'file' as const : 'default' as const,
    });
  }
}
