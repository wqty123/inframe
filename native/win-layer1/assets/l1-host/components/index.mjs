/**
 * Default Newtype UI component catalog entry point (issue #342).
 * New files/definitions are hot-reloadable ES modules; host wiring can import
 * { catalog, createDefaultCatalog } without rebuilding the native binary.
 */
import { createCatalog } from './catalog.mjs';
import { inlineMaskTextDefinition } from './inline_mask_text.mjs';
import { widgetDefinitions } from './widgets.mjs';

export * from './catalog.mjs';
export * from './inline_mask_text.mjs';
export * from './widgets.mjs';

export function createDefaultCatalog(extraDefinitions = []) {
  return createCatalog([inlineMaskTextDefinition, ...widgetDefinitions, ...extraDefinitions]);
}

export const catalog = createDefaultCatalog();
export default catalog;
