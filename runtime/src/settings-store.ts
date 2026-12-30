import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_INFRAME_SETTINGS,
  DEFAULT_INFRAME_HTTP_PORT,
  INFRAME_SETTINGS_FILE_NAME,
  InframeSettingsStore,
  SettingsValidationError,
  parseInframeSettingsPatch,
  type InframePermissionMode,
  type InframeSettingsPatch,
  type InframeSettingsSnapshot,
} from './settings.js';

/** Slice 2: the existing settings.ts store is the one local JSON persistence engine. */
export const SETTINGS_SCHEMA_VERSION = 1;
export const SETTINGS_FILE_NAME = INFRAME_SETTINGS_FILE_NAME;
export const SETTINGS_SERVER_DEFAULT_PORT = 39272;
export const PERMISSION_MODES = ['read_only', 'confirm_writes', 'full_access'] as const;
export type PermissionMode = InframePermissionMode;
export const SETTINGS_TOGGLE_KEYS = [
  'gaze', 'gazeSidecar', 'reflexInk', 'ambientTyping', 'ambientMouse', 'ambientClick',
] as const;
export type SettingsToggleKey = (typeof SETTINGS_TOGGLE_KEYS)[number];
export const SETTINGS_KEYS = [...SETTINGS_TOGGLE_KEYS, 'permissionMode', 'mcpPort'] as const;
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

function fromLegacySettings(settings: InframeSettingsSnapshot['settings'], mcpPort: number): Readonly<Settings> {
  return Object.freeze({
    gaze: settings.gazeEnabled,
    gazeSidecar: settings.gazeSidecarEnabled,
    reflexInk: settings.reflexInkEnabled,
    ambientTyping: settings.ambientTyping,
    ambientMouse: settings.ambientMouse,
    ambientClick: settings.ambientClick,
    permissionMode: settings.permissionMode,
    mcpPort,
  });
}

export const DEFAULT_SETTINGS: Readonly<Settings> = Object.freeze({
  gaze: DEFAULT_INFRAME_SETTINGS.gazeEnabled,
  gazeSidecar: DEFAULT_INFRAME_SETTINGS.gazeSidecarEnabled,
  reflexInk: DEFAULT_INFRAME_SETTINGS.reflexInkEnabled,
  ambientTyping: DEFAULT_INFRAME_SETTINGS.ambientTyping,
  ambientMouse: DEFAULT_INFRAME_SETTINGS.ambientMouse,
  ambientClick: DEFAULT_INFRAME_SETTINGS.ambientClick,
  permissionMode: DEFAULT_INFRAME_SETTINGS.permissionMode,
  mcpPort: DEFAULT_INFRAME_HTTP_PORT,
});

export { SettingsValidationError };
export function isSettingsKey(key: string): key is SettingKey {
  return (SETTINGS_KEYS as readonly string[]).includes(key);
}

function toLegacyPatch(patch: SettingsPatch): InframeSettingsPatch {
  const out: Record<string, unknown> = {};
  if (patch.gaze !== undefined) out.gazeEnabled = patch.gaze;
  if (patch.gazeSidecar !== undefined) out.gazeSidecarEnabled = patch.gazeSidecar;
  if (patch.reflexInk !== undefined) out.reflexInkEnabled = patch.reflexInk;
  if (patch.ambientTyping !== undefined) out.ambientTyping = patch.ambientTyping;
  if (patch.ambientMouse !== undefined) out.ambientMouse = patch.ambientMouse;
  if (patch.ambientClick !== undefined) out.ambientClick = patch.ambientClick;
  if (patch.permissionMode !== undefined) out.permissionMode = patch.permissionMode;
  if (patch.mcpPort !== undefined) out.mcpPort = patch.mcpPort;
  return out as InframeSettingsPatch;
}

/** Adapter for the legacy settings schema; the legacy validator remains the authority. */
export function validateSettingsPatch(input: unknown): SettingsPatch {
  if (input !== null && typeof input === 'object' && !Array.isArray(input) && Object.prototype.hasOwnProperty.call(input, 'httpPort')) {
    throw new SettingsValidationError('httpPort is read-only; use mcpPort or --port and restart', ['httpPort: read-only (changes apply on next start)']);
  }
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new SettingsValidationError('invalid settings payload', ['settings patch must be a JSON object']);
  }
  const raw = input as Record<string, unknown>;
  const legacyInput: Record<string, unknown> = {};
  for (const key of Object.keys(raw)) {
    const value = raw[key];
    if (key === 'gaze') legacyInput.gazeEnabled = value;
    else if (key === 'gazeSidecar') legacyInput.gazeSidecarEnabled = value;
    else if (key === 'reflexInk') legacyInput.reflexInkEnabled = value;
    else if (key === 'permissionMode' || key === 'ambientTyping' || key === 'ambientMouse' || key === 'ambientClick' || key === 'mcpPort') legacyInput[key] = value;
    else legacyInput[key] = value; // let the canonical validator report unknown keys
  }
  const parsed = parseInframeSettingsPatch(legacyInput);
  const patch: { -readonly [K in keyof Settings]?: Settings[K] } = {};
  if (parsed.gazeEnabled !== undefined) patch.gaze = parsed.gazeEnabled;
  if (parsed.gazeSidecarEnabled !== undefined) patch.gazeSidecar = parsed.gazeSidecarEnabled;
  if (parsed.reflexInkEnabled !== undefined) patch.reflexInk = parsed.reflexInkEnabled;
  if (parsed.ambientTyping !== undefined) patch.ambientTyping = parsed.ambientTyping;
  if (parsed.ambientMouse !== undefined) patch.ambientMouse = parsed.ambientMouse;
  if (parsed.ambientClick !== undefined) patch.ambientClick = parsed.ambientClick;
  if (parsed.permissionMode !== undefined) patch.permissionMode = parsed.permissionMode;
  if (parsed.mcpPort !== undefined) patch.mcpPort = parsed.mcpPort;
  return Object.freeze(patch);
}

export function validateSettings(input: unknown): Settings {
  const patch = validateSettingsPatch(input);
  if (Object.keys(patch).length !== SETTINGS_KEYS.length) {
    throw new SettingsValidationError('settings object must contain every setting');
  }
  return Object.freeze({ ...DEFAULT_SETTINGS, ...patch });
}

/** Same default JSON file as existing runtime (single source). */
export function defaultSettingsPath(env: NodeJS.ProcessEnv = process.env): string {
  const dataDir = env.INFRAME_DATA_DIR?.trim() || join(homedir(), '.inframe');
  return join(dataDir, SETTINGS_FILE_NAME);
}

export type SettingsLoadStatus = 'missing' | 'loaded' | 'invalid_fallback';
export type SettingsChangeListener = (settings: Readonly<Settings>, previous: Readonly<Settings>) => void;
export interface SettingsStoreOptions {
  readonly filePath?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Share the exact canonical store used by the runtime/CLI. */
  readonly legacyStore?: InframeSettingsStore;
  readonly cliPermissionMode?: PermissionMode;
}

/** New-name facade over InframeSettingsStore; it adds no persistence implementation. */
export class SettingsStore {
  readonly legacy: InframeSettingsStore;
  private previousMapped: Readonly<Settings>;
  constructor(options: SettingsStoreOptions = {}) {
    this.legacy = options.legacyStore ?? new InframeSettingsStore({
      ...(options.filePath !== undefined ? { filePath: options.filePath } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.cliPermissionMode !== undefined ? { cliPermissionMode: options.cliPermissionMode } : {}),
    });
    this.previousMapped = fromLegacySettings(this.legacy.snapshot().settings, this.legacy.snapshot().mcpPort);
  }
  get filePath(): string { return this.legacy.filePath; }
  get loadStatus(): SettingsLoadStatus { return this.legacy.snapshot().loadStatus; }
  get loadError(): string | null { return this.legacy.snapshot().loadError; }
  snapshot(): Readonly<Settings> {
    const snap = this.legacy.snapshot();
    return fromLegacySettings(snap.settings, snap.mcpPort);
  }
  get settings(): Readonly<Settings> { return this.snapshot(); }
  onChange(listener: SettingsChangeListener): () => void {
    return this.legacy.onChange((snapshot) => {
      const next = fromLegacySettings(snapshot.settings, snapshot.mcpPort);
      const previous = this.previousMapped;
      this.previousMapped = next;
      try { listener(next, previous); } catch { /* listener errors must not undo persistence */ }
    });
  }
  async update(input: unknown): Promise<Readonly<Settings>> {
    const patch = validateSettingsPatch(input);
    const updated = await this.legacy.update(toLegacyPatch(patch));
    const next = fromLegacySettings(updated.settings, updated.mcpPort);
    this.previousMapped = next;
    return next;
  }
}
