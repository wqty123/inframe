import type { WebBlock, WebPageSnapshot } from '../src/web-mv3/index.js';

export const TEST_VIEWPORT = { width: 1000, height: 500 };

export function makeBlock(overrides: Partial<WebBlock> = {}): WebBlock {
  return {
    ref: 'w1',
    selector: '#intro',
    tagName: 'p',
    text: 'Hello web structure',
    rect: { x: 100, y: 50, width: 400, height: 40 },
    visible: true,
    ...overrides,
  };
}

export function makeSnapshot(overrides: Partial<WebPageSnapshot> = {}): WebPageSnapshot {
  return {
    kind: 'snapshot',
    protocol: 'newtype.web-mv3',
    version: 1,
    tabId: 7,
    documentKey: 'web:7:doc-1',
    url: 'https://example.test/article',
    title: 'Example article',
    epoch: 1,
    viewport: TEST_VIEWPORT,
    scrollX: 0,
    scrollY: 0,
    blocks: [makeBlock()],
    ...overrides,
  };
}

export const TEST_LAYOUT = { hwnd: 4242, clientWidth: 1200, clientHeight: 600 } as const;
export const TEST_LAYOUT_OFFSET = {
  hwnd: 4242,
  clientWidth: 1200,
  clientHeight: 600,
  viewportOffsetX: 100,
  viewportOffsetY: 50,
} as const;
