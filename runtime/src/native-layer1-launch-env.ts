/**
 * Launch-environment plumbing for the default-enabled Spatial Ink EDIT focus-proxy (#428/#434).
 *
 * The persisted `spatialInkEditFocusProxy` setting is the launch authority
 * (#452). Its default is enabled after the d0f6668 promotion; an explicit false
 * clears inherited NEWTYPE_TSF_FOCUS_PROXY* flags and cannot be turned on by
 * inheritance. Persisted true injects both flags as exactly '1' for the child.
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

/** Resolve only the persisted setting (default true); inherited focus-proxy env must not override it. */
export function readSpatialInkEditFocusProxySetting(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    const snapshot = new NewtypeSettingsStore({ env: { ...env } }).snapshot();
    return snapshot.persisted.spatialInkEditFocusProxy === true;
  } catch {
    // Fail closed: unreadable settings must never turn the proxy on.
    return false;
  }
}

/** Resolve the persisted setting and build the complete child environment in one call. */
export function buildNativeLayer1SpawnEnvFromSettings(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return buildNativeLayer1SpawnEnv(readSpatialInkEditFocusProxySetting(env), env);
}
