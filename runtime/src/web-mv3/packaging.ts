/**
 * Build an unpacked Chrome/Edge MV3 extension directory from extensions/web-mv3
 * (Refs #374). Runs after `npm run build` so the manifest validator in this same
 * package is used; the normalized validated manifest is what Chrome loads.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { listWebMv3ManifestFiles, validateWebMv3Manifest, type WebMv3Manifest } from './manifest.js';

export interface WebMv3UnpackedBuildOptions {
  readonly sourceDir: string;
  readonly outDir: string;
}

export interface WebMv3UnpackedBuildResult {
  readonly sourceDir: string;
  readonly outDir: string;
  readonly manifest: WebMv3Manifest;
  /** Relative referenced files verified inside the built extension. */
  readonly files: readonly string[];
  readonly manifestJson: string;
  readonly totalReferencedBytes: number;
}

/**
 * Validate the source manifest, copy extension assets, then write the validated
 * (normalized) manifest back. Fails before an artifact is usable if the manifest
 * references a missing file or an unsafe path.
 */
export function buildWebMv3UnpackedExtension(options: WebMv3UnpackedBuildOptions): WebMv3UnpackedBuildResult {
  const sourceDir = resolve(options.sourceDir);
  const outDir = resolve(options.outDir);
  if (outDir === sourceDir || outDir.startsWith(sourceDir + sep)) {
    throw new Error('web-mv3: outDir must not be the source extension directory or inside it');
  }
  const raw = JSON.parse(readFileSync(join(sourceDir, 'manifest.json'), 'utf8')) as unknown;
  const manifest = validateWebMv3Manifest(raw);
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const sourceManifest = join(sourceDir, 'manifest.json');
  cpSync(sourceDir, outDir, {
    recursive: true,
    force: true,
    filter: (source) => resolve(source) !== sourceManifest,
  });
  const manifestJson = JSON.stringify(manifest, null, 2) + '\n';
  writeFileSync(join(outDir, 'manifest.json'), manifestJson, 'utf8');
  const files = listWebMv3ManifestFiles(manifest);
  let totalReferencedBytes = 0;
  for (const file of files) {
    const path = join(outDir, file);
    if (!existsSync(path) || !statSync(path).isFile()) {
      throw new Error('web-mv3: built extension is missing referenced file: ' + file);
    }
    totalReferencedBytes += statSync(path).size;
  }
  return { sourceDir, outDir, manifest, files, manifestJson, totalReferencedBytes };
}
