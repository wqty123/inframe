import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { z } from 'zod';
import type { PermissionMode } from './types.js';

/** Round70: versioned local settings file written atomically by the loopback settings page. */
export const INFRAME_SETTINGS_VERSION = 1;
export const INFRAME_SETTINGS_FILE_NAME = 'settings.json';
export const DEFAULT_INFRAME_HTTP_PORT = 39271;

/** Environment variables remain startup defaults or explicit overrides (existing scripts keep working). */
export const INFRAME_SETTINGS_ENV_KEYS = {
  gazeEnabled: 'INFRAME_GAZE',
  gazeSidecarEnabled: 'INFRAME_GAZE_SIDECAR',
  reflexInkEnabled: 'INFRAME_REFLEX_INK',
  ambientTyping: 'INFRAME_AMBIENT_TYPING',
  ambientMouse: 'INFRAME_AMBIENT_MOUSE',
  ambientClick: 'INFRAME_AMBIENT_CLICK',
  permissionMode: 'INFRAME_PERMISSION_MODE',
  httpPort: 'INFRAME_MCP_PORT',
} as const;

export const INFRAME_SETTINGS_KEYS = [
  'gazeEnabled',
  'gazeSidecarEnabled',
  'reflexInkEnabled',
  'ambientTyping',
  'ambientMouse',
  'ambientClick',
  'permissionMode',
] as const;

export type InframeSettingKey = typeof INFRAME_SETTINGS_KEYS[number];
export type InframePermissionMode = PermissionMode;
export type InframeSettingsEnvPriority = 'override' | 'default';

/** Non-enumerable marker used to carry an explicit CLI lock without mutating the real env. */
const CLI_PERMISSION_LOCK_KEY = Symbol.for('inframe.settings.cliPermissionMode');
const PERMISSION_MODE_VALUES = ['read_only', 'confirm_writes', 'full_access'] as const;

export function markCliPermissionModeEnv(
  env: NodeJS.ProcessEnv,
  cliPermissionMode: string,
): NodeJS.ProcessEnv {
  if (!(PERMISSION_MODE_VALUES as readonly string[]).includes(cliPermissionMode)) {
    throw new RangeError(`invalid permission mode: ${cliPermissionMode}`);
  }
  const copy: NodeJS.ProcessEnv = { ...env, INFRAME_PERMISSION_MODE: cliPermissionMode };
  Object.defineProperty(copy, CLI_PERMISSION_LOCK_KEY, { value: cliPermissionMode, enumerable: false });
  return copy;
}

function cliPermissionLockFromEnv(env: NodeJS.ProcessEnv): InframePermissionMode | undefined {
  const value = (env as unknown as Record<symbol, unknown>)[CLI_PERMISSION_LOCK_KEY];
  return typeof value === 'string' && (PERMISSION_MODE_VALUES as readonly string[]).includes(value)
    ? value as InframePermissionMode
    : undefined;
}
export type InframeSettingSource = 'env' | 'file' | 'default';
export type InframeSettingsLoadStatus = 'missing' | 'loaded' | 'invalid_fallback';

export interface InframeWritableSettings {
  readonly gazeEnabled: boolean;
  readonly gazeSidecarEnabled: boolean;
  readonly reflexInkEnabled: boolean;
  readonly ambientTyping: boolean;
  readonly ambientMouse: boolean;
  readonly ambientClick: boolean;
  readonly permissionMode: InframePermissionMode;
}

export interface InframeSettings extends InframeWritableSettings {
  /** Read-only display: determined by --port / INFRAME_MCP_PORT; changes apply next start. */
  readonly httpPort: number;
}

/** Built-in fail-closed defaults: preserve current startup behavior when no file/env exists. */
export const DEFAULT_INFRAME_SETTINGS: InframeWritableSettings = Object.freeze({
  gazeEnabled: true,
  gazeSidecarEnabled: true,
  reflexInkEnabled: true,
  ambientTyping: true,
  ambientMouse: true,
  ambientClick: true,
  permissionMode: 'confirm_writes' as const,
});

export interface InframeSettingsSnapshot {
  /** Effective values after env/file/default precedence, including read-only httpPort. */
  readonly settings: InframeSettings;
  /** Values stored in the local file (defaults when the file is missing/invalid). */
  readonly persisted: InframeWritableSettings;
  readonly sources: Readonly<Record<InframeSettingKey, InframeSettingSource>>;
  /** Effective keys currently sourced from an environment variable. */
  readonly envOverrides: readonly InframeSettingKey[];
  readonly httpPortSource: 'env' | 'default' | 'option';
  readonly envPriority: InframeSettingsEnvPriority;
  readonly loadStatus: InframeSettingsLoadStatus;
  readonly loadError: string | null;
  readonly filePath: string;
  /** Writable fields whose effective value differs from the running/applied baseline. */
  readonly restartRequired: boolean;
  readonly restartRequiredFields: readonly InframeSettingKey[];
  /** Writable fields applied live through a registered runtime applier (never env-locked). */
  readonly appliedLiveFields: readonly InframeSettingKey[];
  /** Fields locked by an explicit CLI option (currently only permissionMode). */
  readonly cliLockedFields: readonly InframeSettingKey[];
  /** Persisted MCP port (next startup); kept separate from the read-only effective httpPort. */
  readonly mcpPort: number;
  readonly mcpPortSource: 'file' | 'default';
}

export interface InframeSettingsStoreOptions {
  readonly filePath?: string;
  /** Injectable for tests; production reads process.env. */
  readonly env?: NodeJS.ProcessEnv;
  /** override: env > file > defaults. default: file > env > defaults. */
  readonly envPriority?: InframeSettingsEnvPriority;
  /** Explicit startup port (e.g. --port) for read-only display. */
  readonly httpPort?: number;
  /** Optional live-apply hook; see setLiveApplier() for the runtime-owned wiring seam. */
  readonly liveApplier?: InframeSettingsLiveApplier;
  /** Explicit CLI lock; normally propagated via settingsEnvWithCliPermissionMode. */
  readonly cliPermissionMode?: InframePermissionMode;
}

export class SettingsValidationError extends Error {
  readonly issues: readonly string[];
  constructor(message: string, issues: readonly string[] = []) {
    super(issues.length > 0 ? `${message}: ${issues.join('; ')}` : message);
    this.name = 'SettingsValidationError';
    this.issues = issues;
  }
}

const permissionModeSchema = z.enum(['read_only', 'confirm_writes', 'full_access']);
const persistedSettingsSchema = z.object({
  version: z.literal(INFRAME_SETTINGS_VERSION),
  gazeEnabled: z.boolean(),
  gazeSidecarEnabled: z.boolean(),
  reflexInkEnabled: z.boolean(),
  ambientTyping: z.boolean(),
  ambientMouse: z.boolean(),
  ambientClick: z.boolean(),
  permissionMode: permissionModeSchema,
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
  permissionMode: permissionModeSchema.optional(),
  mcpPort: z.number().int().min(1).max(65535).optional(),
}).strict();
const settingsPatchSchema = rawSettingsPatchSchema.refine(
  (patch) => Object.keys(patch).length > 0,
  { message: 'at least one setting is required' },
);

export type InframeSettingsPatch = z.infer<typeof rawSettingsPatchSchema>;

export interface InframeSettingsLiveApplyEvent {
  readonly patch: InframeSettingsPatch;
  /** Effective writable fields changed by this update and eligible for live application. */
  readonly changedFields: readonly InframeSettingKey[];
  readonly previous: InframeSettingsSnapshot;
  /** Effective snapshot after persistence, before acknowledgement. */
  readonly next: InframeSettingsSnapshot;
}

/** Apply hot-capable switches to the active runtime; return the keys actually applied. */
export type InframeSettingsLiveApplier = (
  event: InframeSettingsLiveApplyEvent,
) => readonly InframeSettingKey[] | Promise<readonly InframeSettingKey[]>;

function zodIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => `${issue.path.length > 0 ? issue.path.join('.') : '(root)'}: ${issue.message}`);
}

/** Strict patch validation for POST /api/settings (unknown keys, wrong types and empty patches fail). */
export function parseInframeSettingsPatch(input: unknown): InframeSettingsPatch {
  if (input !== null && typeof input === 'object' && !Array.isArray(input) && Object.prototype.hasOwnProperty.call(input, 'httpPort')) {
    throw new SettingsValidationError('httpPort is read-only; use --port or INFRAME_MCP_PORT and restart', [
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
  const dataDir = env.INFRAME_DATA_DIR?.trim() || join(homedir(), '.inframe');
  return join(dataDir, INFRAME_SETTINGS_FILE_NAME);
}

function isSettingKey(key: string): key is InframeSettingKey {
  return (INFRAME_SETTINGS_KEYS as readonly string[]).includes(key);
}

interface ParsedInframeSettingsFile {
  readonly settings: InframeWritableSettings;
  readonly mcpPort: number;
}

function parsePersistedFile(raw: string): ParsedInframeSettingsFile {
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
    settings: Object.freeze(settings) as InframeWritableSettings,
    mcpPort: mcpPort ?? DEFAULT_INFRAME_HTTP_PORT,
  };
}

function serializePersistedSettings(settings: InframeWritableSettings, mcpPort: number): string {
  return `${JSON.stringify({ version: INFRAME_SETTINGS_VERSION, ...settings, mcpPort }, null, 2)}\n`;
}

/** temp + fsync + same-directory rename so readers never observe a partially written JSON file. */
async function writeSettingsFileAtomically(
  filePath: string,
  settings: InframeWritableSettings,
  mcpPort: number = DEFAULT_INFRAME_HTTP_PORT,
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
export class InframeSettingsStore {
  readonly filePath: string;
  readonly envPriority: InframeSettingsEnvPriority;
  private readonly env: NodeJS.ProcessEnv;
  private readonly envValues: Partial<InframeWritableSettings>;
  private readonly cliPermissionLock: InframePermissionMode | undefined;
  private mcpPortValue: number = DEFAULT_INFRAME_HTTP_PORT;
  private readonly configuredHttpPort: number;
  private readonly httpPortSource: 'env' | 'default' | 'option';
  private persisted: InframeWritableSettings;
  private hasFileValues = false;
  private loadStatus: InframeSettingsLoadStatus = 'missing';
  private loadError: string | null = null;
  private appliedSettings: InframeWritableSettings;
  private snapshotValue!: InframeSettingsSnapshot;
  private liveApplier: InframeSettingsLiveApplier | null;
  private readonly appliedLiveFieldSet = new Set<InframeSettingKey>();
  private readonly listeners = new Set<(snapshot: InframeSettingsSnapshot) => void>();
  private writeChain: Promise<void> = Promise.resolve();

  constructor(options: InframeSettingsStoreOptions = {}) {
    this.env = options.env ?? process.env;
    this.envPriority = options.envPriority ?? 'override';
    this.filePath = options.filePath ?? resolveSettingsFilePath(this.env);
    this.cliPermissionLock = options.cliPermissionMode ?? cliPermissionLockFromEnv(this.env);
    this.envValues = this.readEnvValues();
    const envPort = parsePort(this.env[INFRAME_SETTINGS_ENV_KEYS.httpPort]);
    if (options.httpPort !== undefined && Number.isInteger(options.httpPort) && options.httpPort >= 0 && options.httpPort <= 65535) {
      this.configuredHttpPort = options.httpPort;
      this.httpPortSource = 'option';
    } else if (envPort !== undefined) {
      this.configuredHttpPort = envPort;
      this.httpPortSource = 'env';
    } else {
      this.configuredHttpPort = DEFAULT_INFRAME_HTTP_PORT;
      this.httpPortSource = 'default';
    }
    this.persisted = DEFAULT_INFRAME_SETTINGS;
    this.readInitialFile();
    this.appliedSettings = this.effectiveWritableSettings();
    this.liveApplier = options.liveApplier ?? null;
    this.snapshotValue = this.buildSnapshot();
  }

  /** Cached in-memory view; safe to call on the hot path (no file I/O, no RPC). */
  snapshot(): InframeSettingsSnapshot {
    return this.snapshotValue;
  }

  /** Subscribe to successful persisted updates. Returns an unsubscribe function. */
  onChange(listener: (snapshot: InframeSettingsSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Register (or clear) the runtime live-apply hook; returns a safe disposer. */
  setLiveApplier(applier: InframeSettingsLiveApplier | null): () => void {
    const previous = this.liveApplier;
    this.liveApplier = applier;
    return () => {
      if (this.liveApplier === applier) this.liveApplier = previous;
    };
  }

  /** Mark the current effective writable values as applied (manual acknowledgement seam). */
  acknowledgeApplied(settings: Partial<InframeWritableSettings> = this.effectiveWritableSettings()): void {
    const applied: { -readonly [K in InframeSettingKey]?: InframeWritableSettings[K] } = { ...this.appliedSettings };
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
  async update(input: unknown): Promise<InframeSettingsSnapshot> {
    const patch = parseInframeSettingsPatch(input);
    const work = async (): Promise<InframeSettingsSnapshot> => {
      const previous = this.snapshotValue;
      // First write with envPriority='default': env values are the effective
      // startup defaults while no file exists. Materialize that effective
      // baseline (env defaults + built-in defaults for unset keys) instead of
      // expanding the hard-coded DEFAULT_INFRAME_SETTINGS and silently wiping
      // unrelated env defaults such as INFRAME_GAZE=0. Keeping the baseline
      // equal to the already-applied env-derived values also avoids a false
      // restartRequired flag for untouched keys.
      const baseline: InframeWritableSettings = !this.hasFileValues && this.envPriority === 'default'
        ? this.effectiveWritableSettings()
        : this.persisted;
      const { mcpPort, ...writablePatch } = patch;
      const next: InframeWritableSettings = Object.freeze({ ...baseline, ...writablePatch });
      const nextMcpPort = mcpPort ?? this.mcpPortValue;
      await writeSettingsFileAtomically(this.filePath, next, nextMcpPort);
      this.persisted = next;
      this.mcpPortValue = nextMcpPort;
      this.hasFileValues = true;
      this.loadStatus = 'loaded';
      this.loadError = null;
      const beforeApply = this.buildSnapshot();
      // Env-sourced values are startup-locked and are never sent to the live applier.
      const changedFields = INFRAME_SETTINGS_KEYS.filter((key) =>
        patch[key] !== undefined
        && beforeApply.sources[key] !== 'env'
        && beforeApply.settings[key] !== this.appliedSettings[key]);
      const appliedKeys: InframeSettingKey[] = [];
      if (this.liveApplier !== null && changedFields.length > 0) {
        try {
          const result = await this.liveApplier({
            patch,
            changedFields: Object.freeze([...changedFields]),
            previous,
            next: beforeApply,
          });
          if (Array.isArray(result)) {
            const seen = new Set<InframeSettingKey>();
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
        const applied: { -readonly [K in InframeSettingKey]?: InframeWritableSettings[K] } = { ...this.appliedSettings };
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

  private readEnvValues(): Partial<InframeWritableSettings> {
    const values: { -readonly [K in InframeSettingKey]?: InframeWritableSettings[K] } = {};
    for (const key of INFRAME_SETTINGS_KEYS) {
      if (key === 'permissionMode') {
        const raw = this.env[INFRAME_SETTINGS_ENV_KEYS.permissionMode]?.trim();
        if (raw && (raw === 'read_only' || raw === 'confirm_writes' || raw === 'full_access')) values.permissionMode = raw;
      } else {
        const parsed = parseEnvBoolean(this.env[INFRAME_SETTINGS_ENV_KEYS[key]]);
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
      this.persisted = DEFAULT_INFRAME_SETTINGS;
      this.mcpPortValue = DEFAULT_INFRAME_HTTP_PORT;
      this.hasFileValues = false;
      this.loadStatus = 'invalid_fallback';
      this.loadError = error instanceof Error ? error.message : String(error);
    }
  }

  private effectiveWritableSettings(): InframeWritableSettings {
    const values: Record<InframeSettingKey, boolean | InframePermissionMode> = { ...DEFAULT_INFRAME_SETTINGS };
    for (const key of INFRAME_SETTINGS_KEYS) {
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
    return Object.freeze(values) as InframeWritableSettings;
  }

  private buildSnapshot(): InframeSettingsSnapshot {
    const effective = this.effectiveWritableSettings();
    const sources: { -readonly [K in InframeSettingKey]: InframeSettingSource } = { ...({} as Record<InframeSettingKey, InframeSettingSource>) };
    const envOverrides: InframeSettingKey[] = [];
    for (const key of INFRAME_SETTINGS_KEYS) {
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
    const restartRequiredFields = INFRAME_SETTINGS_KEYS.filter((key) => effective[key] !== this.appliedSettings[key]);
    const appliedLiveFields = INFRAME_SETTINGS_KEYS.filter((key) =>
      this.appliedLiveFieldSet.has(key) && !restartRequiredFields.includes(key));
    const cliLockedFields: InframeSettingKey[] = this.cliPermissionLock !== undefined ? ['permissionMode'] : [];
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
