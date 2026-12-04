// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import type { PackageManifestV2 } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import { validatePackageV2 } from './package-protocol-v2';

const PACKAGES_ROOT = resolve(__dirname, '../../../packs/core/packages');

function load(name: string): PackageManifestV2 {
  const text = readFileSync(resolve(PACKAGES_ROOT, name, 'ambrosio-package.yaml'), 'utf8');
  return parse(text) as PackageManifestV2;
}

describe('core packages', () => {
  it('validates the incident triage investigator manifest', () => {
    const manifest = load('incident-triage-investigator');
    const result = validatePackageV2(manifest);
    expect(result).toEqual({ ok: true, value: manifest });
  });

  it('describes the incident triage investigator in one short sentence', () => {
    const { description } = load('incident-triage-investigator');
    expect(description.split(/\s+/).length).toBeLessThanOrEqual(28);
    expect(description.match(/[.!?](\s|$)/g)?.length).toBe(1);
  });
});
