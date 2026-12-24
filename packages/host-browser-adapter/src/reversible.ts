/**
 * Reversible L3 DOM text replacement.
 *
 * Wraps `BrowserDomTextSurface.write()` in the unified `IReversibleAction`
 * contract so browser text edits flow through `TransactionCoordinator` with
 * the same prepare/preview/commit/rollback lifecycle (and Ledger diff) as
 * DirectWrite hooks, wallpaper edits and desktop-icon moves.
 *
 * Safety:
 * - `password_field` and `editable_input` blocks (the `HARD_PROTECTED_EXCLUDES`
 *   categories) are always refused at `prepare()`; there is no opt-out
 * - the requested depth is checked against the surface `maxDepth` at prepare
 * - `commit()` refuses to write when the document generation moved on since
 *   `prepare()` (`DOM_ACTION_STALE_GENERATION`) so a detached/re-rendered node
 *   is never modified
 * - `preview()` and `commit()` both mark the action as having modified the
 *   surface, so `rollback()` restores the captured original text even when a
 *   previewed commit fails (e.g. stale generation)
 * - `rollback()` restores the original text only while the generation still
 *   matches; after a navigation the old node no longer exists, so it is a
 *   no-op rather than clobbering new content — unless the block still holds
 *   exactly the text this action wrote, in which case the restore is safe
 */
import type { IReversibleAction, Ref, WriteDepth, WriteResult } from '@inframe/core-types';
import { HARD_PROTECTED_EXCLUDES, type ExcludeCategory } from '@inframe/core-types/policy';
import type { BrowserDomTextSurface, DomBlockNode } from './index.js';

export type DomActionErrorCode =
  | 'TEXT_SURFACE_UNSUPPORTED'
  | 'DEPTH_UNSUPPORTED'
  | 'POLICY_EXCLUDE_PROTECTED'
  | 'DOM_ACTION_NOT_PREPARED'
  | 'DOM_ACTION_STALE_GENERATION';

export class DomActionError extends Error {
  readonly code: DomActionErrorCode;
  constructor(code: DomActionErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'DomActionError';
    this.code = code;
  }
}

export type DomTextReplaceOptions = {
  readonly sessionId: string;
  readonly actionId?: string;
  readonly anchorFingerprint?: string;
  /** Write depth, defaults to L3 (the surface maximum). */
  readonly depth?: WriteDepth;
  /** Passed to `TextSurface.write`; defaults to true so translated text never overflows. */
  readonly fitBox?: boolean;
  /** Optional description override for the ledger. */
  readonly description?: string;
};

type ProtectedCategory = Extract<ExcludeCategory, 'password_field' | 'editable_input'>;

/** Hard-protected categories that are always refused, per `@inframe/core-types/policy`. */
const PROTECTED_CATEGORIES: ReadonlySet<ExcludeCategory> = new Set(HARD_PROTECTED_EXCLUDES);

/** Input types that are not text-entry controls; every other `<input>` is treated as editable. */
const NON_EDITABLE_INPUT_TYPES: ReadonlySet<string> = new Set([
  'button',
  'submit',
  'reset',
  'checkbox',
  'radio',
  'image',
  'file',
  'hidden',
  'range',
  'color',
]);

function selectorInputType(selector: string): string {
  const match = /\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s\]]+))/i.exec(selector);
  return (match?.[1] ?? match?.[2] ?? match?.[3] ?? '').trim().toLowerCase();
}

function selectorIsContentEditable(selector: string): boolean {
  if (!/\bcontenteditable\b/i.test(selector)) return false;
  return !/\bcontenteditable\s*=\s*["']?false\b/i.test(selector);
}

/**
 * Classifies a block into a hard-protected category using both the snapshot
 * flags and structural hints from tag/selector, so a block whose producer
 * forgot to set `isPassword`/`isEditable` still fails closed.
 */
function classifyProtectedBlock(block: Readonly<DomBlockNode>): ProtectedCategory | null {
  const tag = block.tagName.toLowerCase();
  const selector = block.selector;
  const inputType = tag === 'input' ? selectorInputType(selector) : '';

  if (block.isPassword === true || (tag === 'input' && inputType === 'password')) {
    return PROTECTED_CATEGORIES.has('password_field') ? 'password_field' : null;
  }
  if (
    block.isEditable === true ||
    tag === 'textarea' ||
    selectorIsContentEditable(selector) ||
    (tag === 'input' && !NON_EDITABLE_INPUT_TYPES.has(inputType))
  ) {
    return PROTECTED_CATEGORIES.has('editable_input') ? 'editable_input' : null;
  }
  return null;
}

let actionCounter = 0;

function assertWriteOk(result: WriteResult): asserts result is Extract<WriteResult, { ok: true }> {
  if (!result.ok) {
    throw new DomActionError(
      result.code === 'DEPTH_UNSUPPORTED' ? 'DEPTH_UNSUPPORTED' : 'TEXT_SURFACE_UNSUPPORTED',
      result.message,
    );
  }
}

/**
 * Creates an `IReversibleAction` that replaces `ref`'s text with `nextText` on
 * `surface`. Text is captured during `prepare()`; `commit()` writes the new
 * text; `rollback()` restores the captured original.
 */
export function createDomTextReplaceAction(
  surface: BrowserDomTextSurface,
  ref: Ref,
  nextText: string,
  options: DomTextReplaceOptions,
): IReversibleAction {
  const depth: WriteDepth = options.depth ?? 3;
  const fitBox = options.fitBox ?? true;
  // Resolve the selector eagerly at construction time so metadata.description is populated even
  // before prepare() runs; prepare() still re-validates the block and captures the prior text.
  const knownSelector = surface.getBlock(ref)?.selector ?? '';
  const actionId = options.actionId ?? `dom_text_replace:${surface.id}:${ref}:${(actionCounter += 1).toString(36)}`;

  let previousText: string | undefined;
  let preparedGeneration: number | undefined;
  let committed = false;
  let previewed = false;

  const write = async (text: string): Promise<WriteResult> => {
    const result = await surface.write(ref, text, { depth, fitBox });
    assertWriteOk(result);
    return result;
  };

  const clearApplied = (): void => {
    committed = false;
    previewed = false;
  };

  return {
    metadata: {
      actionId,
      kind: 'dom_text_replace',
      description: options.description ?? `Replace DOM text of ${knownSelector || ref}`,
      sessionId: options.sessionId,
      ...(options.anchorFingerprint === undefined ? {} : { anchorFingerprint: options.anchorFingerprint }),
    },

    async prepare(): Promise<void> {
      const block = surface.getBlock(ref);
      if (!block) {
        throw new DomActionError('TEXT_SURFACE_UNSUPPORTED', `Block ref "${ref}" not found in generation ${surface.generation}`);
      }
      const protectedCategory = classifyProtectedBlock(block);
      if (protectedCategory === 'password_field') {
        throw new DomActionError('POLICY_EXCLUDE_PROTECTED', `Refusing to rewrite protected password field "${block.selector}"`);
      }
      if (protectedCategory === 'editable_input') {
        throw new DomActionError('POLICY_EXCLUDE_PROTECTED', `Refusing to rewrite protected editable input "${block.selector}"`);
      }
      if (depth > surface.maxDepth) {
        throw new DomActionError('DEPTH_UNSUPPORTED', `Surface supports up to L${surface.maxDepth}, requested L${depth}`);
      }
      const current = await surface.read(ref);
      previousText = current.text;
      preparedGeneration = surface.generation;
    },

    async preview(): Promise<void> {
      if (previousText === undefined) throw new DomActionError('DOM_ACTION_NOT_PREPARED', 'preview() called before prepare()');
      const wasPreviewed = previewed;
      // Pessimistic: if `surface.write` throws mid-write the surface may already
      // have been modified, so keep `previewed` set and let rollback() restore.
      previewed = true;
      let result: WriteResult;
      try {
        result = await surface.write(ref, nextText, { depth, fitBox });
      } catch (err) {
        previewed = true;
        throw err;
      }
      if (!result.ok) {
        // A reported (non-throwing) failure from the surface means nothing was applied.
        previewed = wasPreviewed;
        assertWriteOk(result);
      }
    },

    async commit(): Promise<Record<string, unknown>> {
      if (previousText === undefined || preparedGeneration === undefined) {
        throw new DomActionError('DOM_ACTION_NOT_PREPARED', 'commit() called before prepare()');
      }
      if (surface.generation !== preparedGeneration) {
        throw new DomActionError(
          'DOM_ACTION_STALE_GENERATION',
          `document generation moved from ${preparedGeneration} to ${surface.generation}; refusing to write "${ref}"`,
        );
      }
      const wasCommitted = committed;
      // Pessimistic until the surface reports a non-throwing failure: a write that
      // throws may already have modified the node, and rollback() must still restore it.
      committed = true;
      let result: WriteResult;
      try {
        result = await surface.write(ref, nextText, { depth, fitBox });
      } catch (err) {
        committed = true;
        throw err;
      }
      if (!result.ok) {
        committed = wasCommitted;
        assertWriteOk(result);
      }
      return {
        ref,
        selector: knownSelector,
        generation: surface.generation,
        depthUsed: result.depthUsed,
        changed: previousText !== nextText,
      };
    },

    async rollback(): Promise<void> {
      if (previousText === undefined) return;
      if (!committed && !previewed) return;
      const original = previousText;
      if (preparedGeneration !== undefined && surface.generation !== preparedGeneration) {
        // The node belonged to an older document generation. Only restore when it
        // still holds exactly the text this action wrote (a generation bump that did
        // not re-render the node); otherwise never clobber new content.
        let currentText: string | undefined;
        try {
          currentText = (await surface.read(ref)).text;
        } catch {
          currentText = undefined;
        }
        if (currentText === undefined || currentText !== nextText) {
          clearApplied();
          return;
        }
        await write(original);
        clearApplied();
        return;
      }
      await write(original);
      clearApplied();
    },
  };
}
