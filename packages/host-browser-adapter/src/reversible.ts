/**
 * Reversible L3 DOM text replacement.
 *
 * Wraps `BrowserDomTextSurface.write()` in the unified `IReversibleAction`
 * contract so browser text edits flow through `TransactionCoordinator` with
 * the same prepare/preview/commit/rollback lifecycle (and Ledger diff) as
 * DirectWrite hooks, wallpaper edits and desktop-icon moves.
 *
 * Safety:
 * - `password_field` and `editable_input` blocks are refused at `prepare()`
 *   unless the caller explicitly passes `allowProtected: true`
 * - the requested depth is checked against the surface `maxDepth` at prepare
 * - `commit()` refuses to write when the document generation moved on since
 *   `prepare()` (`DOM_ACTION_STALE_GENERATION`) so a detached/re-rendered node
 *   is never modified
 * - `rollback()` restores the original text only while the generation still
 *   matches; after a navigation the old node no longer exists, so it is a
 *   no-op rather than clobbering new content
 */
import type { IReversibleAction, Ref, WriteDepth, WriteResult } from '@inframe/core-types';
import type { BrowserDomTextSurface } from './index.js';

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
  /** Allow rewriting password fields / editable inputs. Default false (fail closed). */
  readonly allowProtected?: boolean;
  /** Optional description override for the ledger. */
  readonly description?: string;
};

let actionCounter = 0;

function assertWriteOk(result: WriteResult): void {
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
  const allowProtected = options.allowProtected === true;
  // Resolve the selector eagerly at construction time so metadata.description is populated even
  // before prepare() runs; prepare() still re-validates the block and captures the prior text.
  const knownSelector = surface.getBlock(ref)?.selector ?? '';
  const actionId = options.actionId ?? `dom_text_replace:${surface.id}:${ref}:${(actionCounter += 1).toString(36)}`;

  let previousText: string | undefined;
  let preparedGeneration: number | undefined;
  let committed = false;

  const write = async (text: string): Promise<WriteResult> => {
    const result = await surface.write(ref, text, { depth, fitBox });
    assertWriteOk(result);
    return result;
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
      if (!allowProtected) {
        if (block.isPassword) {
          throw new DomActionError('POLICY_EXCLUDE_PROTECTED', `Refusing to rewrite password field "${block.selector}"`);
        }
        if (block.isEditable) {
          throw new DomActionError('POLICY_EXCLUDE_PROTECTED', `Refusing to rewrite editable input "${block.selector}"`);
        }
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
      assertWriteOk(await surface.write(ref, nextText, { depth, fitBox }));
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
      const result = await write(nextText);
      committed = true;
      return {
        ref,
        selector: knownSelector,
        generation: surface.generation,
        depthUsed: result.ok ? result.depthUsed : depth,
        changed: previousText !== nextText,
      };
    },

    async rollback(): Promise<void> {
      if (previousText === undefined) return;
      if (!committed) return;
      if (preparedGeneration !== undefined && surface.generation !== preparedGeneration) {
        // The node belonged to an older document generation; never write into the new one.
        committed = false;
        return;
      }
      await write(previousText);
      committed = false;
    },
  };
}
