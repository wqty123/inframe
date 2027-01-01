# PDF Source Vector Stream Adapter (Refs #374)

> **Current baseline:** `origin/main @ cc1874d67c635b7ed65251ac053da45ea2b0a90d` (2027-01-02). This is a contract-level document (offline/unit tests only). PR `#395` adds the native `layer1.documentVectors` pdfium producer and PR `#399` adds the `DocumentVectorsClient` TS RPC bridge. Live extraction requires `pdfium.dll` (`NEWTYPE_PDFIUM_LIBRARY`); see [README.md](../../README.md) for the contract-vs-real-machine split and external prerequisites.

This document defines the pure TypeScript boundary for the PDF **分介质适配器** (substrate adapter)
called for by #374: **PDF source vector stream + self-drawn canvas**.  The
module adds a source-neutral vector-stream contract and a PDF adapter.  It does
not add a fifth MCP tool, change the four universal primitives
(`newtype.observe`, `newtype.paint`, `newtype.act`, `newtype.recall`), parse raw
PDF content streams, or claim that a raster page is vector-direct content.

## Why this layer exists

Existing PDF code is a text path (`native/win-layer1/src/document_text.rs`,
`pdfium-render`, with a `lopdf` fallback).  It returns `DocumentTextResult`,
`DocumentTextFragment { text, rect }`, and tables; it has no path geometry,
paint style, crop/rotation normalization, viewport mapping, or render cache
key.  There was no document-vector-stream adapter, so this work fills that
gap rather than replacing the text pipeline.

`pdfium-render` already enumerates page objects and path segments.  The
intended producer for `PdfVectorPageSource` is therefore pdfium's
`PdfPage`/`PdfPageObject`/`PdfPathSegment` API (not a new PDF parser):

```text
pdfium page objects ──> PdfVectorPageSource  (raw, PDF points, bottom-left)
                         │
                         ▼  normalizePdfVectorPage()
                 DocumentVectorPageStream    (page-normalized, top-left)
                    ├─> buildPdfVectorRenderPlan() + cache key ─> renderer
                    └─> buildPdfVectorLivingNodes() ─> LivingNode[]
```

## Source contract (`PdfVectorPageSource`)

A backend supplies one page at a time in PDF user-space points:

```ts
interface PdfVectorPageSource {
  documentHash: string;             // raw content hash; never a temp path/host key
  pageIndex: number;                // 0-based, pageIndex < pageCount
  pageCount: number;
  mediaBox: PdfRect;                // left/bottom/right/top, points
  cropBox?: PdfRect;                // defaults to mediaBox; intersected with it
  rotation?: 0 | 90 | 180 | 270;    // clockwise display rotation
  objects: readonly PdfVectorObjectSource[];
}
```

Objects carry a stable `objectIndex` (the page-object enumerator index):

- `path` — bounds, `move`/`line`/`cubic`/`close` segments, optional fill/stroke
  color, `strokeWidthPt`, and `fillRule: 'nonzero' | 'evenodd'`.
- `text` — bounds, text string, optional fill color.  This is a text/metadata
  command, not a claim that glyph outlines were extracted.
- `image` — bounds only; it is emitted as an unresolved object and needs the
  raster/OCR fallback (it is never declared `vector_direct`).
- `unsupported` — optional `sourceKind` and `reason` for shading, XObject forms,
  or other page-object kinds the backend cannot enumerate as paths.

Malformed boxes, non-finite coordinates, invalid rotations, duplicate
`objectIndex` values, non-`move`-first paths, invalid colors, and out-of-range
page indexes throw.  A `documentHash` must be a raw content hash (not a
`pdf:`/`hash:` host-key value).  Visible unsupported objects are returned in
`unresolved[]`; they are never silently dropped.  Objects of any kind that are
entirely outside the visible page are omitted from the normalized stream.

Normalization is bounded and cancelable: `options.signal` is checked at page
entry, between objects and while reading path segments.  `DocumentVectorExtractionOptions`
accepts `maxObjects` (default 16,384), `maxSegments` (262,144 page total) and
`maxTextChars` (1,048,576 **cumulative page** characters across text commands and
unsupported `sourceKind`/`reason` strings; individual fields are also rejected
above it).  Exceeding a budget throws instead of allocating without bound; pass
a smaller budget for stricter low-latency pages.

## Normalized output (`DocumentVectorPageStream`)

`normalizePdfVectorPage(source)` emits `DocumentVectorPageStream`:

- `coordinateSpace: 'documentNormalizedTopLeft'`; x grows right, y grows down.
- Top-left page coordinates are computed from the **effective visible box**
  `mediaBox ∩ cropBox`, after applying the clockwise rotation.  Page dimensions
  swap for 90°/270° (`pageWidthPt`/`pageHeightPt`).
- `bounds` are the visible-page bounds clipped to the unit page.  An object whose
  un-clamped page rect has no visible overlap is omitted (it is not collapsed into
  a fake zero-width boundary rectangle).  Path points stay exact and may exceed
  `[0,1]`; the renderer clips them to the page edge.  Genuine zero-thickness
  horizontal/vertical strokes inside the page are preserved.
- Page-local coordinates are deliberately *not* `LivingNode.normRect`.  The
  latter is Client Area–normalized and is produced only after a viewport affine.
- `completeness`: `complete` when no unresolved objects exist, `partial` when
  vector commands coexist with fallback objects, and `unsupported` when there
  are only fallback objects.
- `contentHash` is a SHA-256 of the normalized page identity, geometry, style,
  and unresolved records (stable canonical JSON, independent of object key
  order).  Tightly normalized coordinates are quantized at 1e-12 to remove
  benign floating-point noise from affine arithmetic without losing precision.
  The normalizer returns a deep-frozen stream (all nested arrays/objects,
  including a shallow-frozen external stream after verification).  Consumers
  that accept a plain stream re-verify this hash against the normalized body
  and reject a forged/stale `contentHash` before using it in a cache key or
  render plan; verified identities are memoized in a WeakSet so repeated plan
  lookups do not re-hash a page.

### PDF to page-normalized affine

For visible box `(L,B,R,T)`, `W=R−L`, `H=T−B`:

| rotation | normalized `(x,y)` | page size |
|---|---|---|
| 0° | `((px−L)/W, (T−py)/H)` | `W × H` |
| 90° | `((py−B)/H, (px−L)/W)` | `H × W` |
| 180° | `((R−px)/W, (py−B)/H)` | `W × H` |
| 270° | `((T−py)/H, (R−px)/W)` | `H × W` |

`pdfPageToNormalizedMatrix(page)` exposes the equivalent six-number column-major
affine `[a,b,c,d,e,f]`.

## Render hand-off and cache key

```ts
const viewport: PdfVectorViewport = {
  clientPhysicalWidthPx, clientPhysicalHeightPx, dpr, // physical px + DPR metadata
  pageToClient: [sx, 0, 0, sy, tx, ty],        // page-normalized -> client-normalized
};
const plan = buildPdfVectorRenderPlan(stream, viewport);
const key = pdfVectorRenderCacheKey(stream, viewport);
```

`PdfVectorRenderPlan` carries the frozen normalized commands plus the viewport
affine and a unit-page clip for the self-drawn canvas.  It is a hand-off envelope
only: rasterization/painting remains the renderer's job.  The viewport fields are
**physical** client pixels (`clientPhysicalWidthPx`/`clientPhysicalHeightPx` add
up the DPR; the adapter does not multiply them again) and `dpr` is explicit
raster/cache metadata.  `pdfVectorRenderCacheKey` combines `contentHash`, page
identity/geometry, target physical pixels, DPR, and the page-to-client affine.
Changing content, page placement, scroll/zoom geometry, target size, or DPR
therefore misses the cache; no OCR/AI call is introduced on this deterministic
path.  The normalizer's deep-frozen output and the recomputed-hash guard keep the
plan references immutable/integrity-checked.

## LivingNode projection

`buildPdfVectorLivingNodes(stream, context)` is the bridge into #374's
cross-substrate contract:

- `nodeId = pdf:<documentHash>:p<pageIndex>:o<objectIndex>`, where the input
  `documentHash` is a raw content hash (host-key prefixes are rejected).
- `substrate: 'pdf'`, `epoch` and client timestamps come from the caller; the
  source default writability is `readonly`, and `tier` defaults to `1`.
- `normRect` is `command.bounds` transformed through `viewport.pageToClient`,
  clipped to the Client Area and rounded with the existing LivingNode helpers.
  `box` is the physical pixel rectangle from `normRectToPhysicalRect` using the
  same rounded edges (store it as the `SpatialObject.box`).  For a zero-thickness
  stroked line—or any sub-pixel shape whose rounded physical box collapses on an
  axis—only the `LivingNode` hit box is widened to at least one physical pixel
  along that axis so the existing `SpatialObjectGraph` positive-area gate accepts
  it; the page stream keeps the exact line geometry.
- `anchor` uses `coordinateSpace: 'clientNormalized'` and carries
  `documentKey`/`hostKey`/`documentHash`.  `hostKey` is `hash:<documentHash>` to
  match the current runtime's `anchor.documentHash` precedence in `bridge.ts`
  and `layer1-client.ts` (a caller-supplied `context.documentKey` overrides the
  default `documentKey`); `hwnd` is supplied by the caller.
- Text commands also emit a `pinnedSpans` entry (`quoteExact`, `pageIndex`,
  `normFallback`) for the existing recall re-anchoring path.
- Image/unsupported objects produce no vector `LivingNode`.  A caller that
  claims direct `vector_direct` conversion must only use nodes from
  vector commands and must keep the raster/OCR fallback for unresolved items.

## Integration edges deliberately left out of this pure-TS change

1. On the `cc1874d` baseline the native producer and TS RPC client now exist:
   `native/win-layer1/src/document_vectors.rs` / `layer1.documentVectors` (#395)
   and `runtime/src/document-vectors-client.ts` (#399). This pure-TS adapter
   still performs no drawing: a live `pdfium.dll` path has not been executed on
   a physical host (#395 noted no PDFium DLL locally), and the render plan still
   has no self-drawn canvas sink.
2. `diagram.rs`'s resvg/tiny-skia path is an SVG rasterizer, not a PDF canvas
   entrypoint.  The `PdfVectorRenderPlan` is ready for a future self-drawn
   canvas sink, but this module performs no drawing.
3. Glyph outlines, clipping masks, shading/patterns, XObjects, transparency and
   blend modes are not fully represented by path enumeration.  They remain
   unresolved/fallback cases until a producer and renderer cover them; the
   adapter never invents geometry for them.
4. The existing `document_text.rs` text/table path and `Layer1Client`
   `layer1.documentText` contract are unchanged.

## Tests

`runtime/test/pdf-vector-adapter.test.ts` covers CropBox offsets (including
non-zero CropBox with 90°/270° rotation), all four rotations, cubic path
normalization, paint styles, clipped/exact path geometry, fully off-page source
objects (no phantom LivingNodes), zero-thickness stroked-line hit boxes, explicit
image/unsupported fallback, fail-closed numeric validation, extraction budgets
and mid-stream AbortSignal handling, deterministic content hashes, tampered-hash
rejection, cache-key sensitivity, LivingNode projection/clipping, and the fixed
four-MCP-primitive boundary.

```text
npm test --workspace @newtype/runtime  # tsc + copy-vendor + node --test
node --test runtime/dist/test/pdf-vector-adapter.test.js
```
