import {
  DEFAULT_POLICY_EXCLUDES,
  HARD_PROTECTED_EXCLUDES,
  type ExcludeCategory,
  type Policy,
  type ProcessDescriptor,
  type Result,
  type SafetyInspectorPort,
  type SafetyVerdict,
  type WriteDepth,
} from '@inframe/core-types';

/**
 * Default hard safety gate blocking kernel anti-cheat & Windows PPL processes
 * from any process-level L3/L4 injection or hooking.
 */
export class DefaultSafetyInspector implements SafetyInspectorPort {
  private whitelist = new Set<string>();

  setWhitelist(exeNames: string[]): void {
    this.whitelist = new Set(exeNames.map((n) => n.toLowerCase()));
  }

  inspect(proc: ProcessDescriptor): SafetyVerdict {
    if (proc.detectedAntiCheats.length > 0) {
      return {
        allowed: false,
        reason: 'anti_cheat',
        detail: `Blocked due to anti-cheat: ${proc.detectedAntiCheats.join(', ')}`,
      };
    }
    if (proc.isProtectedPpl) {
      return {
        allowed: false,
        reason: 'ppl_protected',
        detail: `Blocked due to Windows PPL protection on ${proc.exeName}`,
      };
    }
    if (!this.whitelist.has(proc.exeName.toLowerCase())) {
      return {
        allowed: false,
        reason: 'not_whitelisted',
        detail: `${proc.exeName} is not in the explicit process hook whitelist`,
      };
    }
    return { allowed: true, maxAllowedDepth: 4 };
  }
}

export function createSafePolicy(
  input: Omit<Policy, 'exclude'> & { exclude?: ExcludeCategory[] },
): Policy {
  const mergedExcludes = new Set<ExcludeCategory>([
    ...(input.exclude ?? DEFAULT_POLICY_EXCLUDES),
    ...HARD_PROTECTED_EXCLUDES,
  ]);
  return {
    ...input,
    exclude: [...mergedExcludes],
  };
}

/**
 * Explicitly negotiates write depth using Policy.fallbackChain without silent degradation.
 */
export function negotiateWriteDepth(
  policy: Policy,
  surfaceMaxDepth: WriteDepth,
  targetCategory?: ExcludeCategory,
): Result<{ selectedDepth: WriteDepth; degraded: boolean }> {
  if (targetCategory && policy.exclude.includes(targetCategory)) {
    return {
      ok: false,
      error: {
        code: 'POLICY_EXCLUDE_PROTECTED',
        message: `Target category "${targetCategory}" is excluded by policy "${policy.id}"`,
        recoverable: true,
      },
    };
  }

  for (let i = 0; i < policy.fallbackChain.length; i++) {
    const candidate = policy.fallbackChain[i];
    if (candidate <= surfaceMaxDepth) {
      return {
        ok: true,
        value: {
          selectedDepth: candidate,
          degraded: i > 0,
        },
      };
    }
  }

  return {
    ok: false,
    error: {
      code: 'DEPTH_UNSUPPORTED',
      message: `Surface maxDepth L${surfaceMaxDepth} does not satisfy policy fallbackChain [${policy.fallbackChain.join(', ')}]`,
      recoverable: false,
    },
  };
}
