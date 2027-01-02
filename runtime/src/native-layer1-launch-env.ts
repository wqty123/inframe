/**
 * Launch-environment plumbing for the opt-in Spatial Ink EDIT focus-proxy (#428/#434).
 *
 * The persisted `spatialInkEditFocusProxy` setting is resolved through the canonical
 * settings store (its existing env > file > default precedence applies). The child
 * daemon environment is then made deterministic: false removes both legacy flags
 * even when inherited, while true forces both to exactly '1'.
 */
import { NewtypeSettingsStore } from './settings.js';

export const NATIVE_LAYER1_FOCUS_PROXY_ENV_KEYS = [
  'NEWTYPE_TSF_FOCUS_PROXY',
  'NEWTYPE_TSF_FOCUS_PROXY_BARE',
] as const;

export type NativeLayer1FocusProxyEnvKey = typeof NATIVE_LAYER1_FOCUS_PROXY_ENV_KEYS[number];

/** Return a fresh spawn env; never mutate the caller's base environment. */
export function buildNativeLayer1SpawnEnv(
  spatialInkEditFocusProxy: boolean,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of NATIVE_LAYER1_FOCUS_PROXY_ENV_KEYS) delete env[key];
  if (spatialInkEditFocusProxy === true) {
    for (const key of NATIVE_LAYER1_FOCUS_PROXY_ENV_KEYS) env[key] = '1';
  }
  return env;
}

/** Resolve the effective opt-in flag using the canonical settings semantics (env > file > default). */
export function readSpatialInkEditFocusProxySetting(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    const snapshot = new NewtypeSettingsStore({ env: { ...env } }).snapshot();
    return snapshot.settings.spatialInkEditFocusProxy === true;
  } catch {
    // Fail closed: unreadable settings must never turn the proxy on.
    return false;
  }
}

/** Resolve the persisted setting and build the complete child environment in one call. */
export function buildNativeLayer1SpawnEnvFromSettings(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return buildNativeLayer1SpawnEnv(readSpatialInkEditFocusProxySetting(env), env);
}
