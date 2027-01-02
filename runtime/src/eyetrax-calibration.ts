/** EyeTrax 9-point calibration model resolution and background child-process service (#342/#374). */
import { spawn, type ChildProcess } from 'node:child_process';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const EYETRAX_MODEL_ENV = 'NEWTYPE_EYETRAX_MODEL' as const;
export const EYETRAX_CALIBRATION_API_PATH = '/api/settings/eyetrax-calibration' as const;
export const EYETRAX_CALIBRATION_API_ALIAS = '/api/eyetrax-calibration' as const;

export function isEyetraxCalibrationApiPath(pathname: string): boolean {
  return pathname === EYETRAX_CALIBRATION_API_PATH || pathname === EYETRAX_CALIBRATION_API_ALIAS;
}

export interface EyetraxModelResolution {
  readonly path: string;
  readonly defaultPath: string;
  readonly source: 'default' | 'env';
}

export interface EyetraxModelStatus extends EyetraxModelResolution {
  readonly exists: boolean;
  /** Alias kept explicit for API consumers that call it the resolved path. */
  readonly resolvedPath: string;
  readonly expectedPath: string;
  readonly envVar: typeof EYETRAX_MODEL_ENV;
  readonly updatedAt: string | null;
  readonly updatedAtMs: number | null;
  readonly sizeBytes: number | null;
  readonly message: string;
  readonly hint: string;
}

function expandHome(value: string, home: string): string {
  if (value === '~') return home;
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(home, value.slice(2));
  return value;
}

/** Resolve ~/.newtype/eyetrax-model.pkl via the user home, with NEWTYPE_EYETRAX_MODEL override. */
export function resolveEyetraxModelPath(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): EyetraxModelResolution {
  const defaultPath = resolve(join(home, '.newtype', 'eyetrax-model.pkl'));
  const raw = env[EYETRAX_MODEL_ENV];
  if (typeof raw === 'string' && raw.trim().length > 0) {
    return { path: resolve(expandHome(raw.trim(), home)), defaultPath, source: 'env' };
  }
  return { path: defaultPath, defaultPath, source: 'default' };
}

export function getEyetraxModelStatus(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): EyetraxModelStatus {
  const resolved = resolveEyetraxModelPath(env, home);
  let exists = false;
  let updatedAtMs: number | null = null;
  let sizeBytes: number | null = null;
  try {
    const stat = statSync(resolved.path);
    if (stat.isFile()) {
      exists = true;
      updatedAtMs = stat.mtimeMs;
      sizeBytes = stat.size;
    }
  } catch { /* missing/unreadable = not calibrated (fail closed) */ }
  const updatedAt = updatedAtMs === null ? null : new Date(updatedAtMs).toISOString();
  const hint = '可用环境变量 NEWTYPE_EYETRAX_MODEL 覆盖校准模型路径。';
  const message = exists
    ? 'EyeTrax 校准模型已找到。'
    : `未找到 EyeTrax 校准模型；期望路径：${resolved.path}。点击「EyeTrax 9 点眼动校准」生成，或设置环境变量 NEWTYPE_EYETRAX_MODEL 覆盖路径。`;
  return { ...resolved, resolvedPath: resolved.path, expectedPath: resolved.path, envVar: EYETRAX_MODEL_ENV, exists, updatedAt, updatedAtMs, sizeBytes, message, hint };
}

export type EyetraxCalibrationState = 'idle' | 'running' | 'succeeded' | 'failed';

export interface EyetraxCalibrationRunStatus {
  readonly state: EyetraxCalibrationState;
  readonly running: boolean;
  readonly startedAt: number | null;
  readonly finishedAt: number | null;
  readonly exitCode: number | null;
  readonly errorCode: string | null;
  readonly error: string | null;
  readonly message: string;
}

export interface EyetraxCalibrationStatus {
  readonly model: EyetraxModelStatus;
  readonly run: EyetraxCalibrationRunStatus;
}

export interface EyetraxCalibrationStartResult {
  readonly accepted: boolean;
  readonly code: 'started' | 'already_running' | 'python_unavailable' | 'spawn_failed';
  readonly message: string;
  readonly status: EyetraxCalibrationStatus;
}

type SpawnLike = (
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; stdio: ['ignore', 'pipe', 'pipe']; windowsHide: true },
) => ChildProcess;

export interface EyetraxCalibrationServiceOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly home?: string;
  readonly cwd?: string;
  readonly probePython?: () => Promise<string | null>;
  readonly spawnProcess?: SpawnLike;
  readonly now?: () => number;
}

// Python executes the native EyeTrax 9-point routine (OpenCV GUI is allowed for this one-time setup); it never touches the Node event loop.
export const EYETRAX_CALIBRATION_PYTHON_SOURCE = [
  'import os, sys',
  'from pathlib import Path',
  'from eyetrax import GazeEstimator',
  'from eyetrax.calibration import run_9_point_calibration',
  'model_path = Path(sys.argv[1])',
  'model_path.parent.mkdir(parents=True, exist_ok=True)',
  'estimator = GazeEstimator()',
  'run_9_point_calibration(estimator)',
  "tmp_path = model_path.with_name(model_path.name + '.tmp')",
  'try:',
  '    estimator.save_model(str(tmp_path))',
  '    os.replace(str(tmp_path), str(model_path))',
  'finally:',
  '    try:',
  '        if tmp_path.exists(): tmp_path.unlink()',
  '    except OSError:',
  '        pass',
  "print('EYETRAX_CALIBRATION_SAVED ' + str(model_path), flush=True)",
].join('\n') + '\n';

const HOME_DIR = dirname(fileURLToPath(import.meta.url));
const INITIAL_RUN: EyetraxCalibrationRunStatus = Object.freeze({
  state: 'idle', running: false, startedAt: null, finishedAt: null, exitCode: null, errorCode: null, error: null,
  message: '尚未运行 EyeTrax 9 点校准。',
});

function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }

export class EyetraxCalibrationService {
  private readonly env: NodeJS.ProcessEnv;
  private readonly home: string;
  private readonly cwd: string;
  private readonly probePython: () => Promise<string | null>;
  private readonly spawnProcess: SpawnLike;
  private readonly now: () => number;
  private run: EyetraxCalibrationRunStatus = INITIAL_RUN;
  private activeChild: ChildProcess | null = null;

  constructor(options: EyetraxCalibrationServiceOptions = {}) {
    this.env = options.env ?? process.env;
    this.home = options.home ?? homedir();
    this.cwd = options.cwd ?? HOME_DIR;
    this.now = options.now ?? (() => Date.now());
    this.spawnProcess = options.spawnProcess ?? ((command, args, spawnOptions) => spawn(command, args, spawnOptions));
    this.probePython = options.probePython ?? (async () => {
      // Reuse the canonical layer1 EyeTrax prober (lazy import avoids a settings-http cycle).
      const probe = await import('./layer1-mcp.js');
      const candidate = this.env.NEWTYPE_GAZE_PYTHON ?? await probe.probeEyetraxPythonAsync(this.cwd);
      return (await probe.eyetraxPythonAvailableAsync(candidate)) ? candidate : null;
    });
  }

  status(): EyetraxCalibrationStatus {
    return { model: getEyetraxModelStatus(this.env, this.home), run: { ...this.run } };
  }

  private fail(code: string, message: string, error: string | null = null, exitCode: number | null = null): EyetraxCalibrationStartResult {
    this.run = { ...this.run, state: 'failed', running: false, finishedAt: this.now(), exitCode, errorCode: code, error, message };
    return { accepted: false, code: code === 'python_unavailable' ? 'python_unavailable' : 'spawn_failed', message, status: this.status() };
  }

  /** Start the one-time native calibration as a detached, non-blocking child process. */
  async start(): Promise<EyetraxCalibrationStartResult> {
    if (this.run.running || this.activeChild) {
      return { accepted: false, code: 'already_running', message: 'EyeTrax 9 点眼动校准已在运行。', status: this.status() };
    }
    const startedAt = this.now();
    this.run = { state: 'running', running: true, startedAt, finishedAt: null, exitCode: null, errorCode: null, error: null, message: 'EyeTrax 9 点眼动校准运行中…' };
    let pythonExe: string | null;
    try { pythonExe = await this.probePython(); }
    catch (error) { return this.fail('python_unavailable', `无法探测 EyeTrax Python 环境：${errorMessage(error)}`, errorMessage(error)); }
    if (!pythonExe) return this.fail('python_unavailable', '未找到含 eyetrax 的 Python 环境；请安装 EyeTrax 或设置 NEWTYPE_GAZE_PYTHON。');
    const modelPath = getEyetraxModelStatus(this.env, this.home).path;
    let child: ChildProcess;
    try {
      child = this.spawnProcess(pythonExe, ['-c', EYETRAX_CALIBRATION_PYTHON_SOURCE, modelPath], {
        cwd: this.cwd, env: { ...this.env, PYTHONUNBUFFERED: '1' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      });
    } catch (error) { return this.fail('spawn_failed', `无法启动 EyeTrax Python 校准进程：${errorMessage(error)}`, errorMessage(error)); }
    this.activeChild = child;
    let outputTail = '';
    const collect = (chunk: unknown): void => { outputTail = (outputTail + String(chunk)).slice(-4000); };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    let spawnResolved = false;
    let settleSpawn: ((ok: boolean) => void) | null = null;
    const spawnWait = new Promise<boolean>((resolveSpawn) => { settleSpawn = resolveSpawn; });
    const settle = (ok: boolean): void => { if (spawnResolved) return; spawnResolved = true; settleSpawn?.(ok); };
    child.once('spawn', () => settle(true));
    child.once('error', (error) => {
      if (this.activeChild === child) {
        this.activeChild = null;
        this.fail('spawn_failed', `无法启动 EyeTrax Python 校准进程：${errorMessage(error)}`, errorMessage(error));
      }
      settle(false);
    });
    child.once('close', (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.activeChild !== child) return;
      this.activeChild = null;
      settle(true);
      if (code === 0) {
        const model = getEyetraxModelStatus(this.env, this.home);
        if (model.exists) {
          this.run = { ...this.run, state: 'succeeded', running: false, finishedAt: this.now(), exitCode: 0, errorCode: null, error: null, message: 'EyeTrax 9 点眼动校准完成，模型已保存。' };
          return;
        }
        this.fail('model_missing', 'EyeTrax 校准退出 0，但未找到保存的模型文件。', outputTail.trim().slice(-800) || null, 0);
        return;
      }
      this.fail('calibration_failed', `EyeTrax 9 点眼动校准失败（退出码 ${String(code ?? signal ?? 'unknown')}）。`, outputTail.trim().slice(-800) || null, code);
      settle(false);
    });
    const spawned = await spawnWait;
    if (!spawned) {
      const code = this.run.errorCode === 'python_unavailable' ? 'python_unavailable' : 'spawn_failed';
      return { accepted: false, code, message: this.run.message, status: this.status() };
    }
    return { accepted: true, code: 'started', message: 'EyeTrax 9 点眼动校准已启动；请完成原生 OpenCV 窗口中的 9 点采样。', status: this.status() };
  }

  dispose(): void {
    const child = this.activeChild;
    if (!child) return;
    this.activeChild = null;
    try { child.kill(); } catch { /* best-effort child cleanup */ }
    this.run = { ...this.run, state: 'failed', running: false, finishedAt: this.now(), exitCode: null, errorCode: 'disposed', error: null, message: '设置服务关闭，EyeTrax 校准已终止。' };
  }
}

export function createEyetraxCalibrationService(options: EyetraxCalibrationServiceOptions = {}): EyetraxCalibrationService {
  return new EyetraxCalibrationService(options);
}
