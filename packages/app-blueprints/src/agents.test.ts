// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import { appError } from '@ambrosio/kernel';
import type {
  AgentPackageManifest,
  BlueprintManifest,
  KnowledgeReference,
} from '@ambrosio/schemas';
import type { ApprovalConsumeRequest } from '@ambrosio/app-kit';
import { hashPayload } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import { computeAgentPackageContentHash } from '@ambrosio/domain-blueprints';
import type { ImportedTree } from '@ambrosio/domain-blueprints';
import { AgentPackageService } from './agents.js';
import type { AgentPorts } from './ports/agents.js';
import {
  DenySecretsRedactionGate,
  InMemoryAgentInstallRepository,
  InMemoryAgentPackageStore,
  InMemoryCatalogueRepository,
  PermissiveArchiveSignatureVerifier,
  PermissiveRedactionGate,
  RecordingBagImportSink,
  RecordingCataloguePublisher,
  RestrictiveExportRedactionGate,
  ScriptedCatalogueReader,
  StaticPermissionPolicySource,
  StrictArchiveSignatureVerifier,
  baseCase,
  failingRun,
  passingRun,
  restrictivePermissionPolicy,
} from './testing/agents-fakes.js';

const gitSha = 'b'.repeat(40);

const ctx: UseCaseContext = {
  actor: 'human:test.user',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

const blueprintManifest = {
  apiVersion: 'ambrosio/v1',
  kind: 'Blueprint',
  metadata: {
    key: 'importable-reviewer',
    version: '1.0.0',
    role: 'reviewer',
    description: 'Reviews imported changes.',
  },
  spec: {
    lane: 'interactive',
    modelClass: 'reviewer',
    thinking: 'medium',
    runtime: ['cursor-sdk-local'],
    instructions: 'instructions.md',
    skills: [],
    rubrics: [],
    context: { knowledgeFlavours: [], scope: 'from-diff', maxTokens: 8000 },
    tools: { shell: { allow: ['rg'], deny: [] }, mcp: [], network: false },
    inputs: { schema: 'schemas/review-bundle.json' },
    outputs: [{ path: 'findings.json', schema: 'schemas/findings.json' }],
    budgets: { maxTurns: 10, timeoutSec: 300 },
    evals: 'evals/',
  },
} satisfies BlueprintManifest;

function buildManifest(
  version: string,
  permissions: AgentPackageManifest['spec']['permissions'],
  contentHash: string,
): AgentPackageManifest {
  return {
    apiVersion: 'ambrosio/v1',
    kind: 'AgentPackage',
    metadata: {
      key: 'importable-reviewer',
      version,
      description: 'Reviews imported changes.',
      license: 'Apache-2.0',
      source: { kind: 'git', url: 'https://example.com/agents.git', commit: gitSha },
      contentHash,
    },
    spec: {
      blueprint: 'blueprint.yaml',
      card: {
        whenToUse: ['reviews'],
        notFor: ['docs'],
        inputs: ['review-bundle'],
        outputs: ['findings.json'],
        typicalCost: { minutes: 3, cursorUsage: 'low' },
      },
      permissions,
      knowledgeBag: { required: false, layers: ['public'], tokenBudget: 1500 },
      compat: { ambrosio: '>=1.1.0' },
    },
  };
}

function treeForManifest(manifest: AgentPackageManifest) {
  const blueprint = {
    ...blueprintManifest,
    metadata: {
      ...blueprintManifest.metadata,
      version: manifest.metadata.version,
    },
  };
  return {
    'agent.yaml': { content: JSON.stringify(manifest) },
    'blueprint.yaml': { content: JSON.stringify(blueprint) },
    'instructions.md': { content: 'Review the change.\n' },
  };
}

function filesFromTree(tree: ReturnType<typeof treeForManifest>) {
  return Object.entries(tree).map(([path, file]) => ({ path, content: file.content }));
}

function hashManifest(manifest: AgentPackageManifest): string {
  const tree = treeForManifest(manifest);
  const files = filesFromTree(tree);
  const hashed = computeAgentPackageContentHash(manifest, files);
  if (!hashed.ok) {
    throw new Error('fixture hash failed');
  }
  return hashed.value;
}

function manifestWithHash(
  version: string,
  permissions: AgentPackageManifest['spec']['permissions'],
): AgentPackageManifest {
  const provisional = buildManifest(version, permissions, `sha256:${'0'.repeat(64)}`);
  const hash = hashManifest(provisional);
  return buildManifest(version, permissions, hash);
}

function buildDeps(toggles: Partial<Record<string, string>> = {}): AppDeps {
  let counter = 0;
  return {
    clock: { now: () => new Date('2026-01-01T12:00:00.000Z') },
    ids: {
      next: () => {
        counter += 1;
        return `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`;
      },
    },
    uow: new InMemoryUnitOfWork(),
    events: new RecordingEventSink(),
    toggles: new StaticToggles(toggles),
    settings: new StaticSettings(),
    logger: newRecordingLogger(),
  };
}

function buildPorts(overrides: Partial<AgentPorts> = {}): AgentPorts {
  const packages = new InMemoryAgentPackageStore();
  const packageAccess: AgentPorts['packages'] = packages;
  const writerAccess: AgentPorts['writer'] = packages;
  return {
    installs: new InMemoryAgentInstallRepository(),
    catalogues: new InMemoryCatalogueRepository(),
    packages: packageAccess,
    writer: writerAccess,
    redaction: new PermissiveRedactionGate(),
    publisher: new RecordingCataloguePublisher(),
    catalogueReader: new ScriptedCatalogueReader(),
    bagImport: new RecordingBagImportSink(),
    approvals: {
      consume: async () =>
        await Promise.resolve({
          ok: true,
          value: {
            approvalId: 'approval-1',
            payloadHash: 'hash',
            consumedAt: '2026-01-01T00:00:00.000Z',
          },
        } as const),
    },
    policy: new StaticPermissionPolicySource(
      restrictivePermissionPolicy(),
      restrictivePermissionPolicy(),
    ),
    archiveVerifier: new PermissiveArchiveSignatureVerifier(),
    ...overrides,
  };
}

function teamReference(overrides: Partial<KnowledgeReference> = {}): KnowledgeReference {
  return {
    key: 'importable-reviewer/ref/check@r1',
    agents: ['importable-reviewer'],
    layer: 'team',
    kind: 'check',
    body: 'Team guidance for reviewers.',
    pointers: [],
    appliesWhen: {},
    origin: 'human',
    source: { kind: 'manual' },
    status: 'active',
    weight: 0.6,
    usage: { injected: 0, cited: 0 },
    ...overrides,
  };
}

describe('AgentPackageService import', () => {
  it('imports always start as trial and agents.import off returns toggle_off', async () => {
    const ports = buildPorts();
    const offDeps = buildDeps({ 'agents.import': 'off' });
    const blocked = await new AgentPackageService(offDeps, ports).importAgent(ctx, {
      kind: 'git',
      url: 'https://example.com/agents.git',
      commit: gitSha,
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.error.code).toBe('toggle_off');
    }

    const manifest = manifestWithHash('1.0.0', {
      shell: ['rg'],
      mcp: [],
      network: false,
      scripts: [],
    });
    const tree = treeForManifest(manifest);
    const store = ports.packages as InMemoryAgentPackageStore;
    store.registerImport('https://example.com/agents.git', tree);
    const trialDeps = buildDeps({ 'agents.import': 'trial' });
    const imported = await new AgentPackageService(trialDeps, ports).importAgent(ctx, {
      kind: 'git',
      url: 'https://example.com/agents.git',
      commit: gitSha,
    });
    expect(imported.ok).toBe(true);
    if (imported.ok) {
      expect(imported.value.status).toBe('trial');
    }
  });

  it('rejects unpinned git sources and tampered archives without installing', async () => {
    const ports = buildPorts();
    const service = new AgentPackageService(buildDeps({ 'agents.import': 'trial' }), ports);

    const unpinned = await service.importAgent(ctx, {
      kind: 'git',
      url: 'https://example.com/agents.git',
      commit: 'short',
    });
    expect(unpinned.ok).toBe(false);

    const manifest = manifestWithHash('1.0.0', {
      shell: ['rg'],
      mcp: [],
      network: false,
      scripts: [],
    });
    const store = ports.packages as InMemoryAgentPackageStore;
    store.registerImport('tampered.archive', treeForManifest(manifest));
    const tampered = await service.importAgent(ctx, {
      kind: 'archive',
      path: 'tampered.archive',
      sha256: `sha256:${'f'.repeat(64)}`,
    });
    expect(tampered.ok).toBe(false);
    expect((ports.installs as InMemoryAgentInstallRepository).all()).toHaveLength(0);
  });

  it('denies permission requests beyond policy and keeps scripts off after an update', async () => {
    const ports = buildPorts();
    const store = ports.packages as InMemoryAgentPackageStore;
    const v1 = manifestWithHash('1.0.0', {
      shell: ['rg', 'curl'],
      mcp: ['write-server'],
      network: true,
      scripts: [],
    });
    const v1Tree = treeForManifest(v1);
    store.registerImport('folder/v1', v1Tree);
    const service = new AgentPackageService(buildDeps({ 'agents.import': 'trial' }), ports);
    await service.importAgent(ctx, { kind: 'folder', path: 'folder/v1' });

    const v2 = manifestWithHash('1.1.0', {
      shell: ['rg', 'curl'],
      mcp: ['write-server'],
      network: true,
      scripts: ['scripts/run.sh'],
    });
    const v2Tree = treeForManifest(v2);
    store.registerImport('folder/v2', v2Tree);
    store.registerInstalled('importable-reviewer', filesFromTree(v1Tree), {
      promotion: { emptyBagRun: passingRun(), starterBagRun: passingRun(), cases: [baseCase()] },
    });
    const imported = await service.importAgent(ctx, { kind: 'folder', path: 'folder/v2' });
    expect(imported.ok).toBe(true);
    if (!imported.ok) {
      return;
    }
    expect(imported.value.permissionDiff.denied).toContain('mcp:write-server');
    expect(imported.value.permissionDiff.denied.length).toBeGreaterThan(1);
    expect(imported.value.scriptsTrusted).toBe(false);
    expect(imported.value.updateDiff).toBeDefined();
    const stored = (ports.installs as InMemoryAgentInstallRepository)
      .all()
      .find((row) => row.version === '1.1.0');
    expect(stored?.scriptsTrusted).toBe(false);
    expect(stored?.permissionsGranted.mcp).not.toContain('write-server');
    expect(stored?.permissionsGranted.scripts).toEqual([]);
  });

  it('creates a new version row without rewriting the prior content hash', async () => {
    const ports = buildPorts();
    const store = ports.packages as InMemoryAgentPackageStore;
    const v1 = manifestWithHash('1.0.0', { shell: ['rg'], mcp: [], network: false, scripts: [] });
    const v1Tree = treeForManifest(v1);
    store.registerImport('folder/v1', v1Tree);
    store.registerInstalled('importable-reviewer', filesFromTree(v1Tree));
    const service = new AgentPackageService(buildDeps({ 'agents.import': 'trial' }), ports);
    await service.importAgent(ctx, { kind: 'folder', path: 'folder/v1' });
    const v1Hash = (ports.installs as InMemoryAgentInstallRepository).all()[0]?.contentHash;

    const v2 = manifestWithHash('1.1.0', { shell: ['rg'], mcp: [], network: false, scripts: [] });
    store.registerImport('folder/v2', treeForManifest(v2));
    await service.importAgent(ctx, { kind: 'folder', path: 'folder/v2' });

    const rows = (ports.installs as InMemoryAgentInstallRepository).all();
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.version === '1.0.0')?.contentHash).toBe(v1Hash);
  });

  it('skill-only export has no bag references and export-then-import gives the same content hash', async () => {
    const ports = buildPorts();
    const manifest = manifestWithHash('1.0.0', {
      shell: ['rg'],
      mcp: [],
      network: false,
      scripts: [],
    });
    const files = filesFromTree(treeForManifest(manifest));
    (ports.packages as InMemoryAgentPackageStore).registerInstalled('importable-reviewer', files, {
      refs: [],
    });
    (ports.installs as InMemoryAgentInstallRepository).seed({
      id: 'install-1',
      agentKey: 'importable-reviewer',
      version: '1.0.0',
      source: 'local',
      sourceRef: manifest.metadata.contentHash,
      contentHash: manifest.metadata.contentHash,
      status: 'trial',
      scriptsTrusted: false,
      permissionsGranted: { shell: ['rg'], mcp: [], network: false, scripts: [] },
      pinned: false,
      installedAt: '2026-01-01T00:00:00.000Z',
    });

    const service = new AgentPackageService(buildDeps({ 'agents.import': 'trial' }), ports);
    const exported = await service.exportAgent(ctx, 'importable-reviewer', 'skill');
    expect(exported.ok).toBe(true);
    if (!exported.ok) {
      return;
    }

    const reimportPorts = buildPorts();
    (reimportPorts.packages as InMemoryAgentPackageStore).registerImport(
      'reimport',
      treeForManifest(manifest),
    );
    const reimported = await new AgentPackageService(
      buildDeps({ 'agents.import': 'trial' }),
      reimportPorts,
    ).importAgent(ctx, {
      kind: 'archive',
      path: 'reimport',
      sha256: exported.value.contentHash,
    });
    expect(reimported.ok).toBe(true);
    if (reimported.ok) {
      expect(reimported.value.manifest.metadata.contentHash).toBe(exported.value.contentHash);
    }
  });

  it('propose without a catalogue approval drafts no pull request', async () => {
    const publisher = new RecordingCataloguePublisher();
    const ports = buildPorts({
      publisher,
      approvals: {
        consume: async () =>
          await Promise.resolve({
            ok: false,
            error: appError('approval_required', 'missing approval'),
          }),
      },
    });
    const manifest = manifestWithHash('1.0.0', {
      shell: ['rg'],
      mcp: [],
      network: false,
      scripts: [],
    });
    const files = filesFromTree(treeForManifest(manifest));
    (ports.packages as InMemoryAgentPackageStore).registerInstalled('importable-reviewer', files, {
      promotion: { emptyBagRun: passingRun(), starterBagRun: passingRun(), cases: [baseCase()] },
    });
    (ports.installs as InMemoryAgentInstallRepository).seed({
      id: 'install-2',
      agentKey: 'importable-reviewer',
      version: '1.0.0',
      source: 'local',
      sourceRef: manifest.metadata.contentHash,
      contentHash: manifest.metadata.contentHash,
      status: 'trial',
      scriptsTrusted: false,
      permissionsGranted: { shell: ['rg'], mcp: [], network: false, scripts: [] },
      pinned: false,
      installedAt: '2026-01-01T00:00:00.000Z',
    });

    const proposed = await new AgentPackageService(
      buildDeps({ 'agents.catalogue.team': 'on' }),
      ports,
    ).propose(ctx, 'importable-reviewer', undefined);
    expect(proposed.ok).toBe(false);
    expect(publisher.drafted).toBe(false);
  });

  it('rejects archives with invalid signatures and accepts valid ones', async () => {
    const manifest = manifestWithHash('1.0.0', {
      shell: ['rg'],
      mcp: [],
      network: false,
      scripts: [],
    });
    const store = new InMemoryAgentPackageStore();
    store.registerImport('signed.archive', treeForManifest(manifest));
    const invalidPorts = buildPorts({
      packages: store,
      writer: store,
      archiveVerifier: new StrictArchiveSignatureVerifier(new Set(['good-signature'])),
    });
    const service = new AgentPackageService(buildDeps({ 'agents.import': 'trial' }), invalidPorts);
    const bad = await service.importAgent(ctx, {
      kind: 'archive',
      path: 'signed.archive',
      sha256: manifest.metadata.contentHash,
      signature: 'bad-signature',
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.error.code).toBe('validation_failed');
    }
    const good = await service.importAgent(ctx, {
      kind: 'archive',
      path: 'signed.archive',
      sha256: manifest.metadata.contentHash,
      signature: 'good-signature',
    });
    expect(good.ok).toBe(true);
  });

  it('rejects imports when secret scan finds forbidden content', async () => {
    const ports = buildPorts({ redaction: new DenySecretsRedactionGate() });
    const permissions = {
      shell: ['rg'],
      mcp: [],
      network: false,
      scripts: [],
    } satisfies AgentPackageManifest['spec']['permissions'];
    const provisional = buildManifest('1.0.0', permissions, `sha256:${'0'.repeat(64)}`);
    const tree = treeForManifest(provisional);
    tree['instructions.md'] = { content: 'Leaked SUPER_SECRET token\n' };
    const files = filesFromTree(tree);
    const hashed = computeAgentPackageContentHash(provisional, files);
    if (!hashed.ok) {
      throw new Error('fixture hash failed');
    }
    const manifest = buildManifest('1.0.0', permissions, hashed.value);
    const treeWithHash = {
      'agent.yaml': { content: JSON.stringify(manifest) },
      'blueprint.yaml': tree['blueprint.yaml'],
      'instructions.md': tree['instructions.md'],
    };
    (ports.packages as InMemoryAgentPackageStore).registerImport('secret-folder', treeWithHash);
    const blocked = await new AgentPackageService(
      buildDeps({ 'agents.import': 'trial' }),
      ports,
    ).importAgent(ctx, { kind: 'folder', path: 'secret-folder' });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.error.code).toBe('forbidden');
    }
    expect((ports.installs as InMemoryAgentInstallRepository).all()).toHaveLength(0);
  });

  it('pins stay on the prior version when a newer version is imported', async () => {
    const ports = buildPorts();
    const store = ports.packages as InMemoryAgentPackageStore;
    const v1 = manifestWithHash('1.0.0', { shell: ['rg'], mcp: [], network: false, scripts: [] });
    const v1Tree = treeForManifest(v1);
    store.registerImport('pin/v1', v1Tree);
    const service = new AgentPackageService(buildDeps({ 'agents.import': 'trial' }), ports);
    await service.importAgent(ctx, { kind: 'folder', path: 'pin/v1' });
    store.registerInstalled('importable-reviewer', filesFromTree(v1Tree));
    await service.pin(ctx, 'importable-reviewer', '1.0.0');

    const v2 = manifestWithHash('1.1.0', { shell: ['rg'], mcp: [], network: false, scripts: [] });
    const v2Tree = treeForManifest(v2);
    store.registerImport('pin/v2', v2Tree);
    await service.importAgent(ctx, { kind: 'folder', path: 'pin/v2' });

    const rows = (ports.installs as InMemoryAgentInstallRepository).all();
    expect(rows.find((row) => row.version === '1.0.0')?.pinned).toBe(true);
    expect(rows.find((row) => row.version === '1.1.0')?.pinned).toBe(false);
  });

  const bagRefs = [
    teamReference({ status: 'active' }),
    teamReference({
      key: 'importable-reviewer/ref/note@r1',
      status: 'candidate',
      layer: 'public',
      body: 'Public note.',
    }),
  ];

  function importWithBag(
    ports: AgentPorts,
    registerKey: string,
    source: Parameters<AgentPackageService['importAgent']>[1],
  ) {
    const manifest = manifestWithHash('1.0.0', {
      shell: ['rg'],
      mcp: [],
      network: false,
      scripts: [],
    });
    const importTree = treeForManifest(manifest);
    const store = ports.packages as InMemoryAgentPackageStore;
    store.registerImport(registerKey, importTree);
    store.registerInstalled('importable-reviewer', filesFromTree(importTree), { refs: bagRefs });
    return {
      manifest,
      result: new AgentPackageService(buildDeps({ 'agents.import': 'trial' }), ports).importAgent(
        ctx,
        source,
      ),
    };
  }

  it('queues every bag reference as candidate for folder, archive and git imports', async () => {
    const manifest = manifestWithHash('1.0.0', {
      shell: ['rg'],
      mcp: [],
      network: false,
      scripts: [],
    });
    const sources = [
      ['bag-folder', { kind: 'folder', path: 'bag-folder' }],
      [
        'bag-archive',
        { kind: 'archive', path: 'bag-archive', sha256: manifest.metadata.contentHash },
      ],
      [
        'https://example.com/agents.git',
        { kind: 'git', url: 'https://example.com/agents.git', commit: gitSha },
      ],
    ] as const;
    for (const [registerKey, source] of sources) {
      const ports = buildPorts();
      const imported = await importWithBag(ports, registerKey, source).result;
      expect(imported.ok).toBe(true);
      const queued = (ports.bagImport as RecordingBagImportSink).queued;
      expect(queued).toHaveLength(2);
      expect(queued.map((entry) => entry.initialStatus)).toEqual(['candidate', 'candidate']);
    }
  });

  it('queues reviewed team references as active only from a registered team catalogue', async () => {
    const catalogueSource = {
      kind: 'catalogue',
      catalogueId: 'cat-team',
      key: 'importable-reviewer',
      version: 'cafe',
    } as const;
    const registerKey = 'cat-team:importable-reviewer';
    const row = {
      id: 'cat-team',
      name: 'team',
      url: 'https://example.com/catalogue.git',
      pinnedRef: gitSha,
      lastSyncedAt: null,
      updatedAt: '2026-01-01T00:00:00.000Z',
    } as const;

    const teamPorts = buildPorts();
    (teamPorts.catalogues as InMemoryCatalogueRepository).seed({ ...row, kind: 'team' });
    expect((await importWithBag(teamPorts, registerKey, catalogueSource).result).ok).toBe(true);
    expect(
      (teamPorts.bagImport as RecordingBagImportSink).queued.map((entry) => entry.initialStatus),
    ).toEqual(['active', 'candidate']);

    const otherPorts = buildPorts();
    (otherPorts.catalogues as InMemoryCatalogueRepository).seed({ ...row, kind: 'public' });
    expect((await importWithBag(otherPorts, registerKey, catalogueSource).result).ok).toBe(true);
    expect(
      (otherPorts.bagImport as RecordingBagImportSink).queued.map((entry) => entry.initialStatus),
    ).toEqual(['candidate', 'candidate']);
  });

  it('stores the commit or content hash as the source reference for each source kind', async () => {
    const manifest = manifestWithHash('1.0.0', {
      shell: ['rg'],
      mcp: [],
      network: false,
      scripts: [],
    });
    const cases = [
      [
        'https://example.com/agents.git',
        { kind: 'git', url: 'https://example.com/agents.git', commit: gitSha },
        gitSha,
      ],
      [
        'bag-archive',
        { kind: 'archive', path: 'bag-archive', sha256: manifest.metadata.contentHash },
        manifest.metadata.contentHash,
      ],
      [
        'cat-1:importable-reviewer',
        { kind: 'catalogue', catalogueId: 'cat-1', key: 'importable-reviewer', version: 'cafe' },
        'cafe'.padEnd(40, 'a'),
      ],
      ['bag-folder', { kind: 'folder', path: 'bag-folder' }, manifest.metadata.contentHash],
    ] as const;
    for (const [registerKey, source, expected] of cases) {
      const ports = buildPorts();
      const imported = await importWithBag(ports, registerKey, source).result;
      expect(imported.ok).toBe(true);
      const rows = (ports.installs as InMemoryAgentInstallRepository).all();
      expect(rows).toHaveLength(1);
      expect(rows[0]?.sourceRef).toBe(expected);
    }
  });

  it('returns static scan findings with the trial import', async () => {
    const ports = buildPorts();
    const store = ports.packages as InMemoryAgentPackageStore;
    const finding = { kind: 'remote_fetch', detail: 'SKILL.md fetches a remote URL' } as const;
    store.scanPackage = async () => await Promise.resolve({ ok: true, value: [finding] } as const);
    const manifest = manifestWithHash('1.0.0', {
      shell: ['rg'],
      mcp: [],
      network: false,
      scripts: [],
    });
    store.registerImport('scan-folder', treeForManifest(manifest));
    const imported = await new AgentPackageService(
      buildDeps({ 'agents.import': 'trial' }),
      ports,
    ).importAgent(ctx, { kind: 'folder', path: 'scan-folder' });
    expect(imported.ok).toBe(true);
    if (imported.ok) {
      expect(imported.value.findings).toEqual([finding]);
      expect(imported.value.status).toBe('trial');
    }
  });

  it('lists the scripts a package requests even when policy grants none', async () => {
    const ports = buildPorts();
    const manifest = manifestWithHash('1.0.0', {
      shell: ['rg'],
      mcp: [],
      network: false,
      scripts: ['scripts/run.sh'],
    });
    const tree = treeForManifest(manifest);
    (ports.packages as InMemoryAgentPackageStore).registerImport('script-folder', tree);
    const imported = await new AgentPackageService(
      buildDeps({ 'agents.import': 'trial' }),
      ports,
    ).importAgent(ctx, { kind: 'folder', path: 'script-folder' });
    expect(imported.ok).toBe(true);
    if (!imported.ok) {
      return;
    }
    expect(imported.value.scripts).toEqual(['scripts/run.sh']);
    expect(imported.value.permissionDiff.granted).not.toContain('script:scripts/run.sh');
    expect(imported.value.permissionDiff.denied).toContain('scripts:scripts/run.sh');
  });
});

describe('AgentPackageService export', () => {
  it('includes team bag references and skips personal and restricted entries', async () => {
    const ports = buildPorts({ redaction: new RestrictiveExportRedactionGate() });
    const manifest = manifestWithHash('1.0.0', {
      shell: ['rg'],
      mcp: [],
      network: false,
      scripts: [],
    });
    const refs = [
      teamReference(),
      teamReference({
        key: 'importable-reviewer/ref/personal@r1',
        layer: 'personal',
        body: 'Private note.',
      }),
      teamReference({
        key: 'importable-reviewer/ref/blocked@r1',
        body: 'RESTRICTED_EXPORT body',
      }),
    ];
    (ports.packages as InMemoryAgentPackageStore).registerInstalled(
      'importable-reviewer',
      filesFromTree(treeForManifest(manifest)),
      { refs },
    );
    (ports.installs as InMemoryAgentInstallRepository).seed({
      id: 'install-export',
      agentKey: 'importable-reviewer',
      version: '1.0.0',
      source: 'local',
      sourceRef: manifest.metadata.contentHash,
      contentHash: manifest.metadata.contentHash,
      status: 'trial',
      scriptsTrusted: false,
      permissionsGranted: { shell: ['rg'], mcp: [], network: false, scripts: [] },
      pinned: false,
      installedAt: '2026-01-01T00:00:00.000Z',
    });

    const store = ports.packages as InMemoryAgentPackageStore;
    const exported = await new AgentPackageService(
      buildDeps({ 'agents.import': 'trial' }),
      ports,
    ).exportAgent(ctx, 'importable-reviewer', 'skill+team');
    expect(exported.ok).toBe(true);
    const teamBag = store.lastExportTree?.['bag/team.jsonl']?.content ?? '';
    expect(teamBag).toContain('Team guidance for reviewers.');
    expect(teamBag).not.toContain('RESTRICTED_EXPORT');
    expect(teamBag).not.toContain('Private note.');
    expect(store.lastExportTree?.['bag/public.jsonl']).toBeUndefined();

    store.lastExportTree = null;
    const skillOnly = await new AgentPackageService(
      buildDeps({ 'agents.import': 'trial' }),
      ports,
    ).exportAgent(ctx, 'importable-reviewer', 'skill');
    expect(skillOnly.ok).toBe(true);
    expect(store.lastExportTree?.['bag/team.jsonl']).toBeUndefined();

    const mergedPublic = teamReference({
      key: 'importable-reviewer/ref/merged-public@r1',
      layer: 'public',
      body: 'Merged code note.',
    });
    const publicRefs: KnowledgeReference[] = [
      teamReference({ layer: 'public', body: 'Public note.' }),
      { ...mergedPublic, source: { kind: 'merged_code' } } as KnowledgeReference,
    ];
    (ports.packages as InMemoryAgentPackageStore).registerInstalled(
      'importable-reviewer',
      filesFromTree(treeForManifest(manifest)),
      { refs: publicRefs },
    );
    store.lastExportTree = null;
    const publicExport = await new AgentPackageService(
      buildDeps({ 'agents.import': 'trial' }),
      ports,
    ).exportAgent(ctx, 'importable-reviewer', 'skill+public');
    expect(publicExport.ok).toBe(true);
    const exportedTree = store.lastExportTree as ImportedTree | null;
    const publicBag = exportedTree?.['bag/public.jsonl']?.content ?? '';
    expect(publicBag).toContain('Public note.');
    expect(publicBag).not.toContain('Merged code note.');
  });
});

describe('AgentPackageService export of stored bag files', () => {
  it('drops stored bag files so skill exports carry no references and other modes use gated ones', async () => {
    const ports = buildPorts();
    const manifest = manifestWithHash('1.0.0', {
      shell: ['rg'],
      mcp: [],
      network: false,
      scripts: [],
    });
    const files = [
      ...filesFromTree(treeForManifest(manifest)),
      { path: 'bag/team.jsonl', content: 'UNGATED_TEAM_BAG\n' },
      { path: 'bag/starter.jsonl', content: 'UNGATED_STARTER_BAG\n' },
    ];
    const store = ports.packages as InMemoryAgentPackageStore;
    store.registerInstalled('importable-reviewer', files, { refs: [teamReference()] });
    (ports.installs as InMemoryAgentInstallRepository).seed({
      id: 'install-bag-files',
      agentKey: 'importable-reviewer',
      version: '1.0.0',
      source: 'local',
      sourceRef: manifest.metadata.contentHash,
      contentHash: manifest.metadata.contentHash,
      status: 'trial',
      scriptsTrusted: false,
      permissionsGranted: { shell: ['rg'], mcp: [], network: false, scripts: [] },
      pinned: false,
      installedAt: '2026-01-01T00:00:00.000Z',
    });
    const service = new AgentPackageService(buildDeps({ 'agents.import': 'trial' }), ports);

    expect((await service.exportAgent(ctx, 'importable-reviewer', 'skill')).ok).toBe(true);
    const skillPaths = Object.keys(store.lastExportTree ?? {});
    expect(skillPaths.some((path) => path.startsWith('bag/'))).toBe(false);

    expect((await service.exportAgent(ctx, 'importable-reviewer', 'skill+team')).ok).toBe(true);
    const teamTree = store.lastExportTree;
    expect(teamTree?.['bag/team.jsonl']?.content).toContain('Team guidance for reviewers.');
    expect(teamTree?.['bag/team.jsonl']?.content).not.toContain('UNGATED_TEAM_BAG');
    expect(teamTree?.['bag/starter.jsonl']).toBeUndefined();
  });
});

describe('AgentPackageService trust', () => {
  it('does not consume the approval for a version that is already trusted', async () => {
    let consumed = 0;
    const ports = buildPorts({
      approvals: {
        consume: async () => {
          consumed += 1;
          return await Promise.resolve({
            ok: true,
            value: {
              approvalId: 'approval-trust',
              payloadHash: 'hash',
              consumedAt: '2026-01-01T00:00:00.000Z',
            },
          } as const);
        },
      },
    });
    const manifest = manifestWithHash('1.0.0', {
      shell: ['rg'],
      mcp: [],
      network: false,
      scripts: [],
    });
    (ports.packages as InMemoryAgentPackageStore).registerInstalled(
      'importable-reviewer',
      filesFromTree(treeForManifest(manifest)),
    );
    (ports.installs as InMemoryAgentInstallRepository).seed({
      id: 'install-already-trusted',
      agentKey: 'importable-reviewer',
      version: '1.0.0',
      source: 'local',
      sourceRef: manifest.metadata.contentHash,
      contentHash: manifest.metadata.contentHash,
      status: 'trusted',
      scriptsTrusted: false,
      permissionsGranted: { shell: ['rg'], mcp: [], network: false, scripts: [] },
      pinned: false,
      installedAt: '2026-01-01T00:00:00.000Z',
    });
    const result = await new AgentPackageService(
      buildDeps({ 'agents.import': 'trial' }),
      ports,
    ).trust(ctx, 'importable-reviewer', '1.0.0', 'approval-trust');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('precondition_failed');
    }
    expect(consumed).toBe(0);
  });

  it('requires promotion evals and consumes the trust approval in the same transaction', async () => {
    let lastApproval: ApprovalConsumeRequest | undefined;
    const events = new RecordingEventSink();
    const ports = buildPorts({
      approvals: {
        consume: async (_tx, request) => {
          lastApproval = request;
          return await Promise.resolve({
            ok: true,
            value: {
              approvalId: 'approval-trust',
              payloadHash: hashPayload(request.payload),
              consumedAt: '2026-01-01T00:00:00.000Z',
            },
          });
        },
      },
    });
    const manifest = manifestWithHash('1.0.0', {
      shell: ['rg'],
      mcp: [],
      network: false,
      scripts: [],
    });
    const files = filesFromTree(treeForManifest(manifest));
    (ports.packages as InMemoryAgentPackageStore).registerInstalled('importable-reviewer', files, {
      promotion: { emptyBagRun: passingRun(), starterBagRun: passingRun(), cases: [baseCase()] },
    });
    (ports.installs as InMemoryAgentInstallRepository).seed({
      id: 'install-trust',
      agentKey: 'importable-reviewer',
      version: '1.0.0',
      source: 'local',
      sourceRef: manifest.metadata.contentHash,
      contentHash: manifest.metadata.contentHash,
      status: 'trial',
      scriptsTrusted: false,
      permissionsGranted: { shell: ['rg'], mcp: [], network: false, scripts: [] },
      pinned: false,
      installedAt: '2026-01-01T00:00:00.000Z',
    });
    const deps = { ...buildDeps({ 'agents.import': 'trial', 'agents.scripts': 'on' }), events };
    const trusted = await new AgentPackageService(deps, ports).trust(
      ctx,
      'importable-reviewer',
      '1.0.0',
      'approval-trust',
    );
    expect(trusted.ok).toBe(true);
    expect(lastApproval?.action).toBe('agent.trust');
    expect(lastApproval?.payload).toEqual({
      agentKey: 'importable-reviewer',
      version: '1.0.0',
      contentHash: manifest.metadata.contentHash,
      permissionsGranted: { shell: ['rg'], mcp: [], network: false, scripts: [] },
    });
    expect(events.events.some((event) => event.type === 'agent.trusted')).toBe(true);
  });

  it('returns precondition_failed when promotion evals do not pass', async () => {
    const ports = buildPorts();
    const manifest = manifestWithHash('1.0.0', {
      shell: ['rg'],
      mcp: [],
      network: false,
      scripts: [],
    });
    (ports.packages as InMemoryAgentPackageStore).registerInstalled(
      'importable-reviewer',
      filesFromTree(treeForManifest(manifest)),
      {
        promotion: { emptyBagRun: failingRun(), starterBagRun: passingRun(), cases: [baseCase()] },
      },
    );
    (ports.installs as InMemoryAgentInstallRepository).seed({
      id: 'install-fail-trust',
      agentKey: 'importable-reviewer',
      version: '1.0.0',
      source: 'local',
      sourceRef: manifest.metadata.contentHash,
      contentHash: manifest.metadata.contentHash,
      status: 'trial',
      scriptsTrusted: false,
      permissionsGranted: { shell: ['rg'], mcp: [], network: false, scripts: [] },
      pinned: false,
      installedAt: '2026-01-01T00:00:00.000Z',
    });
    const blocked = await new AgentPackageService(
      buildDeps({ 'agents.import': 'trial' }),
      ports,
    ).trust(ctx, 'importable-reviewer', '1.0.0', 'approval-trust');
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.error.code).toBe('precondition_failed');
    }
  });
});

describe('AgentPackageService propose', () => {
  it('binds the catalogue approval to the drafted PR payload hash', async () => {
    let lastApproval: ApprovalConsumeRequest | undefined;
    const publisher = new RecordingCataloguePublisher();
    const ports = buildPorts({
      publisher,
      approvals: {
        consume: async (_tx, request) => {
          lastApproval = request;
          return await Promise.resolve({
            ok: true,
            value: {
              approvalId: 'approval-propose',
              payloadHash: hashPayload(request.payload),
              consumedAt: '2026-01-01T00:00:00.000Z',
            },
          });
        },
      },
    });
    const manifest = manifestWithHash('1.0.0', {
      shell: ['rg'],
      mcp: [],
      network: false,
      scripts: [],
    });
    (ports.packages as InMemoryAgentPackageStore).registerInstalled(
      'importable-reviewer',
      filesFromTree(treeForManifest(manifest)),
      {
        promotion: { emptyBagRun: passingRun(), starterBagRun: passingRun(), cases: [baseCase()] },
      },
    );
    (ports.installs as InMemoryAgentInstallRepository).seed({
      id: 'install-propose',
      agentKey: 'importable-reviewer',
      version: '1.0.0',
      source: 'local',
      sourceRef: manifest.metadata.contentHash,
      contentHash: manifest.metadata.contentHash,
      status: 'trial',
      scriptsTrusted: false,
      permissionsGranted: { shell: ['rg'], mcp: [], network: false, scripts: [] },
      pinned: false,
      installedAt: '2026-01-01T00:00:00.000Z',
    });
    const drafted = await new AgentPackageService(
      buildDeps({ 'agents.catalogue.team': 'on' }),
      ports,
    ).propose(ctx, 'importable-reviewer', 'approval-propose');
    expect(drafted.ok).toBe(true);
    expect(publisher.drafted).toBe(true);
    expect(lastApproval?.action).toBe('catalogue.propose');
    expect(lastApproval?.payload).toEqual(
      expect.objectContaining({
        agentKey: 'importable-reviewer',
        payloadHash: publisher.lastPayloadHash,
      }),
    );
    expect(lastApproval?.binding?.destination).toBe('https://example.com/catalogue.git');
    expect(publisher.lastPayloadHash).not.toBeNull();
  });

  it('returns toggle_off when team catalogue proposals are disabled', async () => {
    let consumed = 0;
    const publisher = new RecordingCataloguePublisher();
    const ports = buildPorts({
      publisher,
      approvals: {
        consume: async () => {
          consumed += 1;
          return await Promise.resolve({
            ok: true,
            value: {
              approvalId: 'approval-propose',
              payloadHash: 'hash',
              consumedAt: '2026-01-01T00:00:00.000Z',
            },
          } as const);
        },
      },
    });
    const blocked = await new AgentPackageService(
      buildDeps({ 'agents.catalogue.team': 'off' }),
      ports,
    ).propose(ctx, 'importable-reviewer', 'approval-propose');
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.error.code).toBe('toggle_off');
    }
    expect(consumed).toBe(0);
    expect(publisher.drafted).toBe(false);
  });
});

describe('AgentPackageService export pointer resolution', () => {
  it('leaves out references whose pointers cannot be resolved', async () => {
    const ports = buildPorts({
      redaction: {
        scanSecrets: async () => await Promise.resolve({ ok: true, value: undefined } as const),
        allowExport: async () => await Promise.resolve({ ok: true, value: undefined } as const),
        resolvePointers: async () =>
          await Promise.resolve({
            ok: false,
            error: appError('validation_failed', 'pointer cannot be resolved'),
          } as const),
      },
    });
    const manifest = manifestWithHash('1.0.0', {
      shell: ['rg'],
      mcp: [],
      network: false,
      scripts: [],
    });
    const store = ports.packages as InMemoryAgentPackageStore;
    store.registerInstalled('importable-reviewer', filesFromTree(treeForManifest(manifest)), {
      refs: [teamReference()],
    });
    (ports.installs as InMemoryAgentInstallRepository).seed({
      id: 'install-pointer',
      agentKey: 'importable-reviewer',
      version: '1.0.0',
      source: 'local',
      sourceRef: manifest.metadata.contentHash,
      contentHash: manifest.metadata.contentHash,
      status: 'trial',
      scriptsTrusted: false,
      permissionsGranted: { shell: ['rg'], mcp: [], network: false, scripts: [] },
      pinned: false,
      installedAt: '2026-01-01T00:00:00.000Z',
    });
    const exported = await new AgentPackageService(
      buildDeps({ 'agents.import': 'trial' }),
      ports,
    ).exportAgent(ctx, 'importable-reviewer', 'skill+team');
    expect(exported.ok).toBe(true);
    const paths = Object.keys(store.lastExportTree ?? {});
    expect(paths.some((path) => path.startsWith('bag/'))).toBe(false);
  });
});
