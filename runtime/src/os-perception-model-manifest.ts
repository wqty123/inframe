/**
 * Universal OS-layer perception / non-destructive inpainting model manifest
 * contract (#342).
 *
 * This is deliberately NOT a wallpaper-only model description. The same two
 * entries serve arbitrary screen regions, UI snapshots, overlay layers and the
 * Scenario G wallpaper inpainting flow:
 *
 * - MobileSAM (segmentation): masks any normalized screen/image region.
 * - inpainting_lama (inpainting): produces only a non-destructive edited image;
 *   callers never overwrite their source. The model never receives write access.
 *
 * Runtime: pykeio/ort (crate ort 2.0.0-rc.15, currently pinned in this repo's
 * native Layer 1 Cargo manifest) with the DirectML and CPU execution providers.
 * ort is dual-licensed MIT OR Apache-2.0; this contract elects Apache-2.0 for
 * the manifest and all model entries. The loader only accepts the literal
 * Apache-2.0 license identifier.
 */

export const OS_PERCEPTION_MANIFEST_KIND = 'newtype.universal-os-perception-models' as const;
export const OS_PERCEPTION_MANIFEST_SCHEMA_VERSION = 1 as const;
export const OS_PERCEPTION_MODEL_SCOPE = 'os-layer' as const;
export const OS_PERCEPTION_LICENSE = 'Apache-2.0' as const;

export const OS_PERCEPTION_EXECUTION_PROVIDERS = ['directml', 'cpu'] as const;
export type OsPerceptionExecutionProvider = (typeof OS_PERCEPTION_EXECUTION_PROVIDERS)[number];

export const OS_PERCEPTION_MODEL_IDS = ['MobileSAM', 'inpainting_lama'] as const;
export type OsPerceptionModelId = (typeof OS_PERCEPTION_MODEL_IDS)[number];

export const OS_PERCEPTION_MODEL_TASKS = ['segmentation', 'inpainting'] as const;
export type OsPerceptionModelTask = (typeof OS_PERCEPTION_MODEL_TASKS)[number];

export const OS_PERCEPTION_MIN_ARTIFACT_BYTES = 1;
/** Fail-closed upper bound for any single local model artifact (8 GiB). */
export const OS_PERCEPTION_MAX_ARTIFACT_BYTES = 8 * 1024 * 1024 * 1024;

export const OS_PERCEPTION_RUNTIME = {
  name: 'pykeio/ort',
  package: 'ort',
  version: '2.0.0-rc.15',
  repository: 'https://github.com/pykeio/ort',
  license: OS_PERCEPTION_LICENSE,
  features: ['api-24', 'directml', 'load-dynamic', 'std'],
  executionProviders: OS_PERCEPTION_EXECUTION_PROVIDERS,
} as const;

export interface OsPerceptionRuntimeContract {
  readonly name: 'pykeio/ort';
  readonly package: 'ort';
  /** Version of the ort crate pinned by the runtime, e.g. 2.0.0-rc.15. */
  readonly version: string;
  readonly repository: string;
  readonly license: typeof OS_PERCEPTION_LICENSE;
  /** Cargo feature names enabled for the runtime (must include directml). */
  readonly features: readonly string[];
  /** Ordered provider preference: DirectML first, CPU fallback second. */
  readonly executionProviders: readonly OsPerceptionExecutionProvider[];
}

export interface OsPerceptionModelArtifact {
  /** Optional semantic role, e.g. image-encoder, mask-decoder or model. */
  readonly role?: string;
  /** POSIX-style relative path under the model root. No absolute path or '..'. */
  readonly path: string;
  /** Exact expected file size in bytes (within the loader size bounds). */
  readonly bytes: number;
  /** Lower-case or upper-case 64-hex SHA-256 digest of the exact file bytes. */
  readonly sha256: string;
}

export interface OsPerceptionModelEntry {
  readonly id: OsPerceptionModelId;
  readonly task: OsPerceptionModelTask;
  readonly license: typeof OS_PERCEPTION_LICENSE;
  readonly format: 'onnx';
  /** Both entries are read-only sources; inpainting output is a new file. */
  readonly nonDestructive: true;
  readonly upstream: string;
  readonly artifacts: readonly OsPerceptionModelArtifact[];
}

export interface UniversalOsPerceptionManifest {
  readonly kind: typeof OS_PERCEPTION_MANIFEST_KIND;
  readonly schemaVersion: typeof OS_PERCEPTION_MANIFEST_SCHEMA_VERSION;
  readonly scope: typeof OS_PERCEPTION_MODEL_SCOPE;
  readonly license: typeof OS_PERCEPTION_LICENSE;
  readonly description: string;
  readonly runtime: OsPerceptionRuntimeContract;
  readonly models: readonly OsPerceptionModelEntry[];
}

/**
 * Explicit upstream/runtime contract. Artifact paths, byte counts and SHA-256
 * digests are operator-supplied pins (see createUniversalOsPerceptionManifest)
 * because this repository never downloads or bundles model weights.
 */
export const OS_PERCEPTION_MODEL_CONTRACT = {
  kind: OS_PERCEPTION_MANIFEST_KIND,
  schemaVersion: OS_PERCEPTION_MANIFEST_SCHEMA_VERSION,
  scope: OS_PERCEPTION_MODEL_SCOPE,
  license: OS_PERCEPTION_LICENSE,
  runtime: OS_PERCEPTION_RUNTIME,
  requiredModels: [
    {
      id: 'MobileSAM' as const,
      task: 'segmentation' as const,
      license: OS_PERCEPTION_LICENSE,
      format: 'onnx' as const,
      nonDestructive: true as const,
      upstream: 'https://github.com/ChaoningZhang/MobileSAM',
      artifactRoles: ['image-encoder', 'mask-decoder'],
    },
    {
      id: 'inpainting_lama' as const,
      task: 'inpainting' as const,
      license: OS_PERCEPTION_LICENSE,
      format: 'onnx' as const,
      nonDestructive: true as const,
      upstream: 'https://github.com/opencv/opencv_zoo/tree/main/models/inpainting_lama',
      artifactRoles: ['model'],
    },
  ],
} as const;

export interface UniversalOsPerceptionManifestInput {
  /** True-size, true-digest operator pins for both required model entries. */
  readonly artifacts: Readonly<Record<OsPerceptionModelId, readonly OsPerceptionModelArtifact[]>>;
  readonly description?: string;
  readonly runtimeVersion?: string;
}

const DEFAULT_MANIFEST_DESCRIPTION = 'Universal OS-layer ONNX/DirectML segmentation and non-destructive inpainting models';

/** Build the canonical manifest shape from operator-supplied local artifact pins. */
export function createUniversalOsPerceptionManifest(
  input: UniversalOsPerceptionManifestInput,
): UniversalOsPerceptionManifest {
  const description = input.description?.trim().length
    ? input.description
    : DEFAULT_MANIFEST_DESCRIPTION;
  return {
    kind: OS_PERCEPTION_MANIFEST_KIND,
    schemaVersion: OS_PERCEPTION_MANIFEST_SCHEMA_VERSION,
    scope: OS_PERCEPTION_MODEL_SCOPE,
    license: OS_PERCEPTION_LICENSE,
    description,
    runtime: {
      name: OS_PERCEPTION_RUNTIME.name,
      package: OS_PERCEPTION_RUNTIME.package,
      version: input.runtimeVersion ?? OS_PERCEPTION_RUNTIME.version,
      repository: OS_PERCEPTION_RUNTIME.repository,
      license: OS_PERCEPTION_LICENSE,
      features: [...OS_PERCEPTION_RUNTIME.features],
      executionProviders: [...OS_PERCEPTION_RUNTIME.executionProviders],
    },
    models: [
      {
        id: 'MobileSAM',
        task: 'segmentation',
        license: OS_PERCEPTION_LICENSE,
        format: 'onnx',
        nonDestructive: true,
        upstream: 'https://github.com/ChaoningZhang/MobileSAM',
        artifacts: input.artifacts.MobileSAM.map((artifact) => ({ ...artifact })),
      },
      {
        id: 'inpainting_lama',
        task: 'inpainting',
        license: OS_PERCEPTION_LICENSE,
        format: 'onnx',
        nonDestructive: true,
        upstream: 'https://github.com/opencv/opencv_zoo/tree/main/models/inpainting_lama',
        artifacts: input.artifacts.inpainting_lama.map((artifact) => ({ ...artifact })),
      },
    ],
  };
}
