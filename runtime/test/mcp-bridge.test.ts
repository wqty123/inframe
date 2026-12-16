import { describe, it, test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import {
  InframeRuntime,
  isAllowedStrictIPv4LoopbackOrigin,
  isStrictIPv4LoopbackAuthority,
  isStrictIPv4LoopbackHost,
  startInframeMcpHttpServer,
  startInframeMcpStdioServer,
  type RuntimeActionDriver,
} from '../src/index.js';

function parseSseJson(text: string): any {
  const dataLine = text.split('\n').find((line) => line.startsWith('data: '));
  assert.ok(dataLine, `missing SSE data line in ${text}`);
  return JSON.parse(dataLine.slice('data: '.length));
}

async function postMcp(url: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { res, text, json: res.status === 200 ? parseSseJson(text) : null };
}

function mcpRequest(id: number, method: string, params: unknown = {}) {
  return { jsonrpc: '2.0', id, method, params };
}

class RecordingDriver implements RuntimeActionDriver {
  readonly calls: string[] = [];
  prepare(): object {
    this.calls.push('prepare');
    return {};
  }
  preview(): void {
    this.calls.push('preview');
  }
  commit(): void {
    this.calls.push('commit');
  }
  rollback(): void {
    this.calls.push('rollback');
  }
}

describe('Inframe v2 — official MCP stdio and Streamable HTTP bridge', () => {
  it('enforces exact dotted-quad IPv4 loopback authorities and origins', () => {
    assert.equal(isStrictIPv4LoopbackHost('127.0.0.1'), true);
    assert.equal(isStrictIPv4LoopbackHost('127.10.20.30'), true);
    assert.equal(isStrictIPv4LoopbackHost('127.1'), false);
    assert.equal(isStrictIPv4LoopbackHost('localhost'), false);
    assert.equal(isStrictIPv4LoopbackHost('127.evil.com'), false);

    assert.equal(isStrictIPv4LoopbackAuthority('127.0.0.1'), true);
    assert.equal(isStrictIPv4LoopbackAuthority('127.0.0.1:65535'), true);
    assert.equal(isStrictIPv4LoopbackAuthority('127.0.0.1:65536'), false);
    assert.equal(isStrictIPv4LoopbackAuthority('user@127.0.0.1:80'), false);
    assert.equal(isStrictIPv4LoopbackAuthority('[::1]:80'), false);
    assert.equal(isStrictIPv4LoopbackAuthority('localhost:80'), false);

    assert.equal(isAllowedStrictIPv4LoopbackOrigin(undefined), true);
    assert.equal(isAllowedStrictIPv4LoopbackOrigin('http://127.0.0.1:4312'), true);
    assert.equal(isAllowedStrictIPv4LoopbackOrigin('https://127.0.0.1'), true);
    assert.equal(isAllowedStrictIPv4LoopbackOrigin('http://127.evil.com'), false);
    assert.equal(isAllowedStrictIPv4LoopbackOrigin('http://localhost:4312'), false);
    assert.equal(isAllowedStrictIPv4LoopbackOrigin('http://user@127.0.0.1:4312'), false);
  });

  it('exposes all four dotted primitive tools over strict IPv4 Streamable HTTP', async () => {
    const rt = new InframeRuntime({ permissionMode: 'confirm_writes', onConfirmWrite: async () => true });
    const driver = new RecordingDriver();
    const image = {
      name: 'Local\\inframe-test-image', sizeBytes: 68, headerBytes: 64,
      width: 1, height: 1, originX: 100, originY: 100, format: 'bgra8' as const, frameSeq: 1,
    };
    const capturedPointRequests: unknown[] = [];
    const fitPointBatches: unknown[] = [];
    const handle = await startInframeMcpHttpServer(rt, {
      actionDriver: driver,
      captureRoi: () => image,
      captureGazeCalibrationPoint: (request) => {
        capturedPointRequests.push(request);
        return {
          point: { eyeXNorm: 0.41, eyeYNorm: 0.52, screenXNorm: request.screenXNorm, screenYNorm: request.screenYNorm },
          sampleTsMs: 123,
          confidence: 0.8,
        };
      },
      fitGazeCalibration: (points) => {
        fitPointBatches.push(points);
        return { a: 1, b: 0, tx: 0, c: 0, d: 1, ty: 0 };
      },
    });
    try {
      assert.equal(rt.getState(), 'ACTIVE');
      const list = await postMcp(handle.url, mcpRequest(1, 'tools/list'));
      assert.equal(list.res.status, 200);
      const names = list.json.result.tools.map((tool: { name: string }) => tool.name);
      assert.deepEqual(names, ['inframe.observe', 'inframe.paint', 'inframe.act', 'inframe.recall']);

      const painted = await postMcp(handle.url, mcpRequest(2, 'tools/call', {
        name: 'inframe.paint',
        arguments: {
          op: {
            op: 'upsert',
            id: 'patch-1',
            rect: { x: 1, y: 2, width: 30, height: 40 },
            kind: 'outline',
            content: 'target',
          },
        },
      }));
      assert.equal(painted.json.result.structuredContent.activeOverlays.length, 1);

      const observed = await postMcp(handle.url, mcpRequest(3, 'tools/call', {
        name: 'inframe.observe',
        arguments: { intent: '检查这里' },
      }));
      assert.equal(observed.json.result.structuredContent.intent, '检查这里');
      assert.equal(observed.json.result.structuredContent.activeOverlays.length, 1);

      const acted = await postMcp(handle.url, mcpRequest(4, 'tools/call', {
        name: 'inframe.act',
        arguments: {
          action: { id: 'remote-1', kind: 'test_op', summary: 'remote mutation' },
          withPreview: true,
        },
      }));
      assert.equal(acted.json.result.structuredContent.ok, true);
      assert.deepEqual(driver.calls, ['prepare', 'preview', 'commit']);

      const portal = await postMcp(handle.url, mcpRequest(6, 'tools/call', {
        name: 'inframe.act',
        arguments: {
          action: {
            id: 'portal-1',
            kind: 'spatial.portal',
            summary: 'pin reference formula beside current workspace',
            payload: {
              id: 'portal-formula',
              rect: { x: 100, y: 100, width: 180, height: 80 },
              hostKey: 'pdf:sha256:test',
              sourceHostKey: 'pdf:sha256:reference',
              sourceObjectId: 'formula-1',
              sourceRect: { x: 100, y: 100, width: 180, height: 80 },
            },
          },
        },
      }));
      assert.equal(portal.json.result.structuredContent.ok, true);
      const portalPaint = rt.overlay.listActive(Date.now()).find((entry) => entry.op === 'upsert' && entry.id === 'portal-formula');
      assert.equal(portalPaint?.op === 'upsert' && portalPaint.image?.name, image.name);
      const portalStatus = rt.spatialLayerFS.status('pdf:sha256:test');
      assert.equal(portalStatus?.entries.some((entry) => entry.entryId === 'portal-formula'), true);

      const undo = await postMcp(handle.url, mcpRequest(7, 'tools/call', {
        name: 'inframe.act',
        arguments: {
          action: {
            id: 'undo-1',
            kind: 'spatial.undo',
            summary: 'undo portal placement',
            payload: { hostKey: 'pdf:sha256:test' },
          },
        },
      }));
      assert.equal(undo.json.result.structuredContent.ok, true);
      assert.equal(rt.overlay.listActive(Date.now()).some((entry) => entry.op === 'upsert' && entry.id === 'portal-formula'), false);

      const captured = await postMcp(handle.url, mcpRequest(8, 'tools/call', {
        name: 'inframe.act',
        arguments: {
          action: {
            id: 'gaze-capture-1', kind: 'spatial.capture_gaze_point', summary: 'capture guided gaze calibration point',
            payload: { screenXNorm: 0.5, screenYNorm: 0.5, maxAgeMs: 700 },
          },
        },
      }));
      assert.equal(captured.json.result.structuredContent.details.confidence, 0.8);
      assert.deepEqual(capturedPointRequests, [{ screenXNorm: 0.5, screenYNorm: 0.5, maxAgeMs: 700 }]);

      const fitted = await postMcp(handle.url, mcpRequest(9, 'tools/call', {
        name: 'inframe.act',
        arguments: {
          action: {
            id: 'gaze-fit-1', kind: 'spatial.fit_gaze_calibration', summary: 'fit affine gaze calibration',
            payload: {
              points: [
                { eyeXNorm: 0.1, eyeYNorm: 0.2, screenXNorm: 0.1, screenYNorm: 0.2 },
                { eyeXNorm: 0.8, eyeYNorm: 0.2, screenXNorm: 0.8, screenYNorm: 0.2 },
                { eyeXNorm: 0.5, eyeYNorm: 0.8, screenXNorm: 0.5, screenYNorm: 0.8 },
              ],
            },
          },
        },
      }));
      assert.equal(fitted.json.result.structuredContent.details.a, 1);
      assert.equal((fitPointBatches[0] as unknown[]).length, 3);

      const recalled = await postMcp(handle.url, mcpRequest(5, 'tools/call', {
        name: 'inframe.recall',
        arguments: { text: 'remote mutation' },
      }));
      assert.equal(recalled.json.result.structuredContent.entries.length, 1);
    } finally {
      await handle.close();
    }
    assert.equal(rt.getState(), 'STOPPED');
    assert.deepEqual(driver.calls, ['prepare', 'preview', 'commit', 'rollback']);
  });

  it('keeps confirm_writes fail-closed over MCP and rolls back previewed remote actions', async () => {
    const rt = new InframeRuntime({ permissionMode: 'confirm_writes' });
    const driver = new RecordingDriver();
    const handle = await startInframeMcpHttpServer(rt, { actionDriver: driver });
    try {
      const result = await postMcp(handle.url, mcpRequest(1, 'tools/call', {
        name: 'inframe.act',
        arguments: {
          action: { id: 'unconfirmed', kind: 'test_op', summary: 'must not commit' },
          withPreview: true,
        },
      }));
      assert.equal(result.json.result.isError, true);
      assert.match(result.json.result.content[0].text, /confirmation callback is required/i);
      assert.deepEqual(driver.calls, ['prepare', 'preview', 'rollback']);
    } finally {
      await handle.close();
    }
  });

  it('rejects non-IPv4 loopback origins and refuses non-loopback bind hosts', async () => {
    const rt = new InframeRuntime();
    await assert.rejects(
      () => startInframeMcpHttpServer(rt, { host: 'localhost' }),
      /non-IPv4-loopback/,
    );
    await assert.rejects(
      () => startInframeMcpHttpServer(rt, { host: '0.0.0.0' }),
      /non-IPv4-loopback/,
    );

    const handle = await startInframeMcpHttpServer(rt);
    try {
      const evil = await postMcp(handle.url, mcpRequest(1, 'tools/list'), { origin: 'http://127.evil.com' });
      assert.equal(evil.res.status, 403);
      assert.match(evil.text, /forbidden_origin/);

      const localhost = await postMcp(handle.url, mcpRequest(2, 'tools/list'), { origin: 'http://localhost:4312' });
      assert.equal(localhost.res.status, 403);

      const valid = await postMcp(handle.url, mcpRequest(3, 'tools/list'), { origin: `http://127.0.0.1:${handle.port}` });
      assert.equal(valid.res.status, 200);
    } finally {
      await handle.close();
    }
  });

  it('serves initialize and inframe.observe over the official stdio transport', async () => {
    const rt = new InframeRuntime();
    const input = new PassThrough();
    const output = new PassThrough();
    const handle = await startInframeMcpStdioServer(rt, { input, output });

    let buffer = '';
    const waiters = new Map<number, (value: any) => void>();
    output.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.trim()) {
          const message = JSON.parse(line);
          const waiter = waiters.get(message.id);
          if (waiter) waiter(message);
        }
        newline = buffer.indexOf('\n');
      }
    });

    const send = (id: number, method: string, params: unknown = {}) => {
      const promise = new Promise<any>((resolve) => waiters.set(id, resolve));
      input.write(`${JSON.stringify(mcpRequest(id, method, params))}\n`);
      return promise;
    };

    try {
      const initialize = await send(1, 'initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'stdio-test', version: '1.0.0' },
      });
      assert.equal(initialize.result.serverInfo.name, 'inframe-runtime');
      input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

      const observed = await send(2, 'tools/call', {
        name: 'inframe.observe',
        arguments: { intent: 'stdio hello' },
      });
      assert.equal(observed.result.structuredContent.intent, 'stdio hello');
    } finally {
      await handle.close();
    }
    assert.equal(rt.getState(), 'STOPPED');
  });
  it('accepts streaming paint deltas and model timing hints over MCP', async () => {
    const rt = new InframeRuntime();
    const handle = await startInframeMcpHttpServer(rt);
    try {
      rt.traces.beginCapture(9, 555.25, 2, 100);
      const begin = await postMcp(handle.url, mcpRequest(1, 'tools/call', {
        name: 'inframe.paint',
        arguments: {
          op: {
            op: 'begin', streamId: 'stream:mcp', rect: { x: 5, y: 5, width: 100, height: 40 },
            kind: 'text', content: 'first',
          },
        },
      }));
      assert.equal(begin.json.result.structuredContent.activeOverlays[0].content, 'first');
      const delta = await postMcp(handle.url, mcpRequest(2, 'tools/call', {
        name: 'inframe.paint',
        arguments: {
          op: { op: 'delta', streamId: 'stream:mcp', contentDelta: ' token' },
          trace: { t_prefill: 3, t_decode: 4, fresh_prefill_tokens: 10, cached_prefill_tokens: 90 },
        },
      }));
      assert.equal(delta.json.result.structuredContent.activeOverlays[0].content, 'first token');
      assert.equal(rt.traces.latest()?.t_prefill, 3);
      assert.equal(rt.traces.latest()?.cached_prefill_tokens, 90);
      const ready = await postMcp(handle.url, mcpRequest(3, 'tools/call', {
        name: 'inframe.paint',
        arguments: { op: { op: 'ready', streamId: 'stream:mcp', contentDelta: ' done' } },
      }));
      assert.equal(ready.json.result.structuredContent.activeOverlays[0].content, 'first token done');
      assert.equal(rt.spatialLayerFS.status('screen', 'main')?.entries.length, 1);
    } finally {
      await handle.close();
    }
  });


  it('exposes optimistic spatial state and paged history blobs over MCP actions', async () => {
    const rt = new InframeRuntime();
    const handle = await startInframeMcpHttpServer(rt);
    try {
      const update = await postMcp(handle.url, mcpRequest(1, 'tools/call', {
        name: 'inframe.act',
        arguments: {
          action: {
            id: 'state-1', kind: 'spatial.state_update', summary: 'store compact PDF context state',
            payload: { hostKey: 'pdf:test', expectedVersion: 0, state: { page: 4, cursor: 'intro' } },
          },
        },
      }));
      assert.equal(update.json.result.structuredContent.details.version, 1);
      const conflict = await postMcp(handle.url, mcpRequest(2, 'tools/call', {
        name: 'inframe.act',
        arguments: {
          action: {
            id: 'state-2', kind: 'spatial.state_update', summary: 'stale state write',
            payload: { hostKey: 'pdf:test', expectedVersion: 0, state: { page: 5 } },
          },
        },
      }));
      assert.equal(conflict.json.result.isError, true);

      const put = await postMcp(handle.url, mcpRequest(3, 'tools/call', {
        name: 'inframe.act',
        arguments: {
          action: {
            id: 'blob-1', kind: 'spatial.history_put', summary: 'store large derivation artifact',
            payload: { hostKey: 'pdf:test', blobKind: 'segmentation.mask', payload: { counts: [1, 2, 1], width: 2 } },
          },
        },
      }));
      const blobHash = put.json.result.structuredContent.details.blobHash;
      assert.ok(blobHash);
      const page = await postMcp(handle.url, mcpRequest(4, 'tools/call', {
        name: 'inframe.recall',
        arguments: { kind: 'spatial_history', text: 'segmentation.mask', limit: 1 },
      }));
      assert.equal(page.json.result.structuredContent.entries[0].metadata.blobHash, blobHash);
      const blob = await postMcp(handle.url, mcpRequest(5, 'tools/call', {
        name: 'inframe.recall',
        arguments: { kind: 'spatial_history_blob', text: blobHash },
      }));
      assert.equal(blob.json.result.structuredContent.entries[0].metadata.payload.width, 2);
    } finally {
      await handle.close();
    }
  });


});

test('MCP spatial micro-ops accept stable overlay object ids across edit rounds', async () => {
  const runtime = new InframeRuntime({ permissionMode: 'confirm_writes' });
  const handle = await startInframeMcpHttpServer(runtime);
  try {
    const create = await postMcp(handle.url, mcpRequest(1, 'tools/call', {
      name: 'inframe.paint',
      arguments: {
        op: {
          op: 'upsert', id: 'chart-a', rect: { x: 10, y: 10, width: 80, height: 40 },
          kind: 'callout', content: 'Chart A', semantics: { role: 'live_surface', interaction: 'drag', parameters: { min: 0, max: 1, value: 0.2 } },
        },
      },
    }));
    assert.equal(create.json.result.isError, undefined);
    const objects = await postMcp(handle.url, mcpRequest(2, 'tools/call', {
      name: 'inframe.recall',
      arguments: { kind: 'spatial_object', text: 'Chart A' },
    }));
    const objectId = objects.json.result.structuredContent.entries[0].metadata.objectId;
    assert.equal(objectId, 'overlay:chart-a');

    const moved = await postMcp(handle.url, mcpRequest(3, 'tools/call', {
      name: 'inframe.act',
      arguments: {
        action: { id: 'move-1', kind: 'spatial.move', summary: 'move chart', payload: { id: objectId, dx: 25, dy: 10 } },
      },
    }));
    assert.equal(moved.json.result.isError, undefined);
    assert.equal(moved.json.result.structuredContent.details.rect.x, 35);

    const renamed = await postMcp(handle.url, mcpRequest(4, 'tools/call', {
      name: 'inframe.act',
      arguments: {
        action: { id: 'rename-1', kind: 'spatial.rename', summary: 'rename chart', payload: { id: objectId, content: '图表甲' } },
      },
    }));
    assert.equal(renamed.json.result.isError, undefined);
    assert.equal(runtime.overlay.get('chart-a')?.op === 'upsert' && runtime.overlay.get('chart-a')?.content, '图表甲');

    const recolored = await postMcp(handle.url, mcpRequest(5, 'tools/call', {
      name: 'inframe.act',
      arguments: {
        action: { id: 'recolor-1', kind: 'spatial.recolor', summary: 'recolor chart', payload: { id: objectId, accentRgb: [255, 255, 255] } },
      },
    }));
    assert.equal(recolored.json.result.isError, undefined);
    const restyled = runtime.overlay.get('chart-a');
    assert.equal(restyled?.op === 'upsert' && restyled.style?.accentRgb?.[0], 255);

    const dragged = await postMcp(handle.url, mcpRequest(6, 'tools/call', {
      name: 'inframe.act',
      arguments: {
        action: { id: 'drag-1', kind: 'spatial.drag', summary: 'drag live surface', payload: { id: objectId, dx: -5, dy: 4 } },
      },
    }));
    assert.equal(dragged.json.result.isError, undefined);
    assert.equal(runtime.overlay.get('chart-a')?.op === 'upsert' && runtime.overlay.get('chart-a')?.rect.x, 30);

    const slid = await postMcp(handle.url, mcpRequest(7, 'tools/call', {
      name: 'inframe.act',
      arguments: {
        action: { id: 'slider-1', kind: 'spatial.slider', summary: 'set local slider', payload: { id: objectId, value: 1.4 } },
      },
    }));
    assert.equal(slid.json.result.isError, undefined);
    const live = runtime.overlay.get('chart-a');
    assert.equal(live?.op === 'upsert' && live.semantics?.interaction, 'slider');
    assert.equal(live?.op === 'upsert' && live.semantics?.parameters?.value, 1);

    const reordered = await postMcp(handle.url, mcpRequest(8, 'tools/call', {
      name: 'inframe.act',
      arguments: {
        action: { id: 'order-1', kind: 'spatial.reorder', summary: 'bring live surface forward', payload: { id: objectId, direction: 'forward' } },
      },
    }));
    assert.equal(reordered.json.result.isError, undefined);
    assert.equal(runtime.overlay.get('chart-a')?.op === 'upsert' && runtime.overlay.get('chart-a')?.zIndex, 1);

    const hidden = await postMcp(handle.url, mcpRequest(9, 'tools/call', {
      name: 'inframe.act',
      arguments: {
        action: { id: 'hide-1', kind: 'spatial.hide', summary: 'hide chart', payload: { id: objectId } },
      },
    }));
    assert.equal(hidden.json.result.isError, undefined);
    assert.equal(runtime.overlay.get('chart-a'), undefined);
  } finally {
    await handle.close();
  }


  it('long-polls local voice transcripts without cloud tokens', async () => {
    const rt = new InframeRuntime();
    const handle = await startInframeMcpHttpServer(rt);
    try {
      const started = Date.now();
      const pending = postMcp(handle.url, mcpRequest(1, 'tools/call', {
        name: 'inframe.observe',
        arguments: { waitForVoiceMs: 500 },
      }));
      setTimeout(() => {
        const now = Date.now();
        rt.ingestVoiceEvents([{
          text: 'explain this', kind: 'transcript', startMs: now - 400, endMs: now, isFinal: true,
          emittedTsMs: now + 2, endToEmitMs: 2, vadEndToEmitMs: 18,
        }]);
      }, 20);
      const response = await pending;
      assert.equal(response.res.status, 200);
      assert.equal(response.json.result.structuredContent.latestUtterance.text, 'explain this');
      assert.equal(response.json.result.structuredContent.latestUtterance.vadEndToEmitMs, 18);
      assert.equal(Date.now() - started < 400, true);
    } finally {
      await handle.close();
    }
  });

});
