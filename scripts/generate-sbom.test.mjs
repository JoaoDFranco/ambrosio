// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_OUT,
  buildSbom,
  hashOf,
  isCopyleftExpression,
  main,
  parseLicenseMap,
  parseLockfile,
  productionReach,
  purlOf,
} from './generate-sbom.mjs';

const INTEGRITY_A = `sha512-${Buffer.from('a'.repeat(64)).toString('base64')}`;
const INTEGRITY_B = `sha512-${Buffer.from('b'.repeat(64)).toString('base64')}`;
const INTEGRITY_C = `sha512-${Buffer.from('c'.repeat(64)).toString('base64')}`;
const INTEGRITY_D = `sha1-${Buffer.from('d'.repeat(20)).toString('base64')}`;

function lockfile({ devLicenseHolder = 'dev-tool' } = {}) {
  return `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true

importers:

  .:
    devDependencies:
      ${devLicenseHolder}:
        specifier: ^1.0.0
        version: 1.0.0

  apps/server:
    dependencies:
      '@scope/runtime':
        specifier: ^2.0.0
        version: 2.0.0(peer-lib@3.0.0)
      workspace-sibling:
        specifier: workspace:*
        version: link:../../packages/sibling

packages:

  '@scope/runtime@2.0.0':
    resolution: {integrity: ${INTEGRITY_A}}

  helper@1.2.3:
    resolution: {integrity: ${INTEGRITY_B}}

  ${devLicenseHolder}@1.0.0:
    resolution: {integrity: ${INTEGRITY_C}}

  legacy@0.1.0:
    resolution: {integrity: ${INTEGRITY_D}}

snapshots:

  '@scope/runtime@2.0.0(peer-lib@3.0.0)':
    dependencies:
      helper: 1.2.3
    optionalDependencies:
      legacy: 0.1.0

  helper@1.2.3: {}

  ${devLicenseHolder}@1.0.0:
    dependencies:
      helper: 1.2.3

  legacy@0.1.0: {}
`;
}

function licenses(overrides = {}) {
  const base = {
    MIT: [
      { name: '@scope/runtime', versions: ['2.0.0'], license: 'MIT' },
      { name: 'helper', versions: ['1.2.3'], license: 'MIT' },
    ],
    ISC: [{ name: 'legacy', versions: ['0.1.0'], license: 'ISC' }],
    'Apache-2.0': [{ name: 'dev-tool', versions: ['1.0.0'], license: 'Apache-2.0' }],
  };
  return JSON.stringify({ ...base, ...overrides });
}

function run(argv, { lock = lockfile(), list = licenses(), env = {}, files = {} } = {}) {
  const written = new Map();
  const stderr = [];
  const stdout = [];
  const code = main(argv, {
    readText: (file) => {
      if (file === 'pnpm-lock.yaml') {
        if (lock === null) throw new Error('ENOENT: no such file');
        return lock;
      }
      if (file in files) return files[file];
      throw new Error(`ENOENT: ${file}`);
    },
    writeText: (file, text) => written.set(file, text),
    list: () => {
      if (list === null) throw new Error('pnpm licenses list failed');
      return list;
    },
    env,
    out: (line) => stdout.push(line),
    error: (line) => stderr.push(line),
  });
  return { code, written, stderr, stdout };
}

describe('generate-sbom lockfile reading', () => {
  it('reads importers, package integrity and snapshot edges', () => {
    const lock = parseLockfile(lockfile());
    expect([...lock.importers.keys()]).toEqual(['.', 'apps/server']);
    expect(lock.importers.get('apps/server').dependencies.get('@scope/runtime')).toBe(
      '2.0.0(peer-lib@3.0.0)',
    );
    expect(lock.packages.get('helper@1.2.3').integrity).toBe(INTEGRITY_B);
    const snapshot = lock.snapshots.get('@scope/runtime@2.0.0(peer-lib@3.0.0)');
    expect(snapshot.dependencies.get('helper')).toBe('1.2.3');
    expect(snapshot.optionalDependencies.get('legacy')).toBe('0.1.0');
  });

  it('marks packages reachable only from development dependencies', () => {
    const reached = productionReach(parseLockfile(lockfile()));
    expect([...reached].sort()).toEqual(['@scope/runtime@2.0.0', 'helper@1.2.3', 'legacy@0.1.0']);
    expect(reached.has('dev-tool@1.0.0')).toBe(false);
  });

  it('flattens the licence listing into one entry per name and version', () => {
    const map = parseLicenseMap(licenses());
    expect(map.get('helper@1.2.3')).toBe('MIT');
    expect(map.get('legacy@0.1.0')).toBe('ISC');
  });
});

describe('generate-sbom components', () => {
  it('writes a CycloneDX 1.5 document with purl, hash, licence and scope per component', () => {
    const { code, written } = run([]);
    expect(code).toBe(0);
    const document = JSON.parse(written.get(DEFAULT_OUT));
    expect(document.bomFormat).toBe('CycloneDX');
    expect(document.specVersion).toBe('1.5');
    expect(document.serialNumber).toMatch(
      /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    const byName = new Map(document.components.map((component) => [component.name, component]));
    expect(byName.get('@scope/runtime')).toMatchObject({
      purl: 'pkg:npm/%40scope/runtime@2.0.0',
      scope: 'required',
      licenses: [{ expression: 'MIT' }],
      hashes: [{ alg: 'SHA-512', content: Buffer.from('a'.repeat(64)).toString('hex') }],
    });
    expect(byName.get('legacy').hashes[0].alg).toBe('SHA-1');
    expect(byName.get('dev-tool').scope).toBe('excluded');
    const edge = document.dependencies.find(
      (entry) => entry.ref === 'pkg:npm/%40scope/runtime@2.0.0',
    );
    expect(edge.dependsOn).toEqual(['pkg:npm/helper@1.2.3', 'pkg:npm/legacy@0.1.0']);
  });

  it('builds package URLs and hashes from lockfile text', () => {
    expect(purlOf('left-pad', '1.3.0')).toBe('pkg:npm/left-pad@1.3.0');
    expect(purlOf('@a/b', '1.0.0-beta.1')).toBe('pkg:npm/%40a/b@1.0.0-beta.1');
    expect(hashOf(null)).toBeNull();
    expect(hashOf('md5-abc')).toBeNull();
    expect(hashOf(INTEGRITY_B)).toEqual({
      alg: 'SHA-512',
      content: Buffer.from('b'.repeat(64)).toString('hex'),
    });
  });
});

describe('generate-sbom determinism', () => {
  it('writes byte-identical output for an unchanged lockfile and licence set', () => {
    const first = run([]).written.get(DEFAULT_OUT);
    const second = run([]).written.get(DEFAULT_OUT);
    expect(first).toBe(second);
    expect(first).not.toContain('"timestamp"');
  });

  it('does not depend on the order of the lockfile entries', () => {
    const reordered = lockfile()
      .replace('  helper@1.2.3:\n    resolution: {integrity: ' + INTEGRITY_B + '}\n\n', '')
      .replace(
        '  legacy@0.1.0:\n    resolution',
        `  helper@1.2.3:\n    resolution: {integrity: ${INTEGRITY_B}}\n\n  legacy@0.1.0:\n    resolution`,
      );
    const baseline = JSON.parse(run([]).written.get(DEFAULT_OUT));
    const shuffled = JSON.parse(run([], { lock: reordered }).written.get(DEFAULT_OUT));
    expect(shuffled.serialNumber).toBe(baseline.serialNumber);
    expect(shuffled.components).toEqual(baseline.components);
  });

  it('changes the serial number when a component changes', () => {
    const baseline = JSON.parse(run([]).written.get(DEFAULT_OUT));
    const changed = JSON.parse(
      run([], {
        list: licenses({
          MIT: [
            { name: '@scope/runtime', versions: ['2.0.0'], license: 'Apache-2.0' },
            { name: 'helper', versions: ['1.2.3'], license: 'MIT' },
          ],
        }),
      }).written.get(DEFAULT_OUT),
    );
    expect(changed.serialNumber).not.toBe(baseline.serialNumber);
  });

  it('writes a timestamp only when SOURCE_DATE_EPOCH is set', () => {
    const document = JSON.parse(
      run([], { env: { SOURCE_DATE_EPOCH: '1767225600' } }).written.get(DEFAULT_OUT),
    );
    expect(document.metadata.timestamp).toBe('2026-01-01T00:00:00.000Z');
  });

  it('writes to the path given by --out', () => {
    const { written } = run(['--out', '/tmp/custom.cdx.json']);
    expect([...written.keys()]).toEqual(['/tmp/custom.cdx.json']);
  });

  it('names the root component from the manifest when it can be read', () => {
    const { written } = run([], {
      files: { 'package.json': JSON.stringify({ name: 'example', version: '3.1.4' }) },
    });
    const document = JSON.parse(written.get(DEFAULT_OUT));
    expect(document.metadata.component).toMatchObject({ name: 'example', version: '3.1.4' });
  });
});

describe('generate-sbom licence policy', () => {
  it('fails with exit 1 and writes nothing when a production licence is unknown', () => {
    const result = run([], {
      list: licenses({ MIT: [{ name: '@scope/runtime', versions: ['2.0.0'], license: 'MIT' }] }),
    });
    expect(result.code).toBe(1);
    expect(result.written.size).toBe(0);
    expect(result.stderr.join('\n')).toContain('helper@1.2.3: unknown licence');
  });

  it('fails with exit 1 when a production component carries a copyleft licence', () => {
    const result = run([], {
      list: licenses({
        MIT: [
          { name: '@scope/runtime', versions: ['2.0.0'], license: 'AGPL-3.0-only' },
          { name: 'helper', versions: ['1.2.3'], license: 'MIT' },
        ],
      }),
    });
    expect(result.code).toBe(1);
    expect(result.written.size).toBe(0);
    expect(result.stderr.join('\n')).toContain('copyleft licence in a production component');
  });

  it('allows a copyleft licence on a development-only component and marks it excluded', () => {
    const result = run([], {
      list: licenses({
        'Apache-2.0': [{ name: 'dev-tool', versions: ['1.0.0'], license: 'GPL-3.0-only' }],
      }),
    });
    expect(result.code).toBe(0);
    const document = JSON.parse(result.written.get(DEFAULT_OUT));
    const dev = document.components.find((component) => component.name === 'dev-tool');
    expect(dev.scope).toBe('excluded');
    expect(dev.licenses).toEqual([{ expression: 'GPL-3.0-only' }]);
  });

  it('allows an unknown licence on a development-only component', () => {
    const result = run([], { list: licenses({ 'Apache-2.0': [] }) });
    expect(result.code).toBe(0);
    const document = JSON.parse(result.written.get(DEFAULT_OUT));
    expect(
      document.components.find((component) => component.name === 'dev-tool').licenses,
    ).toBeUndefined();
  });

  it('accepts a dual licence when one alternative is permissive', () => {
    expect(isCopyleftExpression('GPL-3.0-only OR MIT')).toBe(false);
    expect(isCopyleftExpression('MIT AND GPL-2.0-only')).toBe(true);
    expect(isCopyleftExpression('(LGPL-2.1-or-later)')).toBe(true);
    expect(isCopyleftExpression('Apache-2.0')).toBe(false);
    expect(isCopyleftExpression('GPL-3.0+')).toBe(true);
  });

  it('treats a bill with a violation as no bill at all', () => {
    const lock = parseLockfile(lockfile());
    const built = buildSbom({
      lock,
      licenses: new Map([['helper@1.2.3', 'SSPL-1.0']]),
    });
    expect(built.document).toBeNull();
    expect(built.violations.map((violation) => violation.id)).toEqual([
      '@scope/runtime@2.0.0',
      'helper@1.2.3',
      'legacy@0.1.0',
    ]);
  });
});

describe('generate-sbom input failures', () => {
  it('exits 2 when the lockfile cannot be read', () => {
    const result = run([], { lock: null });
    expect(result.code).toBe(2);
    expect(result.written.size).toBe(0);
  });

  it('exits 2 when the lockfile lists no packages', () => {
    expect(run([], { lock: "lockfileVersion: '9.0'\n" }).code).toBe(2);
  });

  it('exits 2 when the licence listing cannot be produced', () => {
    expect(run([], { list: null }).code).toBe(2);
  });

  it('exits 2 when the licence listing is not JSON', () => {
    expect(run([], { list: 'not json' }).code).toBe(2);
  });

  it('exits 2 on an unknown option or a missing option value', () => {
    expect(run(['--nope']).code).toBe(2);
    expect(run(['--out']).code).toBe(2);
  });
});
