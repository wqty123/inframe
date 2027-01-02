/**
 * Shared Edge browser-version gate: compare the parsed Edge major against a floor.
 * The default floor is deliberately a range (>=120), not a single pinned version.
 * NEWTYPE_MIN_EDGE_MAJOR overrides the floor for diagnostics.
 */
export const DEFAULT_MIN_EDGE_MAJOR = 120;
export const MIN_EDGE_MAJOR_ENV = 'NEWTYPE_MIN_EDGE_MAJOR';

export function parseEdgeMajor(product) {
  const match = /(?:^|\s)Edg\/(\d+)(?:\.|$|\s)/.exec(String(product || '').trim());
  return match ? Number(match[1]) : null;
}
export function minEdgeMajor(env = process.env) {
  const raw = env ? env[MIN_EDGE_MAJOR_ENV] : undefined;
  const parsed = Number.parseInt(String(raw ?? ''), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_MIN_EDGE_MAJOR;
}
export function edgeVersionGate(product, env = process.env) {
  const major = parseEdgeMajor(product);
  return major !== null && major >= minEdgeMajor(env);
}
/** Empty string means supported; otherwise a concise actionable reason. */
export function edgeVersionGateReason(product, env = process.env) {
  const floor = minEdgeMajor(env); const major = parseEdgeMajor(product);
  if (major === null) return 'browser product is not Edge (expected Edg/<major> >= ' + floor + '): ' + String(product);
  if (major < floor) return 'Edge major ' + major + ' is below minimum ' + floor + ' (product: ' + String(product) + ')';
  return '';
}
