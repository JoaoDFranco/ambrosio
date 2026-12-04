// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { lintPacks } from './lint';
import type { LoadedPack } from './pack';

function corePack(version = '1.0.0'): LoadedPack {
  return {
    manifest: {
      apiVersion: 'ambrosio/v1',
      kind: 'Pack',
      metadata: { id: 'core', version, visibility: 'public' },
      spec: {
        requires: { ambrosio: '>=1.0.0' },
        dependsOn: [],
        layer: 'core',
        locked: ['policies.externalWrites.requireApproval'],
        contents: ['flavours'],
      },
    },
    files: [],
  };
}

function minimalFlavour(key: string, extendsTarget?: string): Record<string, unknown> {
  return {
    apiVersion: 'ambrosio/v1',
    kind: 'TicketFlavour',
    metadata: {
      key,
      version: '1.0.0',
      ...(extendsTarget !== undefined ? { extends: extendsTarget } : {}),
    },
    spec: {
      target: { kind: 'Task' },
      title: { style: 'imperative' },
      sections: [{ key: 'goal', heading: 'Goal', required: true, format: 'paragraph' }],
      rules: ['title-is-imperative'],
      writer: { blueprint: 'ticket-writer' },
      workflow: 'plan',
    },
  };
}

describe('lintPacks', () => {
  it('reports missing-reference when a flavour extends an unknown target', () => {
    const pack: LoadedPack = {
      manifest: {
        apiVersion: 'ambrosio/v1',
        kind: 'Pack',
        metadata: { id: 'org-a', version: '0.1.0', visibility: 'private' },
        spec: {
          requires: { ambrosio: '>=1.0.0' },
          dependsOn: ['core@^1'],
          layer: 'org',
          locked: [],
          contents: ['flavours'],
        },
      },
      files: [
        {
          path: 'flavours/custom.yaml',
          data: minimalFlavour('org/custom', 'missing/base'),
        },
      ],
    };
    const report = lintPacks([corePack(), pack]);
    const issue = report.issues.find((entry) => entry.rule === 'missing-reference');
    expect(issue?.file).toBe('flavours/custom.yaml');
    expect(issue?.path).toBe('metadata/extends');
  });

  it('reports duplicate-key when two packs define the same flavour key and version', () => {
    const left: LoadedPack = {
      ...corePack(),
      files: [{ path: 'flavours/task.yaml', data: minimalFlavour('core/task') }],
    };
    const right: LoadedPack = {
      manifest: {
        ...corePack().manifest,
        metadata: { id: 'org-b', version: '0.1.0', visibility: 'private' },
        spec: { ...corePack().manifest.spec, layer: 'org', dependsOn: ['core@^1'] },
      },
      files: [{ path: 'flavours/task.yaml', data: minimalFlavour('core/task') }],
    };
    const report = lintPacks([left, right]);
    expect(report.issues.some((entry) => entry.rule === 'duplicate-key')).toBe(true);
  });

  it('treats unknown top-level keys as errors in org packs and warnings in personal packs', () => {
    const orgPack: LoadedPack = {
      manifest: {
        apiVersion: 'ambrosio/v1',
        kind: 'Pack',
        metadata: { id: 'org-c', version: '0.1.0', visibility: 'private' },
        spec: {
          requires: { ambrosio: '>=1.0.0' },
          dependsOn: ['core@^1'],
          layer: 'org',
          locked: [],
          contents: ['flavours'],
        },
      },
      files: [
        {
          path: 'flavours/extra.yaml',
          data: { ...minimalFlavour('org/extra'), unexpectedTopLevel: true },
        },
      ],
    };
    const personalPack: LoadedPack = {
      manifest: {
        ...orgPack.manifest,
        metadata: { id: 'me', version: '0.0.1', visibility: 'private' },
        spec: { ...orgPack.manifest.spec, layer: 'personal', dependsOn: [] },
      },
      files: orgPack.files,
    };
    const orgReport = lintPacks([corePack(), orgPack]);
    const personalReport = lintPacks([corePack(), personalPack]);
    const orgIssue = orgReport.issues.find((entry) => entry.rule === 'unknown-key');
    const personalIssue = personalReport.issues.find((entry) => entry.rule === 'unknown-key');
    expect(orgIssue?.severity).toBe('error');
    expect(personalIssue?.severity).toBe('warning');
  });

  it('reports locked-key-violation when a personal manifest declares locked keys', () => {
    const personal: LoadedPack = {
      manifest: {
        apiVersion: 'ambrosio/v1',
        kind: 'Pack',
        metadata: { id: 'me', version: '0.0.1', visibility: 'private' },
        spec: {
          requires: { ambrosio: '>=1.0.0' },
          dependsOn: [],
          layer: 'personal',
          locked: ['policies.externalWrites.requireApproval'],
          contents: ['policies.yaml'],
        },
      },
      files: [],
    };
    const report = lintPacks([corePack(), personal]);
    expect(
      report.issues.some(
        (entry) => entry.rule === 'locked-key-violation' && entry.file === 'pack.yaml',
      ),
    ).toBe(true);
  });

  it('reports locked-key-violation when a personal pack sets a core-locked policy path', () => {
    const personal: LoadedPack = {
      manifest: {
        apiVersion: 'ambrosio/v1',
        kind: 'Pack',
        metadata: { id: 'me', version: '0.0.1', visibility: 'private' },
        spec: {
          requires: { ambrosio: '>=1.0.0' },
          dependsOn: [],
          layer: 'personal',
          locked: [],
          contents: ['policies.yaml'],
        },
      },
      files: [
        {
          path: 'policies.yaml',
          data: {
            policies: {
              externalWrites: {
                requireApproval: false,
              },
            },
          },
        },
      ],
    };
    const report = lintPacks([corePack(), personal]);
    expect(
      report.issues.some(
        (entry) =>
          entry.rule === 'locked-key-violation' &&
          entry.path === 'policies.externalWrites.requireApproval',
      ),
    ).toBe(true);
  });

  it('reports unresolved-dependency when core@^1 is not installed', () => {
    const orgOnly: LoadedPack = {
      manifest: {
        apiVersion: 'ambrosio/v1',
        kind: 'Pack',
        metadata: { id: 'org-d', version: '0.1.0', visibility: 'private' },
        spec: {
          requires: { ambrosio: '>=1.0.0' },
          dependsOn: ['core@^1'],
          layer: 'org',
          locked: [],
          contents: [],
        },
      },
      files: [],
    };
    const report = lintPacks([orgOnly]);
    expect(report.issues.some((entry) => entry.rule === 'unresolved-dependency')).toBe(true);
  });

  it('reports missing-reference for workflow, policy bundle and work-kind workflow', () => {
    const coreWithRefs: LoadedPack = {
      ...corePack(),
      files: [
        {
          path: 'bundles/good-code.yaml',
          data: { key: 'good-code', version: '1.0.0', rules: [] },
        },
        {
          path: 'workflows/plan.yaml',
          data: {
            apiVersion: 'ambrosio/v1',
            kind: 'Workflow',
            metadata: { key: 'plan', version: '1.0.0' },
            spec: { steps: [] },
          },
        },
        {
          path: 'flavours/task.yaml',
          data: minimalFlavour('core/task'),
        },
      ],
    };
    const orgPack: LoadedPack = {
      manifest: {
        apiVersion: 'ambrosio/v1',
        kind: 'Pack',
        metadata: { id: 'org-e', version: '0.1.0', visibility: 'private' },
        spec: {
          requires: { ambrosio: '>=1.0.0' },
          dependsOn: ['core@^1'],
          layer: 'org',
          locked: [],
          contents: ['flavours', 'work-kinds.yaml'],
        },
      },
      files: [
        {
          path: 'flavours/broken.yaml',
          data: {
            ...minimalFlavour('org/broken'),
            spec: {
              ...(minimalFlavour('org/broken').spec as Record<string, unknown>),
              workflow: 'missing-flow',
              policyBundles: ['missing-bundle'],
            },
          },
        },
        {
          path: 'work-kinds.yaml',
          data: {
            workKinds: [{ key: 'bug', workflow: 'missing-flow' }],
          },
        },
      ],
    };
    const report = lintPacks([coreWithRefs, orgPack]);
    const rules = report.issues.filter((entry) => entry.rule === 'missing-reference');
    expect(rules.some((entry) => entry.path === 'spec/workflow')).toBe(true);
    expect(rules.some((entry) => entry.path === 'spec/policyBundles/0')).toBe(true);
    expect(rules.some((entry) => entry.path === 'workKinds/0/workflow')).toBe(true);
  });

  it('accepts core-shaped policy bundle keys referenced from flavours', () => {
    const coreWithBundle: LoadedPack = {
      ...corePack(),
      files: [
        {
          path: 'bundles/good-code.yaml',
          data: { key: 'good-code', version: '1.0.0', rules: [] },
        },
        {
          path: 'workflows/plan.yaml',
          data: {
            apiVersion: 'ambrosio/v1',
            kind: 'Workflow',
            metadata: { key: 'plan', version: '1.0.0' },
            spec: { steps: [] },
          },
        },
        {
          path: 'flavours/task.yaml',
          data: {
            ...minimalFlavour('core/task'),
            spec: {
              ...(minimalFlavour('core/task').spec as Record<string, unknown>),
              policyBundles: ['good-code'],
            },
          },
        },
      ],
    };
    const report = lintPacks([coreWithBundle]);
    expect(report.issues.some((entry) => entry.rule === 'missing-reference')).toBe(false);
  });

  it('reports duplicate-key for work kinds and duplicate list keys', () => {
    const pack: LoadedPack = {
      manifest: {
        apiVersion: 'ambrosio/v1',
        kind: 'Pack',
        metadata: { id: 'org-f', version: '0.1.0', visibility: 'private' },
        spec: {
          requires: { ambrosio: '>=1.0.0' },
          dependsOn: ['core@^1'],
          layer: 'org',
          locked: [],
          contents: [],
        },
      },
      files: [
        {
          path: 'work-kinds.yaml',
          data: {
            workKinds: [
              { key: 'same', workflow: 'plan' },
              { key: 'same', workflow: 'plan' },
            ],
          },
        },
        {
          path: 'lists.yaml',
          data: {
            apiVersion: 'ambrosio/v1',
            kind: 'TicketFlavour',
            metadata: { key: 'x', version: '1.0.0' },
            spec: {
              target: { kind: 'Task' },
              title: { style: 'imperative' },
              sections: [
                { key: 'a', heading: 'A', required: true, format: 'paragraph' },
                { key: 'a', heading: 'A2', required: true, format: 'paragraph' },
              ],
              rules: [],
              writer: { blueprint: 'ticket-writer' },
              workflow: 'plan',
            },
          },
        },
      ],
    };
    const report = lintPacks([corePack(), pack]);
    const dupes = report.issues.filter((entry) => entry.rule === 'duplicate-key');
    expect(dupes.some((entry) => entry.message.includes('Duplicate work kind'))).toBe(true);
    expect(dupes.some((entry) => entry.message.includes('Duplicate list key'))).toBe(true);
  });

  it('checks requires.ambrosio against the supplied core version, not the core pack version', () => {
    const core: LoadedPack = {
      ...corePack('1.0.0'),
      manifest: {
        ...corePack('1.0.0').manifest,
        spec: { ...corePack('1.0.0').manifest.spec, requires: { ambrosio: '>=1.1.0' } },
      },
    };
    const compatible = lintPacks([core], { coreVersion: '1.2.0' });
    const incompatible = lintPacks([core], { coreVersion: '1.0.0' });
    expect(compatible.issues.some((entry) => entry.rule === 'incompatible-core')).toBe(false);
    expect(incompatible.issues.filter((entry) => entry.rule === 'incompatible-core')).toHaveLength(
      1,
    );
  });

  it('reports one explicit error when the core version is not supplied', () => {
    const report = lintPacks([corePack('9.9.9'), corePack('0.0.1')]);
    const coreIssues = report.issues.filter((entry) => entry.rule === 'incompatible-core');
    expect(coreIssues).toHaveLength(1);
    expect(coreIssues[0]?.severity).toBe('error');
    expect(coreIssues[0]?.message).toContain('not supplied');
    expect(report.hasErrors).toBe(true);
  });

  it('still resolves dependencies when the core version is not supplied', () => {
    const org: LoadedPack = {
      manifest: {
        ...corePack().manifest,
        metadata: { id: 'org-g', version: '0.1.0', visibility: 'private' },
        spec: { ...corePack().manifest.spec, layer: 'org', locked: [], dependsOn: ['core@^2'] },
      },
      files: [],
    };
    const report = lintPacks([corePack(), org], { coreVersion: '1.0.0' });
    expect(report.issues.some((entry) => entry.rule === 'unresolved-dependency')).toBe(true);
  });

  it('reports duplicate-key when the same work kind key is defined in two packs', () => {
    const first: LoadedPack = {
      ...corePack(),
      manifest: {
        ...corePack().manifest,
        metadata: { ...corePack().manifest.metadata, id: 'pack-one' },
      },
      files: [
        { path: 'work-kinds.yaml', data: { workKinds: [{ key: 'shared', workflow: 'plan' }] } },
      ],
    };
    const second: LoadedPack = {
      ...corePack(),
      manifest: {
        ...corePack().manifest,
        metadata: { ...corePack().manifest.metadata, id: 'pack-two' },
      },
      files: [
        { path: 'work-kinds.yaml', data: { workKinds: [{ key: 'shared', workflow: 'plan' }] } },
      ],
    };
    const report = lintPacks([first, second], { coreVersion: '1.0.0' });
    expect(
      report.issues.some((entry) => entry.message.includes('Duplicate work kind shared')),
    ).toBe(true);
  });

  it('points duplicate work kind issues at the file and list item', () => {
    const pack: LoadedPack = {
      manifest: {
        ...corePack().manifest,
        metadata: { id: 'org-h', version: '0.1.0', visibility: 'private' },
        spec: { ...corePack().manifest.spec, layer: 'org', locked: [], dependsOn: [] },
      },
      files: [
        { path: 'work-kinds.yaml', data: { workKinds: ['same', 'same'] } },
        {
          path: 'more-kinds.yaml',
          data: { workKinds: [{ key: 'other' }, { key: 'other' }] },
        },
      ],
    };
    const report = lintPacks([pack], { coreVersion: '1.0.0' });
    const dupes = report.issues.filter((entry) => entry.message.startsWith('Duplicate work kind'));
    expect(dupes.map((entry) => `${entry.file}:${entry.path}`)).toEqual([
      'more-kinds.yaml:workKinds/0/key',
      'more-kinds.yaml:workKinds/1/key',
      'work-kinds.yaml:workKinds/0',
      'work-kinds.yaml:workKinds/1',
    ]);
  });

  it('produces an identical issue list regardless of pack input order', () => {
    const make = (id: string): LoadedPack => ({
      manifest: {
        ...corePack().manifest,
        metadata: { id, version: '0.1.0', visibility: 'private' },
        spec: {
          ...corePack().manifest.spec,
          layer: 'org',
          locked: [],
          dependsOn: ['missing@^1', 'absent@^1'],
        },
      },
      files: [
        { path: 'b.yaml', data: { ...minimalFlavour('x/b'), extra: true } },
        { path: 'a.yaml', data: { ...minimalFlavour('x/a'), extra: true } },
      ],
    });
    const packs = [make('ccc'), make('aaa'), make('bbb')];
    const forward = lintPacks(packs, { coreVersion: '1.0.0' });
    const reversed = lintPacks([...packs].reverse(), { coreVersion: '1.0.0' });
    expect(reversed.issues).toEqual(forward.issues);
    expect(forward.issues.length).toBeGreaterThan(0);
  });

  it('sorts issues by pack id, file and path', () => {
    const first: LoadedPack = {
      manifest: {
        apiVersion: 'ambrosio/v1',
        kind: 'Pack',
        metadata: { id: 'aaa', version: '0.1.0', visibility: 'private' },
        spec: {
          requires: { ambrosio: '>=1.0.0' },
          dependsOn: [],
          layer: 'org',
          locked: [],
          contents: [],
        },
      },
      files: [],
    };
    const second: LoadedPack = {
      ...first,
      manifest: {
        ...first.manifest,
        metadata: { ...first.manifest.metadata, id: 'bbb' },
      },
    };
    const report = lintPacks([second, first]);
    const ids = report.issues.map((entry) => entry.packId);
    const sorted = [...ids].sort((left, right) => left.localeCompare(right));
    expect(ids).toEqual(sorted);
  });

  it('reports locked-key-violation when a personal pack replaces a locked ancestor with a scalar', () => {
    const personal: LoadedPack = {
      manifest: {
        apiVersion: 'ambrosio/v1',
        kind: 'Pack',
        metadata: { id: 'me', version: '0.0.1', visibility: 'private' },
        spec: {
          requires: { ambrosio: '>=1.0.0' },
          dependsOn: [],
          layer: 'personal',
          locked: [],
          contents: ['policies.yaml'],
        },
      },
      files: [
        {
          path: 'policies.yaml',
          data: {
            policies: {
              externalWrites: false,
            },
          },
        },
      ],
    };
    const report = lintPacks([corePack(), personal]);
    expect(
      report.issues.some(
        (entry) =>
          entry.rule === 'locked-key-violation' && entry.path === 'policies.externalWrites',
      ),
    ).toBe(true);
  });

  it('reports locked-key-violation when a personal pack sets a locked ancestor to an empty object', () => {
    const personal: LoadedPack = {
      manifest: {
        apiVersion: 'ambrosio/v1',
        kind: 'Pack',
        metadata: { id: 'me', version: '0.0.1', visibility: 'private' },
        spec: {
          requires: { ambrosio: '>=1.0.0' },
          dependsOn: [],
          layer: 'personal',
          locked: [],
          contents: ['policies.yaml'],
        },
      },
      files: [
        {
          path: 'policies.yaml',
          data: {
            policies: {
              externalWrites: {},
            },
          },
        },
      ],
    };
    const report = lintPacks([corePack(), personal]);
    expect(
      report.issues.some(
        (entry) =>
          entry.rule === 'locked-key-violation' && entry.path === 'policies.externalWrites',
      ),
    ).toBe(true);
  });

  it('reports unknown keys in a v2 unit flavour file and accepts a clean one', () => {
    const flavour = {
      key: 'core/concept',
      memoryType: 'semantic',
      schema: { required: ['statement'], properties: { statement: { type: 'string' } } },
      verification: { method: 'owner-doc-or-code' },
      halfLifeDays: 180,
      verificationMode: 'truth',
      ordering: 'none',
      timePrecisionRule: 'default-instant',
      outcomeContractRequired: false,
      dok: [1],
      template: 'book/concept',
      extractors: [],
    };
    const pack: LoadedPack = {
      ...corePack(),
      files: [
        { path: 'unit-flavours/clean.yaml', data: flavour },
        { path: 'unit-flavours/extra.yaml', data: { ...flavour, surprise: true } },
        {
          path: 'unit-flavours/roles.yaml',
          data: {
            key: 'core/org-brain-roles',
            kind: 'org-role-catalogue',
            roles: [{ key: 'gateway', orgRole: 'gateway', description: 'Entry', extra: 1 }],
          },
        },
      ],
    };
    const files = lintPacks([pack])
      .issues.filter((entry) => entry.rule === 'unknown-key')
      .map((entry) => entry.file);
    expect(files).toEqual(['unit-flavours/extra.yaml', 'unit-flavours/roles.yaml']);
  });
});
