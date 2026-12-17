import type { InframeRuntimeOptions, InframeMcpHttpServerHandle, InframeMcpStdioServerHandle } from './bridge.js';
import {
  InframeRuntime,
  startInframeMcpHttpServer,
  startInframeMcpStdioServer,
  type InframeMcpServerOptions,
} from './bridge.js';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { GazeSidecar } from './gaze-sidecar.js';
import {
  Layer1RuntimeActionDriver,
  Layer1RuntimeConnector,
  WindowsLayer1IpcClient,
  type NativeObserveRequest,
  type WindowsLayer1IpcClientOptions,
} from './native-layer1.js';

export interface Layer1McpRuntimeOptions {
  /** Automatic L0 glints/cognitive hints; validation harnesses disable for deterministic pixels. */
  readonly reflexInk?: boolean;
  readonly gaze?: boolean;
  readonly runtime?: InframeRuntimeOptions;
  readonly client?: WindowsLayer1IpcClientOptions;
  readonly server?: Omit<InframeMcpServerOptions, 'actionDriver' | 'paintSink'>;
  readonly transport?: 'http' | 'stdio';
  readonly host?: string;
  readonly port?: number;
  readonly path?: `/${string}`;
  readonly pollMs?: number;
  readonly observe?: NativeObserveRequest;
  readonly validateConnection?: boolean;
}

export interface Layer1McpRuntimeHandle {
  readonly runtime: InframeRuntime;
  readonly client: WindowsLayer1IpcClient;
  readonly connector: Layer1RuntimeConnector;
  readonly transport: 'http' | 'stdio';
  readonly url?: string;
  close(): Promise<void>;
}

/**
 * Starts the complete local runtime stack against an already-running `win-layer1` daemon:
 * native observation polling, gaze/ASR attention ingestion, native overlay paint forwarding,
 * prepared-action execution, and the official MCP transport.
 */
export async function startLayer1McpRuntime(
  options: Layer1McpRuntimeOptions = {},
): Promise<Layer1McpRuntimeHandle> {
  const runtime = new InframeRuntime(options.runtime);
  await runtime.start();
  const client = new WindowsLayer1IpcClient(options.client);
  const connector = new Layer1RuntimeConnector(runtime, client, {
    ...(options.pollMs !== undefined ? { pollMs: options.pollMs } : {}),
    ...(options.observe !== undefined ? { observe: options.observe } : {}),
    ...(options.reflexInk !== undefined ? { reflexInk: options.reflexInk } : {}),
    ...(options.gaze !== undefined ? { gaze: options.gaze } : {}),
  });
  runtime.setSpatialOverlayListener(async (op) => {
    const prepared = await connector.preparePaintOp(op);
    await connector.paintNativeOnly(prepared);
  });
  let transportHandle: InframeMcpHttpServerHandle | InframeMcpStdioServerHandle | null = null;
  let gazeSidecar: GazeSidecar | null = null;
  const sidecarDisabled = process.env.INFRAME_GAZE_SIDECAR === '0' || options.gaze === false;
  try {
    if (options.validateConnection ?? true) {
      await client.aiStatus();
    }
    connector.startPolling();

    // Vendored OpenSeeFace gaze sidecar (issue #62): when enabled it replaces the
    // daemon-internal gaze pipeline as the attention system's gaze source. Activation
    // requires all three: opt-out not set, a python interpreter, and the vendored script.
    if (!sidecarDisabled) {
      const pythonExe = process.env.INFRAME_GAZE_PYTHON
        ?? 'D:\\projects\\osf-venv\\Scripts\\python.exe';
      const scriptPath = process.env.INFRAME_GAZE_SIDECAR_SCRIPT
        ?? join(process.cwd(), '..', 'third_party', 'openseeface', 'gaze_sidecar.py');
      const modelDir = process.env.INFRAME_MODELS ?? 'D:\\projects\\inframe-models';
      const calibrationPath = process.env.INFRAME_GAZE_CALIBRATION
        ?? join(process.env.USERPROFILE ?? process.env.HOME ?? '', '.inframe', 'gaze-calibration-v4.json');
      if (existsSync(pythonExe) && existsSync(scriptPath)) {
        gazeSidecar = new GazeSidecar({
          pythonExe,
          scriptPath,
          modelDir,
          calibrationPath,
          onSample: (sample) => connector.pushExternalGazeSample(sample),
        });
        try {
          gazeSidecar.start();
        } catch {
          gazeSidecar = null;
        }
      }
    }

    const actionDriver = new Layer1RuntimeActionDriver(client);
    const serverOptions: InframeMcpServerOptions = {
      ...options.server,
      actionDriver,
      paintSink: async (op) => {
        const adapted = await connector.preparePaintOp(op);
        await connector.paintNativeOnly(adapted);
        return adapted;
      },
      captureRoi: async (roi) => {
        const image = await client.captureRoi(roi);
        if (image.format !== 'bgra8') throw new Error(`unsupported portal capture format: ${image.format}`);
        return { ...image, format: 'bgra8' };
      },
      captureGazeCalibrationPoint: (request) => client.captureGazeCalibrationPoint(request),
      fitGazeCalibration: (points) => client.calibrateGaze({ points }),
    };
    const transport = options.transport ?? 'http';
    if (transport === 'stdio') {
      transportHandle = await startInframeMcpStdioServer(runtime, {
        ...serverOptions,
        manageRuntime: false,
      });
    } else {
      transportHandle = await startInframeMcpHttpServer(runtime, {
        ...serverOptions,
        manageRuntime: false,
        ...(options.host !== undefined ? { host: options.host } : {}),
        ...(options.port !== undefined ? { port: options.port } : {}),
        ...(options.path !== undefined ? { path: options.path } : {}),
      });
    }
  } catch (error) {
    await connector.close();
    await runtime.stop();
    throw error;
  }

  const transport = options.transport ?? 'http';
  let closed = false;
  return {
    runtime,
    client,
    connector,
    transport,
    ...(transportHandle && 'url' in transportHandle ? { url: transportHandle.url } : {}),
    close: async () => {
      if (closed) return;
      closed = true;
      gazeSidecar?.stop();
      if (transportHandle) await transportHandle.close();
      await connector.close();
      await runtime.stop();
    },
  };
}
