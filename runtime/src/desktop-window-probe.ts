/**
 * #323: fail-soft bare-observe desktop window fallback.
 *
 * Synchronous, bounded Win32 enumeration (koffi) for top-level visible windows:
 * title, screen rect, foreground flag and pid. The default budget is <50 ms; a
 * deadline inside the EnumWindows callback aborts and the caller returns empty
 * windows/text arrays. Any missing backend/API failure also degrades to empty.
 */

import { createRequire } from 'node:module';
import {
  BARE_OBSERVE_DESKTOP_PROBE_BUDGET_MS,
  BARE_OBSERVE_DESKTOP_WINDOW_LIMIT,
  buildBareObserveDesktopFallback,
} from './attention.js';
import type {
  DesktopObservationFallback,
  DesktopWindowSummary,
  Rect,
} from './types.js';

export const BARE_OBSERVE_DESKTOP_MAX_ENUM_CALLS = 1024;

export interface DesktopWindowProbeOptions {
  readonly timeoutMs?: number;
  readonly maxWindows?: number;
  readonly maxTitleChars?: number;
  readonly maxSummaryChars?: number;
}

export interface DesktopWindowEnumerationOptions {
  /** Absolute performance.now() deadline shared by the callback and caller. */
  readonly deadline: number;
  readonly maxWindows: number;
  readonly maxCalls: number;
}

export interface DesktopWindowEnumeration {
  readonly windows: readonly DesktopWindowSummary[];
  readonly timedOut?: boolean;
  readonly truncated?: boolean;
  readonly unavailableReason?: string;
}

export type DesktopWindowEnumerator = (
  options: DesktopWindowEnumerationOptions,
) => DesktopWindowEnumeration;

export interface DesktopWindowProbeDependencies {
  readonly enumerate?: DesktopWindowEnumerator;
  readonly platform?: string;
  readonly now?: () => number;
}

function positiveInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

interface Win32DesktopApi {
  readonly EnumWindows: (callback: (hwnd: unknown, lParam: unknown) => boolean, lParam: number) => boolean;
  readonly IsWindowVisible: (hwnd: number) => boolean;
  readonly IsIconic: (hwnd: number) => boolean;
  readonly GetForegroundWindow: () => unknown;
  readonly GetWindowTextLengthW: (hwnd: number) => number;
  readonly GetWindowTextW: (hwnd: number, buffer: Buffer, maxCount: number) => number;
  readonly GetWindowRect: (hwnd: number, rect: Record<string, number>) => boolean;
  readonly GetWindowThreadProcessId: (hwnd: number, pid: number[]) => number;
  readonly GetWindowLongPtrW: (hwnd: number, index: number) => number | bigint;
  readonly isCloaked: (hwnd: number) => boolean;
}

let cachedWin32: Win32DesktopApi | null | undefined;

function loadWin32DesktopApi(): Win32DesktopApi | null {
  if (cachedWin32 !== undefined) return cachedWin32;
  try {
    const require = createRequire(import.meta.url);
    const koffi: any = require('koffi');
    const user32 = koffi.load('user32.dll');
    const EnumWindowsProc = koffi.proto('bool __stdcall EnumWindowsProc(uintptr_t hwnd, intptr_t lParam)');
    const EnumWindows = user32.func('bool __stdcall EnumWindows(EnumWindowsProc *lpEnumFunc, intptr_t lParam)');
    const IsWindowVisible = user32.func('bool __stdcall IsWindowVisible(uintptr_t hwnd)');
    const IsIconic = user32.func('bool __stdcall IsIconic(uintptr_t hwnd)');
    const GetForegroundWindow = user32.func('uintptr_t __stdcall GetForegroundWindow()');
    const GetWindowTextLengthW = user32.func('int __stdcall GetWindowTextLengthW(uintptr_t hwnd)');
    const GetWindowTextW = user32.func('int __stdcall GetWindowTextW(uintptr_t hwnd, _Out_ uint16_t *buf, int maxCount)');
    const RECT = koffi.struct('RECT', { left: 'int32_t', top: 'int32_t', right: 'int32_t', bottom: 'int32_t' });
    const GetWindowRect = user32.func('bool __stdcall GetWindowRect(uintptr_t hwnd, _Out_ RECT *rect)');
    const GetWindowThreadProcessId = user32.func('uint32_t __stdcall GetWindowThreadProcessId(uintptr_t hwnd, _Out_ uint32_t *pid)');
    const GetWindowLongPtrW = user32.func('intptr_t __stdcall GetWindowLongPtrW(uintptr_t hwnd, int index)');

    let dwmGetWindowAttribute:
      | ((hwnd: number, attribute: number, value: number[], size: number) => number)
      | null = null;
    try {
      const dwmapi = koffi.load('dwmapi.dll');
      dwmGetWindowAttribute = dwmapi.func(
        'int32_t __stdcall DwmGetWindowAttribute(uintptr_t hwnd, uint32_t attribute, _Out_ int32_t *value, uint32_t size)',
      );
    } catch {
      dwmGetWindowAttribute = null;
    }

    cachedWin32 = {
      EnumWindows,
      IsWindowVisible,
      IsIconic,
      GetForegroundWindow,
      GetWindowTextLengthW,
      GetWindowTextW,
      GetWindowRect,
      GetWindowThreadProcessId,
      GetWindowLongPtrW,
      isCloaked: (hwnd: number): boolean => {
        if (dwmGetWindowAttribute === null) return false;
        try {
          const value = [0];
          const result = Number(dwmGetWindowAttribute(hwnd, 14 /* DWMWA_CLOAKED */, value, 4));
          return result === 0 && value[0] !== undefined && value[0] !== 0;
        } catch {
          return false;
        }
      },
    };
    return cachedWin32;
  } catch {
    cachedWin32 = null;
    return null;
  }
}

// Warm koffi/user32 declarations during module load so the first bare observe is
// not charged ~40-70 ms for native-library setup. Any failure is soft (null cache).
if (process.platform === 'win32') loadWin32DesktopApi();

/**
 * Default synchronous enumerator. A deadline check runs inside the EnumWindows
 * callback so an unusually slow provider cannot block the observe fast path; on
 * timeout the whole result is discarded (empty arrays, no partial fake list).
 */
export function enumerateDesktopWindowsViaKoffi(
  options: DesktopWindowEnumerationOptions,
): DesktopWindowEnumeration {
  if (process.platform !== 'win32') {
    return { windows: [], unavailableReason: 'unsupported-platform' };
  }
  const api = loadWin32DesktopApi();
  if (api === null) return { windows: [], unavailableReason: 'enumeration-unavailable' };

  let foregroundHwnd = 0;
  try { foregroundHwnd = Number(api.GetForegroundWindow()) || 0; } catch { foregroundHwnd = 0; }

  const rows: DesktopWindowSummary[] = [];
  let calls = 0;
  let timedOut = false;
  let capped = false;
  try {
    api.EnumWindows((hwndRaw, _lParam) => {
      calls += 1;
      if (calls > options.maxCalls) {
        capped = true;
        return false;
      }
      if (performance.now() >= options.deadline) {
        timedOut = true;
        return false;
      }
      try {
        const hwnd = Number(hwndRaw);
        if (!Number.isSafeInteger(hwnd) || hwnd <= 0) return true;
        if (!api.IsWindowVisible(hwnd)) return true;
        if (api.IsIconic(hwnd)) return true;
        const exStyle = Number(api.GetWindowLongPtrW(hwnd, -20 /* GWL_EXSTYLE */));
        if ((exStyle & 0x00000080 /* WS_EX_TOOLWINDOW */) !== 0) return true;
        if (api.isCloaked(hwnd)) return true;
        const titleLength = api.GetWindowTextLengthW(hwnd);
        if (!Number.isFinite(titleLength) || titleLength <= 0) return true;
        const titleBuffer = Buffer.alloc((titleLength + 2) * 2);
        const copied = api.GetWindowTextW(hwnd, titleBuffer, titleLength + 1);
        if (!Number.isFinite(copied) || copied <= 0) return true;
        const title = titleBuffer.toString('utf16le', 0, copied * 2);
        if (title.trim().length === 0) return true;
        const rectOut: Record<string, number> = {};
        if (!api.GetWindowRect(hwnd, rectOut)) return true;
        const left = Number(rectOut.left);
        const top = Number(rectOut.top);
        const right = Number(rectOut.right);
        const bottom = Number(rectOut.bottom);
        const width = right - left;
        const height = bottom - top;
        if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return true;
        const pidOut = [0];
        try { api.GetWindowThreadProcessId(hwnd, pidOut); } catch { /* pid is optional */ }
        const pid = Number(pidOut[0] ?? 0);
        const rect: Rect = { x: left, y: top, width, height };
        rows.push({
          hwnd,
          title,
          rect,
          foreground: hwnd === foregroundHwnd,
          ...(Number.isFinite(pid) && pid > 0 ? { processId: pid } : {}),
        });
        return true;
      } catch {
        return true;
      }
    }, 0);
  } catch {
    if (!timedOut) return { windows: [], unavailableReason: 'enumeration-error' };
  }
  if (timedOut) return { windows: [], timedOut: true };
  return { windows: rows, ...(capped ? { truncated: true } : {}) };
}

/**
 * Collect the bare-observe desktop fallback with fail-soft semantics: non-Windows,
 * missing koffi/user32, a callback exception or exceeding the budget all return
 * empty windows + null summary instead of throwing into newtype.observe.
 */
export function collectBareObserveDesktopFallback(
  options: DesktopWindowProbeOptions = {},
  dependencies: DesktopWindowProbeDependencies = {},
): DesktopObservationFallback {
  const platform = dependencies.platform ?? process.platform;
  if (platform !== 'win32') return { windows: [], textSummary: null, unavailableReason: 'unsupported-platform' };
  const now = dependencies.now ?? (() => performance.now());
  const timeoutMs = positiveInt(options.timeoutMs, BARE_OBSERVE_DESKTOP_PROBE_BUDGET_MS, 1, 1_000);
  const maxWindows = positiveInt(options.maxWindows, BARE_OBSERVE_DESKTOP_WINDOW_LIMIT, 1, 64);
  const started = now();
  const deadline = started + timeoutMs;
  let enumeration: DesktopWindowEnumeration;
  try {
    enumeration = (dependencies.enumerate ?? enumerateDesktopWindowsViaKoffi)({
      deadline,
      maxWindows,
      maxCalls: BARE_OBSERVE_DESKTOP_MAX_ENUM_CALLS,
    });
  } catch {
    return { windows: [], textSummary: null, unavailableReason: 'enumeration-error' };
  }
  if (enumeration.timedOut === true || now() - started > timeoutMs) {
    return { windows: [], textSummary: null, unavailableReason: 'timeout' };
  }
  if (enumeration.unavailableReason !== undefined) {
    return { windows: [], textSummary: null, unavailableReason: enumeration.unavailableReason };
  }
  const fallback = buildBareObserveDesktopFallback(enumeration.windows ?? [], options);
  return enumeration.truncated === true && fallback.truncated !== true
    ? { ...fallback, truncated: true }
    : fallback;
}
