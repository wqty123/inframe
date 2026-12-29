/**
 * Global EN/JA/ZH language policy (issue #237).
 *
 * A policy is a pure, serializable rule: translate eligible text surfaces into
 * one of EN / JA / ZH while excluding protected surface classes. It is
 * default-safe: `enabled` defaults to false, the runtime stays inert without
 * an explicit `languagePolicy` option, and the default protection set
 * (code / IDE / terminal / editable input / password / math) is re-injected
 * into every normalized policy so a caller cannot silently drop it.
 */
import {
  normalizeTransformLocaleTag,
  resolveTransformLocaleProfile,
  type TransformLocaleKey,
} from './transform-interlayer.js';

/** Supported global target languages (EN / JA / ZH). */
export type GlobalLanguageTarget = 'en' | 'ja' | 'zh';

export const GLOBAL_LANGUAGE_TARGETS: readonly GlobalLanguageTarget[] = Object.freeze(['en', 'ja', 'zh']);

/** Protected surface classes that a language policy must not transform. */
export type LanguagePolicyExcludeKind =
  | 'code_block'
  | 'ide_editor'
  | 'terminal'
  | 'editable_input'
  | 'password_field'
  | 'math_formula';

export type LanguagePolicySurfaceKind = 'text' | LanguagePolicyExcludeKind;

/** Default protection set injected into every normalized policy. */
export const LANGUAGE_POLICY_DEFAULT_EXCLUDES: readonly LanguagePolicyExcludeKind[] = Object.freeze([
  'code_block',
  'ide_editor',
  'terminal',
  'editable_input',
  'password_field',
  'math_formula',
]);

/** Safety-critical exclusions a policy input can never remove. */
export const LANGUAGE_POLICY_HARD_EXCLUDES: readonly LanguagePolicyExcludeKind[] = Object.freeze([
  'password_field',
]);

const EXCLUDE_ALIASES: Readonly<Record<string, LanguagePolicyExcludeKind>> = Object.freeze({
  code: 'code_block',
  code_block: 'code_block',
  ide: 'ide_editor',
  ide_editor: 'ide_editor',
  terminal: 'terminal',
  terminals: 'terminal',
  editable_input: 'editable_input',
  editable: 'editable_input',
  input: 'editable_input',
  password: 'password_field',
  password_field: 'password_field',
  password_input: 'password_field',
  math: 'math_formula',
  math_formula: 'math_formula',
});

export interface GlobalLanguagePolicyInput {
  readonly id?: string;
  /** Target language: 'en' | 'ja' | 'zh' (supported region/script tags such as zh-TW also work). */
  readonly targetLanguage?: string;
  /** Default-safe opt-in: absent/false keeps the policy inert. */
  readonly enabled?: boolean;
  /** Extra exclusions; the default protection set is always merged in. */
  readonly exclude?: readonly string[];
}

export interface GlobalLanguagePolicy {
  readonly id: string;
  readonly enabled: boolean;
  readonly targetLanguage: GlobalLanguageTarget;
  /** Effective TransformLocaleKey (en | ja | zh-CN | zh-TW). */
  readonly targetLocale: TransformLocaleKey;
  /** Canonical protected classes (always includes the default set). */
  readonly exclude: readonly LanguagePolicyExcludeKind[];
}

export type LanguagePolicyDecisionReason = 'apply' | 'disabled' | 'excluded' | 'unknown_surface';

export interface LanguagePolicySurfaceDecision {
  readonly apply: boolean;
  readonly targetLanguage: GlobalLanguageTarget | null;
  readonly targetLocale: TransformLocaleKey | null;
  readonly surfaceKind: string;
  readonly reason: LanguagePolicyDecisionReason;
}

/** Normalize an input surface kind (aliases such as code/terminal/password are accepted). */
export function normalizeLanguagePolicySurfaceKind(surfaceKind: unknown): string {
  if (typeof surfaceKind !== 'string') return '';
  const normalized = surfaceKind.trim().toLowerCase().replace(/[-\s]+/g, '_');
  if (normalized.length === 0) return '';
  if (normalized === 'text' || normalized === 'prose' || normalized === 'document_text') return 'text';
  return EXCLUDE_ALIASES[normalized] ?? normalized;
}

/** Resolve an EN/JA/ZH target language, or undefined for any other/invalid value. */
export function normalizeGlobalLanguageTarget(input: unknown): GlobalLanguageTarget | undefined {
  if (typeof input !== 'string') return undefined;
  const canonical = normalizeTransformLocaleTag(input);
  if (canonical === undefined) return undefined;
  const profile = resolveTransformLocaleProfile(canonical);
  if (profile.fallback) return undefined;
  return profile.language === 'en' || profile.language === 'ja' || profile.language === 'zh'
    ? profile.language
    : undefined;
}

function normalizeLanguagePolicyExcludes(input: unknown): readonly LanguagePolicyExcludeKind[] {
  const excluded = new Set<LanguagePolicyExcludeKind>([
    ...LANGUAGE_POLICY_DEFAULT_EXCLUDES,
    ...LANGUAGE_POLICY_HARD_EXCLUDES,
  ]);
  if (Array.isArray(input)) {
    for (const raw of input) {
      if (typeof raw !== 'string') continue;
      const normalized = normalizeLanguagePolicySurfaceKind(raw);
      if (normalized in EXCLUDE_ALIASES) excluded.add(EXCLUDE_ALIASES[normalized]!);
      else if (normalized === 'code_block' || normalized === 'ide_editor' || normalized === 'terminal'
        || normalized === 'editable_input' || normalized === 'password_field' || normalized === 'math_formula') {
        excluded.add(normalized);
      }
    }
  }
  return Object.freeze([...excluded]);
}

/**
 * Normalize an untrusted policy input. Returns null for a missing/invalid target
 * (fail-safe: callers get no active policy). `enabled` is strictly opt-in.
 */
export function normalizeGlobalLanguagePolicy(
  input: GlobalLanguagePolicyInput | null | undefined,
): GlobalLanguagePolicy | null {
  if (input === null || input === undefined || typeof input !== 'object') return null;
  const target = normalizeGlobalLanguageTarget(input.targetLanguage);
  if (target === undefined) return null;
  const profile = resolveTransformLocaleProfile(input.targetLanguage);
  return Object.freeze({
    id: typeof input.id === 'string' && input.id.trim().length > 0 ? input.id.trim() : 'global-language-policy',
    enabled: input.enabled === true,
    targetLanguage: target,
    targetLocale: profile.locale,
    exclude: normalizeLanguagePolicyExcludes(input.exclude),
  });
}

/** True when the normalized surface kind is on the policy's exclusion list. */
export function isLanguagePolicySurfaceExcluded(
  policy: GlobalLanguagePolicy,
  surfaceKind: unknown,
): boolean {
  const kind = normalizeLanguagePolicySurfaceKind(surfaceKind);
  return (policy.exclude as readonly string[]).includes(kind);
}

/**
 * Pure per-surface gate: transform only an enabled policy's non-excluded text
 * surface. Excluded classes (code/terminal/password/...), disabled policies and
 * unknown surface kinds all fail closed with a stable reason code.
 */
export function evaluateGlobalLanguagePolicy(
  policy: GlobalLanguagePolicy | null | undefined,
  surfaceKind: unknown,
): LanguagePolicySurfaceDecision {
  const kind = normalizeLanguagePolicySurfaceKind(surfaceKind);
  const denied = (reason: LanguagePolicyDecisionReason): LanguagePolicySurfaceDecision => ({
    apply: false,
    targetLanguage: null,
    targetLocale: null,
    surfaceKind: kind,
    reason,
  });
  if (policy === null || policy === undefined || policy.enabled !== true) return denied('disabled');
  if ((policy.exclude as readonly string[]).includes(kind)) return denied('excluded');
  if (kind !== 'text') return denied('unknown_surface');
  return {
    apply: true,
    targetLanguage: policy.targetLanguage,
    targetLocale: policy.targetLocale,
    surfaceKind: kind,
    reason: 'apply',
  };
}
