/**
 * #374 follow-up: lightweight TypeScript client for the native
 * `layer1.documentVectors` RPC (PR #395) that feeds its JSON page source into
 * the existing `PdfVectorStreamAdapter` (PR #392).
 *
 * The native producer returns exactly `PdfVectorPageSource` JSON (camelCase
 * fields, raw PDF user-space points, bottom-left origin): the adapter owns
 * CropBox/rotation normalization, content hashing and fail-closed validation.
 * This module adds:
 *   - request validation with the native budget caps (local -32602 errors
 *     before any transport call);
 *   - exact budget passthrough to both the RPC params and adapter extraction
 *     limits, so a misbehaving producer cannot exceed the requested budget;
 *   - structured -32602 / -32050 error passthrough (transport errors are not
 *     swallowed or re-shaped);
 *   - fail-closed response validation and pageIndex matching. No geometry or
 *     pixels are invented: malformed responses reject, and unresolved objects
 *     stay `unresolved[]` exactly as the adapter produced them.
 *
 * Transport injection keeps this module pure and unit-testable:
 *   const client = new DocumentVectorsClient(new WindowsLayer1IpcClient(...));
 *   const { stream } = await client.fetchPage({ path, pageIndex: 0 });
 */

import {
  PDF_VECTOR_DEFAULT_EXTRACTION_LIMITS,
  type PdfVectorPageSource,
} from './pdf-vector-adapter.js';
import {
  pdfVectorStreamAdapter,
  type PdfVectorStreamAdapter,
} from './pdf-vector-adapter.js';
import type {
  DocumentVectorExtractionOptions,
  DocumentVectorPageStream,
  DocumentVectorStreamExtractor,
} from './document-vector-stream.js';

/** JSON-RPC method exposed by native win-layer1 (PR #395). */
export const LAYER1_DOCUMENT_VECTORS_METHOD = 'layer1.documentVectors' as const;

/** JSON-RPC codes emitted by the native handler for this method. */
export const DOCUMENT_VECTORS_ERROR_INVALID_PARAMS = -32602 as const;
export const DOCUMENT_VECTORS_ERROR_EXTRACTION_FAILED = -32050 as const;

/** Request shape accepted by native `layer1.documentVectors`. */
export interface DocumentVectorsRequest {
  /** Local PDF path (takes precedence over uri in native param parsing). */
  readonly path?: string;
  /** Document URI resolved by native document_text local_pdf_path. */
  readonly uri?: string;
  /** Zero-based PDF page index. */
  readonly pageIndex: number;
  /** Optional extraction budgets; native rejects values above the defaults. */
  readonly maxObjects?: number;
  readonly maxSegments?: number;
  readonly maxTextChars?: number;
}

/** Structural RPC seam satisfied by WindowsLayer1IpcClient and test mocks. */
export interface DocumentVectorsRpcTransport {
  documentVectors(params: DocumentVectorsRequest): Promise<unknown>;
}

export interface DocumentVectorsClientOptions {
  /** Override the adapter in tests (defaults to the real PDF vector adapter). */
  readonly adapter?: DocumentVectorStreamExtractor<PdfVectorPageSource>;
}

export interface DocumentVectorsFetchOptions {
  /** Optional abort signal; checked before/after RPC and inside the adapter. */
  readonly signal?: AbortSignal;
}

/** Result of one RPC call + adapter extraction (source is the raw native JSON). */
export interface DocumentVectorsPageResult {
  readonly request: DocumentVectorsRequest;
  readonly source: PdfVectorPageSource;
  readonly stream: DocumentVectorPageStream;
  /** Effective budgets actually enforced by the adapter for this fetch. */
  readonly effectiveLimits: {
    readonly maxObjects: number;
    readonly maxSegments: number;
    readonly maxTextChars: number;
  };
}

/** Structured client error (same numeric code space as the JSON-RPC handler). */
export class DocumentVectorsClientError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'DocumentVectorsClientError';
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}

const MAX_DOCUMENT_VECTORS_PATH_CHARS = 32_768;
const UINT32_MAX = 0xffff_ffff;

function invalidParams(message: string): never {
  throw new DocumentVectorsClientError(DOCUMENT_VECTORS_ERROR_INVALID_PARAMS, message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readOptionalDocumentSourceString(value: unknown, field: 'path' | 'uri'): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') invalidParams('layer1.documentVectors requires a local PDF path or resolvable document uri');
  if (value.length === 0 || value.trim().length === 0) {
    invalidParams('layer1.documentVectors ' + field + ' must be a non-empty string');
  }
  if (value.length > MAX_DOCUMENT_VECTORS_PATH_CHARS) {
    invalidParams('layer1.documentVectors ' + field + ' exceeds ' + MAX_DOCUMENT_VECTORS_PATH_CHARS + ' chars');
  }
  return value;
}

function readOptionalBudget(value: unknown, field: 'maxObjects' | 'maxSegments' | 'maxTextChars'): number | undefined {
  if (value === undefined) return undefined;
  const fallback = field === 'maxObjects'
    ? PDF_VECTOR_DEFAULT_EXTRACTION_LIMITS.maxObjects
    : field === 'maxSegments'
      ? PDF_VECTOR_DEFAULT_EXTRACTION_LIMITS.maxSegments
      : PDF_VECTOR_DEFAULT_EXTRACTION_LIMITS.maxTextChars;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    invalidParams('layer1.documentVectors ' + field + ' must be a non-negative integer');
  }
  if (value > fallback) {
    invalidParams('layer1.documentVectors ' + field + ' must not exceed the default budget (' + fallback + ')');
  }
  return value;
}

/**
 * Validate/copy one documentVectors request using the native parameter rules
 * (-32602 class). Only known fields are forwarded to the RPC params object.
 */
export function validateDocumentVectorsRequest(value: unknown): DocumentVectorsRequest {
  if (!isRecord(value)) invalidParams('layer1.documentVectors request must be an object');
  const path = readOptionalDocumentSourceString(value.path, 'path');
  const uri = readOptionalDocumentSourceString(value.uri, 'uri');
  if (path === undefined && uri === undefined) {
    invalidParams('layer1.documentVectors requires a local PDF path or resolvable document uri');
  }
  if (typeof value.pageIndex !== 'number' || !Number.isSafeInteger(value.pageIndex)
    || value.pageIndex < 0 || value.pageIndex > UINT32_MAX) {
    invalidParams('layer1.documentVectors requires a non-negative integer pageIndex');
  }
  const maxObjects = readOptionalBudget(value.maxObjects, 'maxObjects');
  const maxSegments = readOptionalBudget(value.maxSegments, 'maxSegments');
  const maxTextChars = readOptionalBudget(value.maxTextChars, 'maxTextChars');
  return {
    ...(path !== undefined ? { path } : {}),
    ...(uri !== undefined ? { uri } : {}),
    pageIndex: value.pageIndex,
    ...(maxObjects !== undefined ? { maxObjects } : {}),
    ...(maxSegments !== undefined ? { maxSegments } : {}),
    ...(maxTextChars !== undefined ? { maxTextChars } : {}),
  };
}

function effectiveLimits(request: DocumentVectorsRequest): {
  maxObjects: number;
  maxSegments: number;
  maxTextChars: number;
} {
  return {
    maxObjects: request.maxObjects ?? PDF_VECTOR_DEFAULT_EXTRACTION_LIMITS.maxObjects,
    maxSegments: request.maxSegments ?? PDF_VECTOR_DEFAULT_EXTRACTION_LIMITS.maxSegments,
    maxTextChars: request.maxTextChars ?? PDF_VECTOR_DEFAULT_EXTRACTION_LIMITS.maxTextChars,
  };
}

/**
 * Thin client: validate request -> one `layer1.documentVectors` RPC -> adapter.
 *
 * Transport errors (including structured JSON-RPC `-32602` / `-32050` with
 * message/data) propagate unchanged. Invalid responses and pageIndex
 * mismatches reject with code -32050 and detailed messages.
 */
export class DocumentVectorsClient {
  private readonly transport: DocumentVectorsRpcTransport;
  private readonly adapter: DocumentVectorStreamExtractor<PdfVectorPageSource>;

  constructor(
    transport: DocumentVectorsRpcTransport,
    options: DocumentVectorsClientOptions = {},
  ) {
    if (transport === null || typeof transport !== 'object'
      || typeof transport.documentVectors !== 'function') {
      throw new TypeError('DocumentVectorsClient requires a transport with documentVectors(params)');
    }
    this.transport = transport;
    this.adapter = options.adapter ?? pdfVectorStreamAdapter;
  }

  /**
   * Fetch one page source over the RPC and normalize it through the PR #392
   * PdfVectorStreamAdapter. The exact caller budgets are sent to native and
   * also enforced by the adapter (defence against a producer ignoring them).
   */
  async fetchPage(
    requestInput: DocumentVectorsRequest,
    options: DocumentVectorsFetchOptions = {},
  ): Promise<DocumentVectorsPageResult> {
    const request = validateDocumentVectorsRequest(requestInput);
    options.signal?.throwIfAborted();
    const raw = await this.transport.documentVectors({ ...request });
    options.signal?.throwIfAborted();
    if (!isRecord(raw)) {
      throw new DocumentVectorsClientError(
        DOCUMENT_VECTORS_ERROR_EXTRACTION_FAILED,
        'layer1.documentVectors returned a non-object PDF vector page source',
      );
    }
    const limits = effectiveLimits(request);
    const extractionOptions: DocumentVectorExtractionOptions = {
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      maxObjects: limits.maxObjects,
      maxSegments: limits.maxSegments,
      maxTextChars: limits.maxTextChars,
    };
    let stream: DocumentVectorPageStream;
    try {
      stream = await this.adapter.extractPage(raw as unknown as PdfVectorPageSource, extractionOptions);
    } catch (error) {
      if (options.signal?.aborted) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      throw new DocumentVectorsClientError(
        DOCUMENT_VECTORS_ERROR_EXTRACTION_FAILED,
        'layer1.documentVectors returned an invalid PDF vector page source: ' + detail,
        undefined,
        error,
      );
    }
    if (stream.pageIndex !== request.pageIndex) {
      throw new DocumentVectorsClientError(
        DOCUMENT_VECTORS_ERROR_EXTRACTION_FAILED,
        'layer1.documentVectors returned pageIndex ' + stream.pageIndex
          + ' but pageIndex ' + request.pageIndex + ' was requested',
      );
    }
    return {
      request,
      source: raw as unknown as PdfVectorPageSource,
      stream,
      effectiveLimits: limits,
    };
  }

  /** Convenience wrapper returning only the normalized page stream. */
  async fetchPageStream(
    request: DocumentVectorsRequest,
    options: DocumentVectorsFetchOptions = {},
  ): Promise<DocumentVectorPageStream> {
    const result = await this.fetchPage(request, options);
    return result.stream;
  }
}

/** Convenience factory for `new DocumentVectorsClient(rpc)`. */
export function createDocumentVectorsClient(
  rpc: DocumentVectorsRpcTransport,
  options: DocumentVectorsClientOptions = {},
): DocumentVectorsClient {
  return new DocumentVectorsClient(rpc, options);
}

/** Type-only re-export to make adapter/stream types available to callers. */
export type { DocumentVectorExtractionOptions, DocumentVectorPageStream, DocumentVectorStreamExtractor };
export type { PdfVectorPageSource };
export type { PdfVectorStreamAdapter };
