// #126 compatibility: primary identifiers are NEWTYPE_*, old INFRAME_* names
// are read as aliases when the new name is absent. New names always win.
const LEGACY_PREFIX = 'INFRAME_';
const PRIMARY_PREFIX = 'NEWTYPE_';

export function applyLegacyEnvAliases(env: NodeJS.ProcessEnv = process.env): string[] {
  const aliased: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || !key.startsWith(LEGACY_PREFIX)) continue;
    const target = PRIMARY_PREFIX + key.slice(LEGACY_PREFIX.length);
    if (env[target] === undefined) { env[target] = value; aliased.push(target); }
  }
  return aliased;
}

/** Importing this module is enough to keep old developer scripts usable in this process. */
applyLegacyEnvAliases();
