// SPDX-License-Identifier: Apache-2.0
// Frozen, hash-pinned capability manifests; only an offline improver may publish a new version.

import {
  appError,
  canonicalJson,
  err,
  invariant,
  ok,
  sha256Hex,
  type Result,
} from '@ambrosio/kernel';

export interface CapabilityManifest {
  readonly id: string;
  readonly version: string;
  readonly stages: readonly string[];
  readonly primitives: readonly string[];
  readonly promptTemplateSha256: string;
  readonly manifestSha256: string;
}

type ManifestContent = Omit<CapabilityManifest, 'manifestSha256'>;

function hashManifestContent(content: ManifestContent): string {
  return `sha256:${sha256Hex(canonicalJson(content))}`;
}

function templateHash(template: string): string {
  return `sha256:${sha256Hex(template)}`;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function seal(
  id: string,
  version: string,
  stages: readonly string[],
  primitives: readonly string[],
  template: string,
): CapabilityManifest {
  const content: ManifestContent = {
    id,
    version,
    stages: [...stages],
    primitives: [...primitives],
    promptTemplateSha256: templateHash(template),
  };
  return deepFreeze({ ...content, manifestSha256: hashManifestContent(content) });
}

export const FROZEN_CAPABILITY_LIBRARY: readonly CapabilityManifest[] = deepFreeze([
  seal(
    'contradiction-multi-hop',
    '1.0.0',
    ['collect_claims', 'pair_claims', 'judge_pairs', 'report'],
    ['exactLookup', 'setIntersection', 'dedupeBy', 'topologicalSort'],
    'Compare each claim pair and state only whether the cited sources agree.',
  ),
  seal(
    'schema-to-doc-audit',
    '1.0.0',
    ['extract_schema_fields', 'extract_doc_fields', 'diff_fields', 'report'],
    ['exactLookup', 'setIntersection', 'countBy'],
    'List each schema field the documentation does not mention.',
  ),
  seal(
    'project-digest-dag',
    '1.0.0',
    ['plan', 'sub_workers', 'map', 'synthesize'],
    ['dedupeBy', 'countBy', 'sortChronological', 'sumBy'],
    'Summarise only the cited facts for this project scope in under 180 words.',
  ),
  seal(
    'blind-comprehension-check',
    '1.0.0',
    ['paraphrase', 'compare', 'report'],
    ['exactLookup', 'dedupeBy'],
    'Restate the specification in your own words without seeing earlier drafts.',
  ),
]);

function compareVersions(a: string, b: string): number {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let index = 0; index < 3; index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** Looks up a manifest by id; without a version the highest version wins. */
export function getCapability(id: string, version?: string): Result<CapabilityManifest> {
  const matches = FROZEN_CAPABILITY_LIBRARY.filter(
    (manifest) => manifest.id === id && (version === undefined || manifest.version === version),
  ).sort((a, b) => compareVersions(b.version, a.version));
  const found = matches[0];
  if (found === undefined) {
    return err(
      appError(
        'not_found',
        `Capability ${id}${version !== undefined ? `@${version}` : ''} is not in the library.`,
        {
          reason: 'capability_not_found',
        },
      ),
    );
  }
  return ok(found);
}

/** Fails closed when the recorded hash does not match the manifest content. */
export function verifyCapabilityManifest(manifest: CapabilityManifest): Result<void> {
  const { manifestSha256, ...content } = manifest;
  if (hashManifestContent(content) !== manifestSha256) {
    return err(
      appError(
        'invariant_violated',
        `Capability ${manifest.id} does not match its recorded hash.`,
        {
          reason: 'capability_hash_mismatch',
          id: manifest.id,
        },
      ),
    );
  }
  return ok(undefined);
}

invariant(
  FROZEN_CAPABILITY_LIBRARY.every((manifest) => verifyCapabilityManifest(manifest).ok),
  'frozen capability library hashes must verify at load',
);
