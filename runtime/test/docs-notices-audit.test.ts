import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

function repoRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    if (existsSync(resolve(dir, 'docs', 'roadmap.md'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new Error('repo root not found');
    dir = parent;
  }
}
const ROOT = repoRoot();
const read = (relative: string): string => readFileSync(resolve(ROOT, relative), 'utf8');

test('#342 notices inventory separates vendored, optional runtime, build-time fetch and algorithm attribution', () => {
  const notices = read('THIRD_PARTY_NOTICES.md');
  assert.match(notices, /\| idiomorph \| 0\.9\.0 \| 0BSD \|/);
  assert.match(notices, /\| perfect-freehand \| 1\.2\.3 \| MIT \|/);
  assert.match(notices, /## Optional build-time fetched dependencies/);
  assert.match(notices, /\| minhook-detours \| v1\.0\.7 .*\| MIT \|/);
  assert.match(notices, /## Dynamically loaded dependencies/);
  assert.match(notices, /\| CTranslate2 .*\| 4\.9\.4 \| MIT \|/);
  assert.match(notices, /\| SentencePiece .*\| Apache-2\.0 \|/);
  assert.match(notices, /\| sqlite-vec .*\| 0\.1\.9 \| MIT OR Apache-2\.0 \|/);
  assert.match(notices, /## Algorithm attributions/);
  assert.ok(notices.includes('10.1145/2207676.2208639'), 'One Euro Filter CHI 2012 DOI must be cited');
  assert.match(notices, /Casiez.*Roussel.*Vogel/);
  assert.match(notices, /independent/i);
  assert.match(notices, /No upstream source is vendored/i);
});

test('#342 roadmap and architecture keep the five-pillar anti-specialization baseline with #355-#369', () => {
  const roadmap = read('docs/roadmap.md');
  const architecture = read('docs/architecture.md');
  assert.match(roadmap, /five-pillar anti-specialization framing/);
  assert.match(architecture, /five application-agnostic pillars/);
  assert.match(roadmap, /main @ 2c6b609/);
  // The architecture baseline moved to cc1874d in the docs-only update before
  // this branch; the roadmap retains its historical 2c6b609 audit sections.
  assert.match(architecture, /main @ cc1874d67c635b7ed65251ac053da45ea2b0a90d/);
  for (const pr of ['#355', '#364', '#365', '#366', '#367', '#368', '#369']) {
    assert.ok(roadmap.includes(pr), 'roadmap missing PR marker ' + pr);
  }
  assert.match(roadmap, /#347 is wired on an offline path/i);
  assert.match(roadmap, /no scenario-specific branch is allowed/i);
});
