import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

export const SETTINGS_SCHEMA_VERSION = 1;
export const SETTINGS_FILE_NAME = 'newtype-settings.json';
export const SETTINGS_SERVER_DEFAULT_PORT = 39272;

export const PERMISSION_MODES = ['read_only', 'confirm_writes', 'full_access'] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

export const SETTINGS_TOGGLE_KEYS = [
  'gaze',
  'gazeSidecar',
  'reflexInk',
  'ambientTyping',
  'ambientMouse',
  'ambientClick',
] as const;
export type SettingsToggleKey = (typeof SETTINGS_TOGGLE_KEYS)[number];

export const SETTINGS_KEYS = [
  ...SETTINGS_TOGGLE_KEYS,
  'permissionMode',
  'mcpPort',
] as const;
export type SettingKey = (typeof SETTINGS_KEYS)[number];

export interface Settings {
  readonly gaze: boolean;
  readonly gazeSidecar: boolean;
  readonly reflexInk: boolean;
  readonly ambientTyping: boolean;
  readonly ambientMouse: boolean;
  readonly ambientClick: boolean;
  readonly permissionMode: PermissionMode;
  readonly mcpPort: number;
}

export type SettingsPatch = Readonly<Partial<Settings>>;

/** Defaults keep the existing input/capture behaviour; the page is opt-in and local. */
export const DEFAULT_SETTINGS: Readonly<Settings> = Object.freeze({
  gaze: true,
  gazeSidecar: true,
  reflexInk: true,
  ambientTyping: true,
  ambientMouse: true,
  ambientClick: true,
  permissionMode: 'confirm_writes' as const,
  mcpPort: 39271,
});

export class SettingsValidationError extends Error {
  readonly issues: readonly string[];
  constructor(issues: readonly string[]) {
    super(`invalid settings: ${issues.join('; ')}`);
    this.name = 'SettingsValidationError';
    this.issues = Object.freeze([...issues]);
  }
}

export function isSettingsKey(key: string): key is SettingKey {
  return (SETTINGS_KEYS as readonly string[]).includes(key);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateValue(key: SettingKey, value: unknown, issues: string[]): void {
  if ((SETTINGS_TOGGLE_KEYS as readonly string[]).includes(key)) {
    if (typeof value !== 'boolean') issues.push(`${key} must be a boolean`);
    return;
  }
  if (key === 'permissionMode') {
    if (typeof value !== 'string' || !(PERMISSION_MODES as readonly string[]).includes(value)) {
      issues.push(`permissionMode must be one of: ${PERMISSION_MODES.join(', ')}`);
    }
    return;
  }
  if (key === 'mcpPort') {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65535) {
      issues.push('mcpPort must be an integer in 1..65535');
    }
  }
}

/** Strict full-object validation (used for persisted files and complete snapshots). */
export function validateSettings(input: unknown): Settings {
  if (!isRecord(input)) throw new SettingsValidationError(['settings must be a JSON object']);
  const issues: string[] = [];
  for (const key of Object.keys(input)) {
    if (!isSettingsKey(key)) issues.push(`unknown setting: ${key}`);
  }
  for (const key of SETTINGS_KEYS) {
    if (!(key in input)) {
      issues.push(`missing setting: ${key}`);
      continue;
    }
    validateValue(key, input[key], issues);
  }
  if (issues.length > 0) throw new SettingsValidationError(issues);
  return Object.freeze({
    gaze: input.gaze as boolean,
    gazeSidecar: input.gazeSidecar as boolean,
    reflexInk: input.reflexInk as boolean,
    ambientTyping: input.ambientTyping as boolean,
    ambientMouse: input.ambientMouse as boolean,
    ambientClick: input.ambientClick as boolean,
    permissionMode: input.permissionMode as PermissionMode,
    mcpPort: input.mcpPort as number,
  });
}

/** Strict partial validation for PUT patches: at least one known field, no unknown keys. */
export function validateSettingsPatch(input: unknown): SettingsPatch {
  if (!isRecord(input)) throw new SettingsValidationError(['settings patch must be a JSON object']);
  const keys = Object.keys(input);
  const issues: string[] = [];
  if (keys.length === 0) issues.push('settings patch must not be empty');
  for (const key of keys) {
    if (!isSettingsKey(key)) {
      issues.push(`unknown setting: ${key}`);
      continue;
    }
    validateValue(key, input[key], issues);
  }
  if (issues.length > 0) throw new SettingsValidationError(issues);
  const patch: { -readonly [K in keyof Settings]?: Settings[K] } = {};
  for (const key of keys) {
    if (isSettingsKey(key)) (patch as Record<string, unknown>)[key] = input[key];
  }
  return Object.freeze(patch);
}

/** Platform user-data location; INFRAME_DATA_DIR and explicit filePath injection are supported. */
export function defaultSettingsPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const dataDir = env.INFRAME_DATA_DIR?.trim();
  if (dataDir) return join(dataDir, SETTINGS_FILE_NAME);
  if (platform === 'win32') {
    const base = env.APPDATA?.trim() || join(homedir(), 'AppData', 'Roaming');
    return join(base, 'inframe', SETTINGS_FILE_NAME);
  }
  if (platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'inframe', SETTINGS_FILE_NAME);
  }
  const base = env.XDG_CONFIG_HOME?.trim() || join(homedir(), '.config');
  return join(base, 'inframe', SETTINGS_FILE_NAME);
}

export type SettingsLoadStatus = 'missing' | 'loaded' | 'invalid_fallback';
export type SettingsChangeListener = (settings: Readonly<Settings>, previous: Readonly<Settings>) => void;

export interface SettingsStoreOptions {
  readonly filePath?: string;
  readonly env?: NodeJS.ProcessEnv;
}

function serializeSettings(settings: Readonly<Settings>): string {
  return `${JSON.stringify({
    gaze: settings.gaze,
    gazeSidecar: settings.gazeSidecar,
    reflexInk: settings.reflexInk,
    ambientTyping: settings.ambientTyping,
    ambientMouse: settings.ambientMouse,
    ambientClick: settings.ambientClick,
    permissionMode: settings.permissionMode,
    mcpPort: settings.mcpPort,
  }, null, 2)}\n`;
}

/** temp + fsync + same-directory rename so readers never observe a partial JSON file. */
export async function writeSettingsFileAtomically(
  filePath: string,
  settings: Readonly<Settings>,
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tempPath = join(dirname(filePath), `.${basename(filePath)}.${process.pid}.${randomUUID()}.tmp`);
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(tempPath, 'wx', 0o600);
    await handle.writeFile(serializeSettings(settings), 'utf8');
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

/** Local JSON settings for the on-demand Newtype settings page. Writes are serialized. */
export class SettingsStore {
  readonly filePath: string;
  private _settings: Readonly<Settings> = DEFAULT_SETTINGS;
  private status: SettingsLoadStatus = 'missing';
  private error: string | null = null;
  private readonly listeners = new Set<SettingsChangeListener>();
  private writeChain: Promise<void> = Promise.resolve();

  constructor(options: SettingsStoreOptions = {}) {
    this.filePath = options.filePath ?? defaultSettingsPath(options.env);
    this.load();
  }

  get loadStatus(): SettingsLoadStatus {
    return this.status;
  }

  get loadError(): string | null {
    return this.error;
  }

  /** Cached snapshot; no disk I/O on read. */
  snapshot(): Readonly<Settings> {
    return this._settings;
  }

  get settings(): Readonly<Settings> {
    return this._settings;
  }

  /** Subscribe to successful persisted updates; returns an unsubscribe function. */
  onChange(listener: SettingsChangeListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Validate, merge, atomically persist, then notify subscribers in write order. */
  update(input: unknown): Promise<Readonly<Settings>> {
    const run = this.writeChain.then(async () => {
      const patch = validateSettingsPatch(input);
      const previous = this._settings;
      const next: Readonly<Settings> = Object.freeze({ ...previous, ...patch });
      await writeSettingsFileAtomically(this.filePath, next);
      this._settings = next;
      this.status = 'loaded';
      this.error = null;
      for (const listener of [...this.listeners]) {
        try { listener(next, previous); } catch { /* listener failure must not undo persistence */ }
      }
      return next;
    });
    this.writeChain = run.then(() => undefined, () => undefined);
    return run;
  }

  private load(): void {
    try {
      const raw = readFileSync(this.filePath, 'utf8');
      this._settings = validateSettings(JSON.parse(raw));
      this.status = 'loaded';
      this.error = null;
    } catch (error) {
      this._settings = DEFAULT_SETTINGS;
      const code = (error as NodeJS.ErrnoException).code;
      this.status = code === 'ENOENT' ? 'missing' : 'invalid_fallback';
      this.error = code === 'ENOENT' ? null : (error instanceof Error ? error.message : String(error));
    }
  }
}
