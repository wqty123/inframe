import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  UNIVERSAL_MCP_TOOL_NAMES,
  NewtypeRuntime,
  createNewtypeMcpServer,
  adaptInlineMaskTextPaintOp,
  measurePerceptualPair,
  parseInlineMaskTextPadding,
  planInlineMaskTextProps,
  planLiveOverlayTypeset,
  samplePerceptualBackground,
  validateWebMv3Manifest,
  listWebMv3ManifestFiles,
  buildWebMv3UnpackedExtension,
  type LiveOverlayTypesetPlan,
  type LiveOverlayTypesetRequest,
  type InlineMaskTextAdaptiveOptions,
  type PerceptualBackground,
  type PaintOp,
} from '../src/index.js';
import * as inlineTypesetContract from '../src/inline-mask-text-typeset.js';
import * as liveTypesetContract from '../src/live-overlay-typeset.js';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const extensionSourceDir = join(repoRoot, 'extensions', 'web-mv3');
const pythonAuditPath = join(repoRoot, 'scripts', 'hwnd_zero_system_border_audit.py');

type Rgb = readonly [number, number, number];
type CssColor = { readonly r: number; readonly g: number; readonly b: number; readonly a: number };

function parseCssColor(value: string): CssColor {
  if (value.trim() === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };
  const match = /^rgba?\(([^)]+)\)$/.exec(value.trim());
  if (!match) throw new Error('expected rgb()/rgba() CSS color, got ' + value);
  const parts = match[1]!.split(',').map((part) => Number(part.trim()));
  if (parts.length !== 3 && parts.length !== 4) throw new Error('bad CSS color part count: ' + value);
  if (!parts.every((part) => Number.isFinite(part))) throw new Error('non-finite CSS color: ' + value);
  return { r: parts[0]!, g: parts[1]!, b: parts[2]!, a: parts[3] ?? 1 };
}

function blend(background: Rgb, plate: Rgb, alpha: number): Rgb {
  const a = Math.min(1, Math.max(0, alpha));
  return [
    background[0] + (plate[0] - background[0]) * a,
    background[1] + (plate[1] - background[1]) * a,
    background[2] + (plate[2] - background[2]) * a,
  ];
}

/** Independent OKLCH/OKLab check of the concrete CSS style, not only solver fields. */
function assertConcreteOklch(plan: LiveOverlayTypesetPlan, background: PerceptualBackground, label: string): void {
  assert.equal(plan.ok, true, label + ' must be ok');
  assert.equal(plan.fits, true, label + ' must fit');
  assert.equal(plan.contrast.ok, true, label + ' contrast.ok');
  assert.ok(plan.contrast.minDeltaE >= 0.5 - 1e-9, label + ' minDeltaE ' + plan.contrast.minDeltaE);
  assert.ok(plan.contrast.minDeltaL >= 0.25 - 1e-9, label + ' minDeltaL ' + plan.contrast.minDeltaL);

  const foreground = parseCssColor(plan.style.textColor);
  assert.equal(foreground.a, 1, label + ' foreground must be fully opaque');
  const stylePlate = parseCssColor(plan.style.backgroundColor);
  if (plan.contrast.plate === null) {
    assert.equal(stylePlate.a, 0, label + ' no plate => transparent style background');
  } else {
    assert.ok(Math.abs(stylePlate.a - plan.contrast.plate.alpha) <= 0.002, label + ' style plate alpha');
    assert.deepEqual([stylePlate.r, stylePlate.g, stylePlate.b], [...plan.contrast.plate.rgb], label + ' style plate rgb');
  }

  const samples = samplePerceptualBackground(background);
  assert.ok(samples && samples.length > 0, label + ' background must sample');
  const plate = plan.contrast.plate;
  for (const sample of samples) {
    const effective: Rgb = plate === null ? sample.rgb : blend(sample.rgb, plate.rgb, plate.alpha);
    const measured = measurePerceptualPair([foreground.r, foreground.g, foreground.b], effective);
    assert.ok(measured, label + ' independent OKLCH measurement');
    assert.ok(measured.deltaE >= 0.5 - 1e-9, label + ' measured deltaE ' + measured.deltaE);
    assert.ok(measured.deltaL >= 0.25 - 1e-9, label + ' measured deltaL ' + measured.deltaL);
  }
}

test('README P1 gate: compiled MCP server exposes exactly the four top-level primitives', async () => {
  const expected = [
    'newtype.observe', 'newtype.paint', 'newtype.act', 'newtype.recall',
  ].sort();
  assert.equal(UNIVERSAL_MCP_TOOL_NAMES.length, 4);
  assert.deepEqual([...UNIVERSAL_MCP_TOOL_NAMES].sort(), expected);
  assert.equal(new Set(UNIVERSAL_MCP_TOOL_NAMES).size, 4);

  const runtime = new NewtypeRuntime();
  const server = createNewtypeMcpServer(runtime, {});
  const registered = Object.keys((server as unknown as {
    _registeredTools: Record<string, unknown>;
  })._registeredTools).sort();
  assert.deepEqual(registered, expected, 'actual McpServer registry must not gain a fifth top-level tool');
  assert.equal(registered.length, 4, 'no accidental extra or missing top-level MCP tool');
  assert.ok(registered.every((name) => name.startsWith('newtype.')));
  assert.equal(new Set(registered).size, 4);
});

test('README P1 gate: typeset exports and light/dark/gradient/texture OKLCH invariants hold', () => {
  assert.equal(typeof inlineTypesetContract.planInlineMaskTextProps, 'function');
  assert.equal(typeof inlineTypesetContract.adaptInlineMaskTextPaintOp, 'function');
  assert.equal(typeof inlineTypesetContract.parseInlineMaskTextPadding, 'function');
  assert.equal(typeof liveTypesetContract.planLiveOverlayTypeset, 'function');
  assert.deepEqual(parseInlineMaskTextPadding({}, 18).toString(), '0');
  assert.deepEqual(parseInlineMaskTextPadding('6px 14px', 18), { top: 6, right: 14, bottom: 6, left: 14 });
  assert.equal(parseInlineMaskTextPadding('bad; injection', 18), 0);

  const text = 'Readable overlay text across a mixed light and dark background for every sample.';
  const cases: Array<{ readonly name: string; readonly background: PerceptualBackground; readonly strategy: 'foreground_only' | 'plate' }> = [
    { name: 'light-solid', background: [238, 242, 255], strategy: 'foreground_only' },
    { name: 'dark-solid', background: [15, 23, 42], strategy: 'foreground_only' },
    { name: 'mid-solid-needs-plate', background: [128, 128, 128], strategy: 'plate' },
    { name: 'gradient-light-dark', background: { kind: 'gradient', stops: [{ rgb: [10, 10, 10] }, { rgb: [250, 250, 250] }] }, strategy: 'plate' },
    { name: 'checker-texture', background: { kind: 'texture', tile: [[[0, 0, 0], [250, 250, 250]], [[250, 250, 250], [0, 0, 0]]] }, strategy: 'plate' },
  ];
  const inlineOptions: InlineMaskTextAdaptiveOptions = { minFontSize: 10, minLineHeight: 1.15 };

  for (const entry of cases) {
    const request: LiveOverlayTypesetRequest = {
      text, width: 346, height: 70, padding: 0, borderPx: 0,
      fontSize: 18, minFontSize: 10, lineHeight: 1.45, minLineHeight: 1.15,
      background: entry.background,
    };
    const live = planLiveOverlayTypeset(request);
    if (live === null) throw new Error('live typeset plan missing for ' + entry.name);
    assert.equal(live.contrast.strategy, entry.strategy, entry.name + ' strategy');
    assert.ok(live.style.fontSize >= 10, entry.name + ' hard 10px font floor');
    assert.ok(live.style.lineHeight >= 1, entry.name + ' line-height floor');
    assertConcreteOklch(live, entry.background, 'live/' + entry.name);

    const inline = planInlineMaskTextProps({ text, fontSize: 18, lineHeight: 1.45, padding: 0 }, 346, 70, entry.background, inlineOptions);
    if (inline === null) throw new Error('inline_mask_text plan missing for ' + entry.name);
    assert.equal(inline.typeset.ok, true, entry.name + ' inline typeset ok');
    assert.equal(inline.contrast.ok, true, entry.name + ' inline contrast ok');
    assert.equal(inline.props.textColor, live.style.textColor, entry.name + ' inline/live ink agree');
    assert.equal(inline.props.backgroundColor, live.style.backgroundColor, entry.name + ' inline/live background agree');
    assert.equal(inline.props.fontSize, live.style.fontSize, entry.name + ' inline/live font agree');
    assert.equal(inline.props.lineHeight, live.style.lineHeight, entry.name + ' inline/live line-height agree');
    assert.ok(inline.contrast.minDeltaE >= 0.5 - 1e-9 && inline.contrast.minDeltaL >= 0.25 - 1e-9, entry.name + ' inline contrast invariants');
  }

  assert.equal(planLiveOverlayTypeset({ text, width: 100, height: 100, background: [300, 0, 0] as unknown as Rgb }), null,
    'invalid sRGB background must fail closed');
  const tiny = planLiveOverlayTypeset({ text, width: 24, height: 16, background: [255, 255, 255] });
  assert.ok(tiny);
  assert.equal(tiny.ok, false, 'an impossible box must not claim a readable fit');

  const original: PaintOp = {
    op: 'upsert', id: 'p1-inline-gate', rect: { x: 160, y: 480, width: 346, height: 70 }, kind: 'diagram', content: '',
    diagram: { format: 'ui_catalog', content: JSON.stringify({ type: 'inline_mask_text', props: { text, fontSize: 18, autoFit: true, padding: 0 } }) },
  } as PaintOp;
  const adapted = adaptInlineMaskTextPaintOp(original, [238, 242, 255]);
  assert.notEqual(adapted, original, 'autoFit inline_mask_text must be adapted through the real export');
  if (adapted.op !== 'upsert' || !adapted.diagram || typeof adapted.diagram.content !== 'string') assert.fail('adapted diagram missing');
  const parsed = JSON.parse(adapted.diagram.content) as { type: string; props: Record<string, unknown> };
  assert.equal(parsed.type, 'inline_mask_text');
  assert.equal(parsed.props.textColor, 'rgb(20, 20, 20)');
  assert.equal(parsed.props.backgroundColor, 'transparent');
});

function localReferencesIn(source: string): string[] {
  const refs = new Set<string>();
  for (const match of source.matchAll(/chrome\.runtime\.getURL\(\s*['"]([^'"]+)['"]\s*\)/g)) refs.add(match[1]!);
  for (const match of source.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) refs.add(match[1]!);
  for (const match of source.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)) refs.add(match[1]!);
  return [...refs].filter((ref) => !/^(?:chrome-extension|https?|data|blob):/.test(ref));
}

test('README P1 gate: built MV3 manifest is valid and all referenced files/chunks exist', () => {
  const sourceManifestPath = join(extensionSourceDir, 'manifest.json');
  assert.ok(existsSync(sourceManifestPath), 'source extensions/web-mv3/manifest.json missing');
  const scratchRoot = mkdtempSync(join(tmpdir(), 'newtype-p1-mv3-gate-'));
  const outDir = join(scratchRoot, 'web-mv3-extension');
  try {
    const builtResult = buildWebMv3UnpackedExtension({ sourceDir: extensionSourceDir, outDir });
    const builtManifestPath = join(outDir, 'manifest.json');
    assert.ok(existsSync(builtManifestPath), 'real build did not emit built manifest');

    const sourceRaw = JSON.parse(readFileSync(sourceManifestPath, 'utf8')) as Record<string, unknown>;
    const builtRaw = JSON.parse(readFileSync(builtManifestPath, 'utf8')) as Record<string, unknown>;
    const sourceManifest = validateWebMv3Manifest(sourceRaw);
    const builtManifest = validateWebMv3Manifest(builtRaw);
    assert.equal(sourceManifest.manifest_version, 3);
    assert.equal(builtManifest.manifest_version, 3);
    assert.deepEqual(builtManifest, sourceManifest, 'built manifest must match validated source manifest');
    assert.deepEqual(builtResult.manifest, builtManifest);
    assert.equal(builtManifest.background.service_worker, 'service-worker.js');
    assert.equal(builtManifest.content_scripts[0]?.js[0], 'content-loader.js');
    assert.ok((builtManifest.web_accessible_resources ?? []).some((entry) => entry.resources.includes('content.js')));

    const sourceFiles = listWebMv3ManifestFiles(sourceManifest);
    const builtFiles = listWebMv3ManifestFiles(builtManifest);
    assert.deepEqual(builtFiles, sourceFiles);
    assert.deepEqual([...builtResult.files].sort(), builtFiles);
    assert.ok(builtFiles.includes('content.js'), 'vendor/module content.js chunk must be declared');
    assert.ok(builtFiles.includes('content-loader.js'));
    assert.ok(builtFiles.includes('service-worker.js'));
    for (const relativePath of builtFiles) {
      const sourcePath = join(extensionSourceDir, relativePath);
      const builtPath = join(outDir, relativePath);
      assert.ok(existsSync(builtPath), 'built manifest references missing file: ' + relativePath);
      assert.ok(existsSync(sourcePath), 'source manifest references missing file: ' + relativePath);
      const stat = statSync(builtPath);
      assert.ok(stat.isFile() && stat.size > 0, 'manifest file is empty: ' + relativePath);
      assert.deepEqual(readFileSync(builtPath), readFileSync(sourcePath), 'built file differs from source: ' + relativePath);
    }

    let checkedLocalReferences = 0;
    for (const file of readdirSync(outDir)) {
      if (!file.endsWith('.js')) continue;
      const text = readFileSync(join(outDir, file), 'utf8');
      for (const ref of localReferencesIn(text)) {
        const target = ref.startsWith('.') ? resolve(dirname(join(outDir, file)), ref) : resolve(outDir, ref);
        assert.ok(existsSync(target), file + ' references missing local chunk: ' + ref);
        checkedLocalReferences += 1;
      }
    }
    assert.ok(checkedLocalReferences >= 1, 'expected the content loader -> content.js local reference to be checked');
    assert.ok(existsSync(join(outDir, 'content.js')), 'content-loader path must resolve to a real content.js vendor/module chunk');
  } finally {
    rmSync(scratchRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

function findPython(): { readonly command: string; readonly prefix: readonly string[] } | null {
  const candidates: Array<{ command: string; prefix: string[] }> = [];
  if (process.env.PYTHON) candidates.push({ command: process.env.PYTHON, prefix: [] });
  candidates.push({ command: 'py', prefix: ['-3'] }, { command: 'python', prefix: [] }, { command: 'python3', prefix: [] });
  for (const candidate of candidates) {
    const probe = spawnSync(candidate.command, [...candidate.prefix, '-c', 'import sys; print(sys.version)'], {
      encoding: 'utf8', timeout: 15000, windowsHide: true,
    });
    if (probe.status === 0) return candidate;
  }
  return null;
}

test('README P1 gate: HWND zero-system-border audit module and CLI are importable when Python exists', (t) => {
  const python = findPython();
  if (python === null) {
    t.skip('Python interpreter not present; module/CLI check skipped honestly (not a pass)');
    return;
  }
  assert.ok(existsSync(pythonAuditPath), 'scripts/hwnd_zero_system_border_audit.py missing');
  const pyEnv = { ...process.env, PYTHONDONTWRITEBYTECODE: '1' };
  const scriptsDir = join(repoRoot, 'scripts');
  const importCode = [
    'import sys',
    'sys.path.insert(0, ' + JSON.stringify(scriptsDir) + ')',
    'import hwnd_zero_system_border_audit as a',
    'assert callable(a.audit_records) and callable(a.audit_hwnds) and callable(a.assert_zero_system_border)',
    'assert callable(a.select_records) and callable(a.create_headless_fixture)',
    "assert a.audit_records([])['pass'] is False",
    "assert a.chrome_violations(a.WS_CAPTION, 0)",
    "print('IMPORT_OK:' + a.DEFAULT_FIXTURE_CLASS_PREFIX)",
  ].join('; ');
  const imported = spawnSync(python.command, [...python.prefix, '-c', importCode], {
    cwd: repoRoot, encoding: 'utf8', timeout: 30000, windowsHide: true, env: pyEnv,
  });
  assert.equal(imported.status, 0, 'Python import failed: ' + (imported.stderr || imported.stdout));
  assert.match(imported.stdout, /IMPORT_OK:Newtype\.DwriteSelectHostFixture/);

  const help = spawnSync(python.command, [...python.prefix, pythonAuditPath, '--help'], {
    cwd: repoRoot, encoding: 'utf8', timeout: 30000, windowsHide: true, env: pyEnv,
  });
  assert.equal(help.status, 0, 'audit CLI --help failed: ' + (help.stderr || help.stdout));
  assert.match(help.stdout, /usage:/i);
  assert.match(help.stdout, /--scope/);
  assert.match(help.stdout, /--allow-empty/);
});
