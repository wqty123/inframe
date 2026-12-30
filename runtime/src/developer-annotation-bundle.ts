/**
 * Developer F12 / PPT-style direct-manipulation annotation bundle (issue #156).
 *
 * A single Enter press compiles every pending live-element edit into one
 * deterministic, JSON-serializable payload:
 *
 *   - live element ids and their identity
 *   - bounds / transform deltas
 *   - color and typography edits
 *   - curve tension handle edits
 *   - multi-point spatial notes (normalized + target-local + page-space)
 *
 * Production wiring: InframeRuntime owns a builder (developerAnnotationBuilder)
 * and the existing inframe.act local developerAnnotation.* operations plus the
 * developerAnnotation.commit Enter path validate and publish the bundle through
 * the existing uiEvents/ledger channels (no fifth MCP primitive). It reuses only
 * the pure geometry helpers from spatial-patch.ts so wire numbers match.
 */

import type { Rect } from './types.js';
import { deriveTransformDelta } from './spatial-patch.js';
import type { SpatialTransformDelta } from './spatial-patch.js';

/** Wire discriminator for the already-Entered developer annotation bundle. */
export const DEVELOPER_ANNOTATION_BUNDLE_KIND = 'newtype.developer-annotation-bundle' as const;
/** Wire revision for the developer annotation bundle contract. */
export const DEVELOPER_ANNOTATION_BUNDLE_PROTOCOL_VERSION = 1 as const;

/** Bounded payload limits: every Enter bundle stays small and local. */
export const DEVELOPER_ANNOTATION_MAX_ELEMENTS = 64;
export const DEVELOPER_ANNOTATION_MAX_NOTES = 256;
export const DEVELOPER_ANNOTATION_MAX_NOTE_CHARS = 4096;
export const DEVELOPER_ANNOTATION_MAX_CURVE_HANDLES = 32;

const MAX_ELEMENT_ID_CHARS = 512;
const MAX_HANDLE_ID_CHARS = 128;

/** Supported semantic color channels (matching L1 host CSS variables). */
export const DEVELOPER_COLOR_PROPERTIES = ['text', 'background', 'accent', 'border'] as const;
export type DeveloperColorProperty = (typeof DEVELOPER_COLOR_PROPERTIES)[number];

export type DeveloperRgb = readonly [number, number, number];

export interface DeveloperColorEdit {
  readonly property: DeveloperColorProperty;
  readonly rgb: DeveloperRgb;
}

/** Supported typography / spacing properties for direct edits. */
export const DEVELOPER_TYPOGRAPHY_PROPERTIES = [
  'fontFamily',
  'fontSize',
  'fontWeight',
  'fontStyle',
  'lineHeight',
  'letterSpacing',
  'spacing',
] as const;
export type DeveloperTypographyProperty = (typeof DEVELOPER_TYPOGRAPHY_PROPERTIES)[number];
export type DeveloperTypographyValue = string | number;

export interface DeveloperTypographyEdit {
  readonly property: DeveloperTypographyProperty;
  readonly value: DeveloperTypographyValue;
}

/**
 * One direct-manipulation curve tension handle result. Tension is normalized
 * to [0, 1] (0 = loose/straight, 1 = tight/smooth).
 */
export interface DeveloperCurveTensionEdit {
  readonly handleId: string;
  readonly tension: number;
}

/** One compiled spatial note. index is its position in the bundle notes array. */
export interface DeveloperSpatialNote {
  readonly id: string;
  readonly index: number;
  readonly elementId: string;
  readonly text: string;
  /** Normalized [0,1] coordinates relative to targetBounds. */
  readonly nx: number;
  readonly ny: number;
  /** Target-local pixels. */
  readonly x: number;
  readonly y: number;
  /** Page-space pixels (targetBounds.x + x, targetBounds.y + y). */
  readonly px: number;
  readonly py: number;
}

export interface DeveloperAnnotationElementPatch {
  readonly elementId: string;
  readonly originalBounds: Rect;
  readonly targetBounds: Rect;
  readonly transformDelta: SpatialTransformDelta;
  readonly colorEdits: readonly DeveloperColorEdit[];
  readonly typographyEdits: readonly DeveloperTypographyEdit[];
  readonly curveTensionEdits: readonly DeveloperCurveTensionEdit[];
}

/** One structured patch payload produced by pressing Enter once. */
export interface DeveloperAnnotationBundlePayload {
  readonly kind: typeof DEVELOPER_ANNOTATION_BUNDLE_KIND;
  readonly protocolVersion: typeof DEVELOPER_ANNOTATION_BUNDLE_PROTOCOL_VERSION;
  /** Sorted live element ids (the same set as elements[].elementId). */
  readonly elementIds: readonly string[];
  /** Sorted by elementId. */
  readonly elements: readonly DeveloperAnnotationElementPatch[];
  /** Multi-point notes in insertion order, indexed 0..n-1. */
  readonly notes: readonly DeveloperSpatialNote[];
}

export interface DeveloperElementTargetDraft {
  readonly elementId: string;
  readonly bounds: Rect;
}

export interface DeveloperSpatialNoteDraft {
  readonly id?: string;
  readonly elementId: string;
  readonly nx: number;
  readonly ny: number;
  readonly text: string;
}

export interface DeveloperSpatialNoteUpdate {
  readonly elementId?: string;
  readonly nx?: number;
  readonly ny?: number;
  readonly text?: string;
}

export interface DeveloperAnnotationBundleInit {
  readonly elements?: readonly DeveloperElementTargetDraft[];
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError(label + ' must be an object');
  return value;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function finiteNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(label + ' must be a finite number');
  }
  return value;
}

function boundedNumber(value: unknown, label: string, min: number, max: number): number {
  const number = finiteNumber(value, label);
  if (number < min || number > max) {
    throw new RangeError(label + ' must be between ' + min + ' and ' + max);
  }
  return number;
}

function nonEmptyText(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== 'string') throw new TypeError(label + ' must be a string');
  const trimmed = value.trim();
  if (trimmed.length === 0) throw new RangeError(label + ' must be non-empty');
  if (trimmed.length > maxLength) {
    throw new RangeError(label + ' must be at most ' + maxLength + ' characters');
  }
  return trimmed;
}

function normalizeBounds(value: unknown, label: string): Rect {
  const record = requireRecord(value, label);
  const x = finiteNumber(record.x, label + '.x');
  const y = finiteNumber(record.y, label + '.y');
  const width = finiteNumber(record.width, label + '.width');
  const height = finiteNumber(record.height, label + '.height');
  if (width < 0 || height < 0) {
    throw new RangeError(label + ' width and height must be non-negative');
  }
  return { x, y, width, height };
}

function normalizeRgb(value: unknown, label: string): DeveloperRgb {
  if (!Array.isArray(value) || value.length !== 3) {
    throw new TypeError(label + ' must be an [r, g, b] tuple');
  }
  const channels = [0, 1, 2].map((index) => finiteNumber(value[index], label + '[' + index + ']'));
  for (const channel of channels) {
    if (channel < 0 || channel > 255) {
      throw new RangeError(label + ' channels must be between 0 and 255');
    }
  }
  return [Math.round(channels[0]!), Math.round(channels[1]!), Math.round(channels[2]!)] as const;
}

function requireColorProperty(value: unknown): DeveloperColorProperty {
  if (typeof value !== 'string' || !(DEVELOPER_COLOR_PROPERTIES as readonly string[]).includes(value)) {
    throw new RangeError(
      'color property must be one of ' + DEVELOPER_COLOR_PROPERTIES.join(', ') + ': ' + String(value),
    );
  }
  return value as DeveloperColorProperty;
}

function requireTypographyProperty(value: unknown): DeveloperTypographyProperty {
  if (typeof value !== 'string' || !(DEVELOPER_TYPOGRAPHY_PROPERTIES as readonly string[]).includes(value)) {
    throw new RangeError(
      'typography property must be one of ' + DEVELOPER_TYPOGRAPHY_PROPERTIES.join(', ') + ': ' + String(value),
    );
  }
  return value as DeveloperTypographyProperty;
}

function normalizeTypographyValue(
  property: DeveloperTypographyProperty,
  value: unknown,
): DeveloperTypographyValue {
  switch (property) {
    case 'fontFamily': {
      const text = nonEmptyText(value, 'typography.fontFamily', 128);
      if (/[\u0000-\u001f\u007f]/.test(text)) {
        throw new RangeError('typography.fontFamily must not contain control characters');
      }
      return text;
    }
    case 'fontSize':
      return boundedNumber(value, 'typography.fontSize', 4, 512);
    case 'fontWeight': {
      const number = boundedNumber(value, 'typography.fontWeight', 1, 1000);
      if (!Number.isInteger(number)) throw new RangeError('typography.fontWeight must be an integer');
      return number;
    }
    case 'fontStyle':
      if (value !== 'normal' && value !== 'italic' && value !== 'oblique') {
        throw new RangeError("typography.fontStyle must be 'normal', 'italic' or 'oblique'");
      }
      return value;
    case 'lineHeight':
      return boundedNumber(value, 'typography.lineHeight', 0.5, 10);
    case 'letterSpacing':
      return boundedNumber(value, 'typography.letterSpacing', -100, 500);
    case 'spacing':
      return boundedNumber(value, 'typography.spacing', -1024, 1024);
    default:
      throw new RangeError('unsupported typography property: ' + String(property));
  }
}

function normalizeTension(value: unknown): number {
  return boundedNumber(value, 'curve tension', 0, 1);
}

function clampUnit(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function sameBounds(a: Rect, b: Rect): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

// ---------------------------------------------------------------------------
// Mutable builder state
// ---------------------------------------------------------------------------

interface MutableElementState {
  readonly elementId: string;
  readonly originalBounds: Rect;
  targetBounds: Rect;
  readonly colorEdits: Map<DeveloperColorProperty, DeveloperRgb>;
  readonly typographyEdits: Map<DeveloperTypographyProperty, DeveloperTypographyValue>;
  readonly curveTensions: Map<string, number>;
}

interface MutableSpatialNote {
  readonly id: string;
  elementId: string;
  nx: number;
  ny: number;
  text: string;
}

/**
 * Incremental collector for one Enter-to-patch gesture.
 *
 * Typical flow:
 *   const builder = new DeveloperAnnotationBundleBuilder({ elements: [...] });
 *   builder.translateElement('chart:1', 12, -4);
 *   builder.setColorEdit('chart:1', 'accent', [255, 128, 0]);
 *   builder.addSpatialNote({ elementId: 'chart:1', nx: 0.5, ny: 0.2, text: 'tighten' });
 *   const json = builder.serializeOnEnter();
 *
 * Every setter validates before mutating, and repeated edits of the same
 * property overwrite the pending value (incremental updates stay idempotent).
 */
export class DeveloperAnnotationBundleBuilder {
  private readonly elements = new Map<string, MutableElementState>();
  private notes: MutableSpatialNote[] = [];
  private nextNoteSerial = 0;

  constructor(init: DeveloperAnnotationBundleInit = {}) {
    const record = requireRecord(init, 'developer annotation bundle init');
    if (record.elements === undefined) return;
    if (!Array.isArray(record.elements)) {
      throw new TypeError('developer annotation bundle init.elements must be an array');
    }
    for (const target of record.elements) {
      const entry = requireRecord(target, 'developer annotation init element');
      this.trackElement(entry.elementId as string, entry.bounds as Rect);
    }
  }

  get elementCount(): number {
    return this.elements.size;
  }

  get noteCount(): number {
    return this.notes.length;
  }

  /** Sorted copy of all currently tracked live element ids. */
  get trackedElementIds(): readonly string[] {
    return [...this.elements.keys()].sort(compareStrings);
  }

  hasElement(elementId: string): boolean {
    return typeof elementId === 'string' && this.elements.has(elementId.trim());
  }

  /**
   * Registers one live element and its original bounds. Re-tracking the same
   * id with identical bounds is idempotent; changing its base bounds is an
   * error because the transform delta would become ambiguous.
   */
  trackElement(elementId: string, bounds: Rect): Rect {
    const id = nonEmptyText(elementId, 'elementId', MAX_ELEMENT_ID_CHARS);
    const original = normalizeBounds(bounds, 'element ' + id + ' bounds');
    const existing = this.elements.get(id);
    if (existing !== undefined) {
      if (!sameBounds(existing.originalBounds, original)) {
        throw new Error('developer annotation element already tracked with different bounds: ' + id);
      }
      return { ...existing.originalBounds };
    }
    if (this.elements.size >= DEVELOPER_ANNOTATION_MAX_ELEMENTS) {
      throw new RangeError('developer annotation bundle exceeds ' + DEVELOPER_ANNOTATION_MAX_ELEMENTS + ' elements');
    }
    this.elements.set(id, {
      elementId: id,
      originalBounds: original,
      targetBounds: { ...original },
      colorEdits: new Map(),
      typographyEdits: new Map(),
      curveTensions: new Map(),
    });
    return { ...original };
  }

  private requireElement(elementId: string, operation: string): MutableElementState {
    const id = nonEmptyText(elementId, 'elementId', MAX_ELEMENT_ID_CHARS);
    const element = this.elements.get(id);
    if (element === undefined) {
      throw new Error('unknown developer annotation element for ' + operation + ': ' + id);
    }
    return element;
  }

  /** Sets the absolute post-edit bounds for a tracked element. */
  setElementBounds(elementId: string, targetBounds: Rect): void {
    const element = this.requireElement(elementId, 'setElementBounds');
    const next = normalizeBounds(targetBounds, 'element ' + element.elementId + ' targetBounds');
    element.targetBounds = next;
  }

  /** Incrementally moves a tracked element (relative to its current target). */
  translateElement(elementId: string, dx: number, dy: number): void {
    const element = this.requireElement(elementId, 'translateElement');
    const x = finiteNumber(dx, 'translateElement.dx');
    const y = finiteNumber(dy, 'translateElement.dy');
    const current = element.targetBounds;
    element.targetBounds = normalizeBounds(
      { x: current.x + x, y: current.y + y, width: current.width, height: current.height },
      'element ' + element.elementId + ' translated bounds',
    );
  }

  /** Sets or overwrites one semantic color edit for a live element. */
  setColorEdit(elementId: string, property: DeveloperColorProperty, rgb: DeveloperRgb): void {
    const checkedProperty = requireColorProperty(property);
    const checkedRgb = normalizeRgb(rgb, 'colorEdit.' + checkedProperty);
    const element = this.requireElement(elementId, 'setColorEdit');
    element.colorEdits.set(checkedProperty, checkedRgb);
  }

  /** Removes a pending color edit; false when that property was not edited. */
  clearColorEdit(elementId: string, property: DeveloperColorProperty): boolean {
    const checkedProperty = requireColorProperty(property);
    const element = this.requireElement(elementId, 'clearColorEdit');
    return element.colorEdits.delete(checkedProperty);
  }

  /** Sets or overwrites one typography / spacing edit for a live element. */
  setTypographyEdit(
    elementId: string,
    property: DeveloperTypographyProperty,
    value: DeveloperTypographyValue,
  ): void {
    const checkedProperty = requireTypographyProperty(property);
    const checkedValue = normalizeTypographyValue(checkedProperty, value);
    const element = this.requireElement(elementId, 'setTypographyEdit');
    element.typographyEdits.set(checkedProperty, checkedValue);
  }

  /** Removes a pending typography edit; false when that property was not edited. */
  clearTypographyEdit(elementId: string, property: DeveloperTypographyProperty): boolean {
    const checkedProperty = requireTypographyProperty(property);
    const element = this.requireElement(elementId, 'clearTypographyEdit');
    return element.typographyEdits.delete(checkedProperty);
  }

  /** Sets/overwrites a curve tension handle (normalized [0,1]) for one element. */
  setCurveTension(elementId: string, handleId: string, tension: number): void {
    const handle = nonEmptyText(handleId, 'curve handleId', MAX_HANDLE_ID_CHARS);
    const checkedTension = normalizeTension(tension);
    const element = this.requireElement(elementId, 'setCurveTension');
    if (
      !element.curveTensions.has(handle)
      && element.curveTensions.size >= DEVELOPER_ANNOTATION_MAX_CURVE_HANDLES
    ) {
      throw new RangeError(
        'developer annotation element exceeds '
        + DEVELOPER_ANNOTATION_MAX_CURVE_HANDLES
        + ' curve tension handles',
      );
    }
    element.curveTensions.set(handle, checkedTension);
  }

  /** Removes one pending curve tension handle; false when it was not present. */
  clearCurveTension(elementId: string, handleId: string): boolean {
    const handle = nonEmptyText(handleId, 'curve handleId', MAX_HANDLE_ID_CHARS);
    const element = this.requireElement(elementId, 'clearCurveTension');
    return element.curveTensions.delete(handle);
  }

  private compileNote(note: MutableSpatialNote, index: number): DeveloperSpatialNote {
    const element = this.elements.get(note.elementId);
    if (element === undefined) {
      throw new Error('spatial note references unknown element: ' + note.elementId);
    }
    const bounds = element.targetBounds;
    const x = note.nx * bounds.width;
    const y = note.ny * bounds.height;
    return {
      id: note.id,
      index,
      elementId: note.elementId,
      text: note.text,
      nx: note.nx,
      ny: note.ny,
      x,
      y,
      px: bounds.x + x,
      py: bounds.y + y,
    };
  }

  /** Adds one point to the multi-point spatial note set; returns its compiled form. */
  addSpatialNote(draft: DeveloperSpatialNoteDraft): DeveloperSpatialNote {
    const record = requireRecord(draft, 'developer spatial note draft');
    const elementId = nonEmptyText(record.elementId, 'spatial note.elementId', MAX_ELEMENT_ID_CHARS);
    this.requireElement(elementId, 'addSpatialNote');
    const nx = clampUnit(finiteNumber(record.nx, 'spatial note.nx'));
    const ny = clampUnit(finiteNumber(record.ny, 'spatial note.ny'));
    const text = nonEmptyText(record.text, 'spatial note.text', DEVELOPER_ANNOTATION_MAX_NOTE_CHARS);
    if (this.notes.length >= DEVELOPER_ANNOTATION_MAX_NOTES) {
      throw new RangeError('developer annotation bundle exceeds ' + DEVELOPER_ANNOTATION_MAX_NOTES + ' notes');
    }
    let id: string;
    if (record.id !== undefined) {
      id = nonEmptyText(record.id, 'spatial note.id', 128);
      if (this.notes.some((note) => note.id === id)) {
        throw new Error('duplicate developer spatial note id: ' + id);
      }
    } else {
      do {
        this.nextNoteSerial += 1;
        id = 'note-' + this.nextNoteSerial;
      } while (this.notes.some((note) => note.id === id));
    }
    const note: MutableSpatialNote = { id, elementId, nx, ny, text };
    this.notes.push(note);
    return this.compileNote(note, this.notes.length - 1);
  }

  /** Patches one queued spatial note without allowing its id to change. */
  updateSpatialNote(noteId: string, patch: DeveloperSpatialNoteUpdate): DeveloperSpatialNote {
    const id = nonEmptyText(noteId, 'spatial note.id', 128);
    const index = this.notes.findIndex((note) => note.id === id);
    if (index < 0) throw new Error('unknown developer spatial note: ' + id);
    const record = requireRecord(patch, 'developer spatial note update');
    const current = this.notes[index]!;
    let elementId = current.elementId;
    if (record.elementId !== undefined) {
      elementId = nonEmptyText(record.elementId, 'spatial note.elementId', MAX_ELEMENT_ID_CHARS);
      this.requireElement(elementId, 'updateSpatialNote');
    }
    const nx = record.nx === undefined
      ? current.nx
      : clampUnit(finiteNumber(record.nx, 'spatial note.nx'));
    const ny = record.ny === undefined
      ? current.ny
      : clampUnit(finiteNumber(record.ny, 'spatial note.ny'));
    const text = record.text === undefined
      ? current.text
      : nonEmptyText(record.text, 'spatial note.text', DEVELOPER_ANNOTATION_MAX_NOTE_CHARS);
    const next: MutableSpatialNote = { id, elementId, nx, ny, text };
    this.notes[index] = next;
    return this.compileNote(next, index);
  }

  /** Removes one spatial note; false when the id is not queued. */
  removeSpatialNote(noteId: string): boolean {
    const id = nonEmptyText(noteId, 'spatial note.id', 128);
    const index = this.notes.findIndex((note) => note.id === id);
    if (index < 0) return false;
    this.notes.splice(index, 1);
    return true;
  }

  /** Clears only the notes and resets auto-id generation. */
  clearSpatialNotes(): void {
    this.notes = [];
    this.nextNoteSerial = 0;
  }

  /**
   * Compiles all pending edits without consuming them. The returned payload is
   * independent of later builder mutations.
   */
  compile(): DeveloperAnnotationBundlePayload {
    const sortedElements = [...this.elements.values()].sort((a, b) =>
      compareStrings(a.elementId, b.elementId));
    const elements: DeveloperAnnotationElementPatch[] = sortedElements.map((element) => {
      const colorEdits: DeveloperColorEdit[] = [];
      for (const property of DEVELOPER_COLOR_PROPERTIES) {
        const rgb = element.colorEdits.get(property);
        if (rgb !== undefined) colorEdits.push({ property, rgb: [rgb[0], rgb[1], rgb[2]] as const });
      }
      const typographyEdits: DeveloperTypographyEdit[] = [];
      for (const property of DEVELOPER_TYPOGRAPHY_PROPERTIES) {
        const value = element.typographyEdits.get(property);
        if (value !== undefined) typographyEdits.push({ property, value });
      }
      const curveTensionEdits: DeveloperCurveTensionEdit[] = [...element.curveTensions.entries()]
        .sort(([a], [b]) => compareStrings(a, b))
        .map(([handleId, tension]) => ({ handleId, tension }));
      return {
        elementId: element.elementId,
        originalBounds: { ...element.originalBounds },
        targetBounds: { ...element.targetBounds },
        transformDelta: deriveTransformDelta(element.originalBounds, element.targetBounds),
        colorEdits,
        typographyEdits,
        curveTensionEdits,
      };
    });
    return {
      kind: DEVELOPER_ANNOTATION_BUNDLE_KIND,
      protocolVersion: DEVELOPER_ANNOTATION_BUNDLE_PROTOCOL_VERSION,
      elementIds: sortedElements.map((element) => element.elementId),
      elements,
      notes: this.notes.map((note, index) => this.compileNote(note, index)),
    };
  }

  /** One Enter press: compiles the whole pending bundle, then clears the builder. */
  compileOnEnter(): DeveloperAnnotationBundlePayload {
    const payload = this.compile();
    this.clear();
    return payload;
  }

  /** Alias for compileOnEnter for Enter-to-commit call sites. */
  commitOnEnter(): DeveloperAnnotationBundlePayload {
    return this.compileOnEnter();
  }

  /** Deterministic JSON preview without consuming pending edits. */
  serialize(): string {
    return serializeDeveloperAnnotationBundle(this.compile());
  }

  /** One Enter press → deterministic JSON string; consumes the pending edits. */
  serializeOnEnter(): string {
    return serializeDeveloperAnnotationBundle(this.compileOnEnter());
  }

  /** Drops every pending element edit and spatial note. */
  clear(): void {
    this.elements.clear();
    this.clearSpatialNotes();
  }
}

// ---------------------------------------------------------------------------
// Payload validation and deterministic serialization
// ---------------------------------------------------------------------------

function validateColorEdits(value: unknown): DeveloperColorEdit[] {
  if (!Array.isArray(value)) throw new TypeError('element.colorEdits must be an array');
  const byProperty = new Map<DeveloperColorProperty, DeveloperRgb>();
  for (const raw of value) {
    const record = requireRecord(raw, 'color edit');
    const property = requireColorProperty(record.property);
    if (byProperty.has(property)) throw new Error('duplicate color edit property: ' + property);
    byProperty.set(property, normalizeRgb(record.rgb, 'colorEdit.' + property));
  }
  return DEVELOPER_COLOR_PROPERTIES
    .filter((property) => byProperty.has(property))
    .map((property) => ({ property, rgb: byProperty.get(property)! }));
}

function validateTypographyEdits(value: unknown): DeveloperTypographyEdit[] {
  if (!Array.isArray(value)) throw new TypeError('element.typographyEdits must be an array');
  const byProperty = new Map<DeveloperTypographyProperty, DeveloperTypographyValue>();
  for (const raw of value) {
    const record = requireRecord(raw, 'typography edit');
    const property = requireTypographyProperty(record.property);
    if (byProperty.has(property)) throw new Error('duplicate typography edit property: ' + property);
    byProperty.set(property, normalizeTypographyValue(property, record.value));
  }
  return DEVELOPER_TYPOGRAPHY_PROPERTIES
    .filter((property) => byProperty.has(property))
    .map((property) => ({ property, value: byProperty.get(property)! }));
}

function validateCurveTensionEdits(value: unknown): DeveloperCurveTensionEdit[] {
  if (!Array.isArray(value)) throw new TypeError('element.curveTensionEdits must be an array');
  if (value.length > DEVELOPER_ANNOTATION_MAX_CURVE_HANDLES) {
    throw new RangeError(
      'element.curveTensionEdits exceeds ' + DEVELOPER_ANNOTATION_MAX_CURVE_HANDLES + ' handles',
    );
  }
  const seen = new Set<string>();
  const edits: DeveloperCurveTensionEdit[] = [];
  for (const raw of value) {
    const record = requireRecord(raw, 'curve tension edit');
    const handleId = nonEmptyText(record.handleId, 'curve tension handleId', MAX_HANDLE_ID_CHARS);
    if (seen.has(handleId)) throw new Error('duplicate curve tension handleId: ' + handleId);
    seen.add(handleId);
    edits.push({ handleId, tension: normalizeTension(record.tension) });
  }
  return edits.sort((a, b) => compareStrings(a.handleId, b.handleId));
}

function validateElement(raw: unknown): DeveloperAnnotationElementPatch {
  const record = requireRecord(raw, 'developer annotation element');
  const elementId = nonEmptyText(record.elementId, 'element.elementId', MAX_ELEMENT_ID_CHARS);
  const originalBounds = normalizeBounds(record.originalBounds, 'element.originalBounds');
  const targetBounds = normalizeBounds(record.targetBounds, 'element.targetBounds');
  const deltaRecord = requireRecord(record.transformDelta, 'element.transformDelta');
  const transformDelta: SpatialTransformDelta = {
    dx: finiteNumber(deltaRecord.dx, 'transformDelta.dx'),
    dy: finiteNumber(deltaRecord.dy, 'transformDelta.dy'),
    dw: finiteNumber(deltaRecord.dw, 'transformDelta.dw'),
    dh: finiteNumber(deltaRecord.dh, 'transformDelta.dh'),
    scaleX: finiteNumber(deltaRecord.scaleX, 'transformDelta.scaleX'),
    scaleY: finiteNumber(deltaRecord.scaleY, 'transformDelta.scaleY'),
  };
  const derived = deriveTransformDelta(originalBounds, targetBounds);
  for (const key of ['dx', 'dy', 'dw', 'dh', 'scaleX', 'scaleY'] as const) {
    if (Math.abs(transformDelta[key] - derived[key]) > 1e-6) {
      throw new Error('element.transformDelta.' + key + ' does not match bounds for ' + elementId);
    }
  }
  return {
    elementId,
    originalBounds,
    targetBounds,
    transformDelta: derived,
    colorEdits: validateColorEdits(record.colorEdits),
    typographyEdits: validateTypographyEdits(record.typographyEdits),
    curveTensionEdits: validateCurveTensionEdits(record.curveTensionEdits),
  };
}

function validateNotes(
  value: unknown,
  elementById: Map<string, DeveloperAnnotationElementPatch>,
): DeveloperSpatialNote[] {
  if (!Array.isArray(value)) throw new TypeError('developer annotation bundle.notes must be an array');
  if (value.length > DEVELOPER_ANNOTATION_MAX_NOTES) {
    throw new RangeError('developer annotation bundle exceeds ' + DEVELOPER_ANNOTATION_MAX_NOTES + ' notes');
  }
  const seen = new Set<string>();
  return value.map((raw, index) => {
    const record = requireRecord(raw, 'developer spatial note');
    const id = nonEmptyText(record.id, 'spatial note.id', 128);
    if (seen.has(id)) throw new Error('duplicate developer spatial note id: ' + id);
    seen.add(id);
    if (record.index !== index) throw new RangeError('spatial note.index must equal its array position');
    const elementId = nonEmptyText(record.elementId, 'spatial note.elementId', MAX_ELEMENT_ID_CHARS);
    const element = elementById.get(elementId);
    if (element === undefined) throw new Error('spatial note references unknown element: ' + elementId);
    const text = nonEmptyText(record.text, 'spatial note.text', DEVELOPER_ANNOTATION_MAX_NOTE_CHARS);
    const nx = finiteNumber(record.nx, 'spatial note.nx');
    const ny = finiteNumber(record.ny, 'spatial note.ny');
    if (nx < 0 || nx > 1 || ny < 0 || ny > 1) {
      throw new RangeError('spatial note normalized coordinates must be within [0, 1]');
    }
    const x = finiteNumber(record.x, 'spatial note.x');
    const y = finiteNumber(record.y, 'spatial note.y');
    const px = finiteNumber(record.px, 'spatial note.px');
    const py = finiteNumber(record.py, 'spatial note.py');
    const expectedX = nx * element.targetBounds.width;
    const expectedY = ny * element.targetBounds.height;
    const expectedPx = element.targetBounds.x + expectedX;
    const expectedPy = element.targetBounds.y + expectedY;
    if (
      Math.abs(x - expectedX) > 1e-6
      || Math.abs(y - expectedY) > 1e-6
      || Math.abs(px - expectedPx) > 1e-6
      || Math.abs(py - expectedPy) > 1e-6
    ) {
      throw new Error('spatial note coordinates do not match its normalized anchor: ' + id);
    }
    return { id, index, elementId, text, nx, ny, x, y, px, py };
  });
}

/**
 * Strictly validates a compiled developer annotation bundle and returns a
 * canonical copy (elements/edits sorted by their schema order). Malformed or
 * internally inconsistent payloads throw instead of reaching a code agent.
 */
export function validateDeveloperAnnotationBundle(value: unknown): DeveloperAnnotationBundlePayload {
  const record = requireRecord(value, 'developer annotation bundle');
  if (record.kind !== DEVELOPER_ANNOTATION_BUNDLE_KIND) {
    throw new TypeError('developer annotation bundle.kind must be ' + DEVELOPER_ANNOTATION_BUNDLE_KIND);
  }
  if (record.protocolVersion !== DEVELOPER_ANNOTATION_BUNDLE_PROTOCOL_VERSION) {
    throw new RangeError(
      'developer annotation bundle.protocolVersion must be ' + DEVELOPER_ANNOTATION_BUNDLE_PROTOCOL_VERSION,
    );
  }
  if (!Array.isArray(record.elements)) {
    throw new TypeError('developer annotation bundle.elements must be an array');
  }
  if (record.elements.length > DEVELOPER_ANNOTATION_MAX_ELEMENTS) {
    throw new RangeError(
      'developer annotation bundle exceeds ' + DEVELOPER_ANNOTATION_MAX_ELEMENTS + ' elements',
    );
  }
  const elements = record.elements.map(validateElement).sort((a, b) =>
    compareStrings(a.elementId, b.elementId));
  const elementById = new Map<string, DeveloperAnnotationElementPatch>();
  for (const element of elements) {
    if (elementById.has(element.elementId)) {
      throw new Error('duplicate developer annotation elementId: ' + element.elementId);
    }
    elementById.set(element.elementId, element);
  }
  if (!Array.isArray(record.elementIds)) {
    throw new TypeError('developer annotation bundle.elementIds must be an array');
  }
  const declaredIds = new Set<string>();
  for (const rawId of record.elementIds) {
    const id = nonEmptyText(rawId, 'bundle.elementIds[]', MAX_ELEMENT_ID_CHARS);
    if (declaredIds.has(id)) throw new Error('duplicate developer annotation bundle.elementId: ' + id);
    declaredIds.add(id);
  }
  if (
    declaredIds.size !== elementById.size
    || elements.some((element) => !declaredIds.has(element.elementId))
  ) {
    throw new Error('developer annotation bundle.elementIds must exactly match elements[].elementId');
  }
  const notes = validateNotes(record.notes, elementById);
  return {
    kind: DEVELOPER_ANNOTATION_BUNDLE_KIND,
    protocolVersion: DEVELOPER_ANNOTATION_BUNDLE_PROTOCOL_VERSION,
    elementIds: elements.map((element) => element.elementId),
    elements,
    notes,
  };
}

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJsonValue);
  if (isRecord(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort(compareStrings)) sorted[key] = sortJsonValue(value[key]);
    return sorted;
  }
  return value;
}

/**
 * Deterministic serialization: validates first, sorts object keys and
 * canonical bundle order, then returns compact JSON. Equal builder state always
 * produces byte-identical output independent of property insertion order.
 */
export function serializeDeveloperAnnotationBundle(bundle: DeveloperAnnotationBundlePayload): string {
  return JSON.stringify(sortJsonValue(validateDeveloperAnnotationBundle(bundle)));
}

/** Parses and strictly validates a serialized developer annotation bundle. */
export function parseDeveloperAnnotationBundle(serialized: string): DeveloperAnnotationBundlePayload {
  if (typeof serialized !== 'string') throw new TypeError('developer annotation bundle JSON must be a string');
  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized);
  } catch (error) {
    throw new SyntaxError(
      'invalid developer annotation bundle JSON: ' + (error instanceof Error ? error.message : String(error)),
    );
  }
  return validateDeveloperAnnotationBundle(parsed);
}
