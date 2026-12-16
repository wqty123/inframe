import type { Result } from './errors.js';
import type { WriteDepth } from './primitives.js';

export type KnownAntiCheat = 'EAC' | 'BattlEye' | 'Vanguard' | 'ACE' | 'nProtect';

export type ProcessDescriptor = {
  pid: number;
  exeName: string;
  isProtectedPpl: boolean;
  detectedAntiCheats: KnownAntiCheat[];
};

export type SafetyVerdict =
  | { allowed: true; maxAllowedDepth: WriteDepth }
  | { allowed: false; reason: 'anti_cheat' | 'ppl_protected' | 'not_whitelisted'; detail: string };

export interface SafetyInspectorPort {
  inspect(proc: ProcessDescriptor): SafetyVerdict;
}

export type HookBackend = 'dxgi_present' | 'vulkan_layer' | 'directwrite' | 'gdi' | 'unity_tmp' | 'unreal_ftext' | 'galgame_sig';

export interface ProcessHookDriverPort {
  attach(proc: ProcessDescriptor, backends: HookBackend[]): Promise<Result<{ attached: HookBackend[] }>>;
  detach(pid: number): Promise<Result<{ detached: boolean }>>;
  detachAll(): Promise<void>;
}
