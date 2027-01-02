/**
 * Chrome Manifest V3 validation for the Newtype Web MV3 adapter (Refs #374).
 *
 * The runtime never trusts an extension-packed manifest blindly: this module
 * validates the JSON shape and enforces a minimum-permission, http(s)-only
 * posture. Tests load extensions/web-mv3/manifest.json and pass it here.
 */
export type WebMv3ManifestErrorCode =
  | 'WEB_MV3_MANIFEST_VERSION'
  | 'WEB_MV3_MANIFEST_FIELD'
  | 'WEB_MV3_MANIFEST_UNSAFE_PATH'
  | 'WEB_MV3_MANIFEST_UNSAFE_MATCH'
  | 'WEB_MV3_MANIFEST_UNSAFE_PERMISSION'
  | 'WEB_MV3_MANIFEST_MISSING_BACKGROUND'
  | 'WEB_MV3_MANIFEST_MISSING_CONTENT_SCRIPT';

export class WebMv3ManifestError extends Error {
  readonly code: WebMv3ManifestErrorCode;

  constructor(code: WebMv3ManifestErrorCode, message: string) {
    super(code + ': ' + message);
    this.name = 'WebMv3ManifestError';
    this.code = code;
  }
}

export interface WebMv3ContentScript {
  readonly matches: readonly string[];
  readonly js: readonly string[];
  readonly css?: readonly string[];
  readonly run_at?: 'document_start' | 'document_end' | 'document_idle';
  readonly all_frames?: boolean;
  readonly world?: 'ISOLATED' | 'MAIN';
}

export interface WebMv3WebAccessibleResource {
  readonly resources: readonly string[];
  readonly matches?: readonly string[];
  readonly extension_ids?: readonly string[];
}

export interface WebMv3Manifest {
  readonly manifest_version: 3;
  readonly name: string;
  readonly version: string;
  readonly description?: string;
  readonly minimum_chrome_version?: string;
  readonly permissions: readonly string[];
  readonly host_permissions: readonly string[];
  readonly background: { readonly service_worker: string; readonly type?: 'module' };
  readonly content_scripts: readonly WebMv3ContentScript[];
  readonly web_accessible_resources?: readonly WebMv3WebAccessibleResource[];
  readonly action?: { readonly default_title?: string };
  readonly icons?: Readonly<Record<string, string>>;
  readonly options_ui?: { readonly page: string; readonly open_in_tab?: boolean };
}

/** Permissions this adapter may request (least privilege; no debugger/native host). */
export const WEB_MV3_ALLOWED_PERMISSIONS = Object.freeze([
  'activeTab',
  'scripting',
  'storage',
  'tabs',
  'webNavigation',
] as const);

/** Only ordinary web documents are captured (no file://, chrome:// or <all_urls>). */
export const WEB_MV3_ALLOWED_MATCHES = Object.freeze([
  'http://*/*',
  'https://*/*',
  'http://localhost/*',
  'http://127.0.0.1/*',
] as const);

const WEB_MV3_ALLOWED_HOST_PERMISSIONS = Object.freeze([
  'http://*/*',
  'https://*/*',
  'http://localhost/*',
  'http://127.0.0.1/*',
] as const);

const SAFE_PATH = /^(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+$/;
const RUN_AT_VALUES = ['document_start', 'document_end', 'document_idle'] as const;

function fail(code: WebMv3ManifestErrorCode, message: string): never {
  throw new WebMv3ManifestError(code, message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isSafeExtensionPath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) return false;
  if (value.startsWith('/') || value.includes('\\') || value.includes('..') || value.includes(':')) return false;
  return SAFE_PATH.test(value);
}

function assertStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    fail('WEB_MV3_MANIFEST_FIELD', label + ' must be an array of strings');
  }
  return value as string[];
}

function assertMatches(value: unknown, label: string): string[] {
  const matches = assertStringArray(value, label);
  if (matches.length === 0) fail('WEB_MV3_MANIFEST_FIELD', label + ' must not be empty');
  for (const match of matches) {
    if (!(WEB_MV3_ALLOWED_MATCHES as readonly string[]).includes(match)) {
      fail('WEB_MV3_MANIFEST_UNSAFE_MATCH', label + ' contains unsupported match pattern: ' + match);
    }
  }
  return [...matches];
}

function assertSafeFileList(value: unknown, label: string): string[] {
  const files = assertStringArray(value, label);
  if (files.length === 0) fail('WEB_MV3_MANIFEST_FIELD', label + ' must not be empty');
  for (const file of files) {
    if (!isSafeExtensionPath(file)) fail('WEB_MV3_MANIFEST_UNSAFE_PATH', label + ' has unsafe path: ' + file);
  }
  return [...files];
}

/**
 * Validate a parsed manifest.json object. Fail-closed on MV2 fields,
 * remote/unsafe paths, unsupported schemes or non-allowlisted permissions.
 */
export function validateWebMv3Manifest(value: unknown): WebMv3Manifest {
  if (!isRecord(value)) fail('WEB_MV3_MANIFEST_FIELD', 'manifest must be an object');
  if (value.manifest_version !== 3) fail('WEB_MV3_MANIFEST_VERSION', 'manifest_version must be 3');
  if (typeof value.name !== 'string' || value.name.trim().length === 0 || value.name.length > 75) {
    fail('WEB_MV3_MANIFEST_FIELD', 'name must be a non-empty string of at most 75 chars');
  }
  if (typeof value.version !== 'string' || !/^[0-9]+(?:\.[0-9]+){0,3}$/.test(value.version)) {
    fail('WEB_MV3_MANIFEST_FIELD', 'version must be a Chrome version string (digits and up to 3 dots)');
  }
  if (value.description !== undefined && (typeof value.description !== 'string' || value.description.length > 132)) {
    fail('WEB_MV3_MANIFEST_FIELD', 'description must be a string of at most 132 chars');
  }
  if (value.minimum_chrome_version !== undefined && typeof value.minimum_chrome_version !== 'string') {
    fail('WEB_MV3_MANIFEST_FIELD', 'minimum_chrome_version must be a string');
  }
  const permissions = value.permissions === undefined ? [] : assertStringArray(value.permissions, 'permissions');
  for (const permission of permissions) {
    if (!(WEB_MV3_ALLOWED_PERMISSIONS as readonly string[]).includes(permission)) {
      fail('WEB_MV3_MANIFEST_UNSAFE_PERMISSION', 'permission is not allowlisted: ' + permission);
    }
  }
  const hostPermissions = value.host_permissions === undefined
    ? []
    : assertMatches(value.host_permissions, 'host_permissions');
  for (const host of hostPermissions) {
    if (!(WEB_MV3_ALLOWED_HOST_PERMISSIONS as readonly string[]).includes(host)) {
      fail('WEB_MV3_MANIFEST_UNSAFE_MATCH', 'host_permission is not allowlisted: ' + host);
    }
  }
  if (!isRecord(value.background)) {
    fail('WEB_MV3_MANIFEST_MISSING_BACKGROUND', 'MV3 requires background.service_worker');
  }
  if (value.background.scripts !== undefined || value.background.page !== undefined) {
    fail('WEB_MV3_MANIFEST_FIELD', 'MV2 background.scripts/page is not allowed in MV3');
  }
  const serviceWorker = value.background.service_worker;
  if (!isSafeExtensionPath(serviceWorker)) {
    fail('WEB_MV3_MANIFEST_UNSAFE_PATH', 'background.service_worker must be a safe relative path');
  }
  const backgroundType = value.background.type;
  if (backgroundType !== undefined && backgroundType !== 'module') {
    fail('WEB_MV3_MANIFEST_FIELD', 'background.type must be "module" when present');
  }
  if (!Array.isArray(value.content_scripts) || value.content_scripts.length === 0) {
    fail('WEB_MV3_MANIFEST_MISSING_CONTENT_SCRIPT', 'content_scripts must be a non-empty array');
  }
  const contentScripts: WebMv3ContentScript[] = value.content_scripts.map((entry, index) => {
    if (!isRecord(entry)) fail('WEB_MV3_MANIFEST_FIELD', 'content_scripts[' + index + '] must be an object');
    const matches = assertMatches(entry.matches, 'content_scripts[' + index + '].matches');
    const js = assertSafeFileList(entry.js, 'content_scripts[' + index + '].js');
    const css = entry.css === undefined ? undefined : assertSafeFileList(entry.css, 'content_scripts[' + index + '].css');
    if (entry.run_at !== undefined && !(RUN_AT_VALUES as readonly string[]).includes(entry.run_at as string)) {
      fail('WEB_MV3_MANIFEST_FIELD', 'content_scripts[' + index + '].run_at is invalid');
    }
    if (entry.all_frames !== undefined && typeof entry.all_frames !== 'boolean') {
      fail('WEB_MV3_MANIFEST_FIELD', 'content_scripts[' + index + '].all_frames must be a boolean');
    }
    if (entry.world !== undefined && entry.world !== 'ISOLATED' && entry.world !== 'MAIN') {
      fail('WEB_MV3_MANIFEST_FIELD', 'content_scripts[' + index + '].world is invalid');
    }
    return {
      matches,
      js,
      ...(css !== undefined ? { css } : {}),
      ...(entry.run_at !== undefined ? { run_at: entry.run_at as WebMv3ContentScript['run_at'] } : {}),
      ...(entry.all_frames !== undefined ? { all_frames: entry.all_frames as boolean } : {}),
      ...(entry.world !== undefined ? { world: entry.world as 'ISOLATED' | 'MAIN' } : {}),
    };
  });

  let webAccessible: WebMv3WebAccessibleResource[] | undefined;
  if (value.web_accessible_resources !== undefined) {
    if (!Array.isArray(value.web_accessible_resources)) {
      fail('WEB_MV3_MANIFEST_FIELD', 'web_accessible_resources must be an array');
    }
    webAccessible = value.web_accessible_resources.map((entry, index) => {
      const label = 'web_accessible_resources[' + index + ']';
      if (!isRecord(entry)) fail('WEB_MV3_MANIFEST_FIELD', label + ' must be an object');
      const resources = assertSafeFileList(entry.resources, label + '.resources');
      const matches = entry.matches === undefined ? undefined : assertMatches(entry.matches, label + '.matches');
      const extensionIds = entry.extension_ids === undefined
        ? undefined
        : assertStringArray(entry.extension_ids, label + '.extension_ids');
      if (matches === undefined && extensionIds === undefined) {
        fail('WEB_MV3_MANIFEST_FIELD', label + ' requires matches or extension_ids');
      }
      return {
        resources,
        ...(matches !== undefined ? { matches } : {}),
        ...(extensionIds !== undefined ? { extension_ids: extensionIds } : {}),
      };
    });
  }

  let icons: Record<string, string> | undefined;
  if (value.icons !== undefined) {
    if (!isRecord(value.icons)) fail('WEB_MV3_MANIFEST_FIELD', 'icons must be an object');
    icons = {};
    for (const [size, path] of Object.entries(value.icons)) {
      if (!/^[0-9]+$/.test(size) || !isSafeExtensionPath(path)) {
        fail('WEB_MV3_MANIFEST_UNSAFE_PATH', 'icons has an invalid size or unsafe path');
      }
      icons[size] = path;
    }
  }
  let action: { default_title?: string } | undefined;
  if (value.action !== undefined) {
    if (!isRecord(value.action)) fail('WEB_MV3_MANIFEST_FIELD', 'action must be an object');
    action = value.action.default_title === undefined
      ? {}
      : { default_title: String(value.action.default_title) };
  }
  let optionsUi: { page: string; open_in_tab?: boolean } | undefined;
  if (value.options_ui !== undefined) {
    if (!isRecord(value.options_ui) || !isSafeExtensionPath(value.options_ui.page)) {
      fail('WEB_MV3_MANIFEST_UNSAFE_PATH', 'options_ui.page must be a safe relative path');
    }
    optionsUi = {
      page: value.options_ui.page,
      ...(value.options_ui.open_in_tab !== undefined ? { open_in_tab: value.options_ui.open_in_tab === true } : {}),
    };
  }

  return {
    manifest_version: 3,
    name: value.name,
    version: value.version,
    ...(value.description !== undefined ? { description: value.description } : {}),
    ...(value.minimum_chrome_version !== undefined ? { minimum_chrome_version: value.minimum_chrome_version } : {}),
    permissions: [...permissions],
    host_permissions: [...hostPermissions],
    background: {
      service_worker: serviceWorker,
      ...(backgroundType === 'module' ? { type: 'module' as const } : {}),
    },
    content_scripts: contentScripts,
    ...(webAccessible !== undefined ? { web_accessible_resources: webAccessible } : {}),
    ...(action !== undefined ? { action } : {}),
    ...(icons !== undefined ? { icons } : {}),
    ...(optionsUi !== undefined ? { options_ui: optionsUi } : {}),
  };
}

/**
 * Collect every relative file the manifest references (used by tests to
 * ensure the extension skeleton is complete on disk).
 */
export function listWebMv3ManifestFiles(manifest: WebMv3Manifest): string[] {
  const files = new Set<string>();
  files.add(manifest.background.service_worker);
  for (const script of manifest.content_scripts) {
    for (const js of script.js) files.add(js);
    for (const css of script.css ?? []) files.add(css);
  }
  for (const entry of manifest.web_accessible_resources ?? []) {
    for (const resource of entry.resources) files.add(resource);
  }
  for (const icon of Object.values(manifest.icons ?? {})) files.add(icon);
  if (manifest.options_ui) files.add(manifest.options_ui.page);
  return [...files].sort();
}
