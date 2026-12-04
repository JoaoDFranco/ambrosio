// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import { estimateTokens } from '@ambrosio/kernel';
import type { AgentPackageManifest } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import type { AgentInstall } from '@ambrosio/domain-blueprints';
import { TRIAL_NOT_SHORTLISTED_REASON } from '@ambrosio/domain-blueprints';
import type { DiscoveryContext } from '@ambrosio/domain-blueprints';
import type { AgentRequest } from '@ambrosio/domain-blueprints';
import { DiscoveryService, type RosterContext } from './discovery.js';
import type { InventoryAgent } from './ports/bags.js';
import {
  InMemoryAgentInventory,
  StaticCatalogueSuggestions,
  createInMemoryBagPorts,
} from './testing/bags-fakes.js';

const ctx: UseCaseContext = {
  actor: 'human:test.user',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

const openPolicy = {
  shell: { allow: ['pnpm test'], deny: [] as string[] },
  mcp: ['github'],
  network: false,
  scripts: [] as string[],
};

const discovery: DiscoveryContext = {
  workKind: 'implement',
  repos: [],
  stack: [],
  touchedPaths: [],
  availableTools: ['pnpm test', 'mcp:github'],
  requiredLane: 'interactive',
  lockedPolicy: openPolicy,
  allowlists: openPolicy,
};

function buildDeps(): AppDeps {
  let counter = 0;
  return {
    clock: { now: () => new Date('2026-01-02T12:00:00.000Z') },
    ids: {
      next: () => {
        counter += 1;
        return `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`;
      },
    },
    uow: new InMemoryUnitOfWork(),
    events: new RecordingEventSink(),
    toggles: new StaticToggles(),
    settings: new StaticSettings(),
    logger: newRecordingLogger(),
  };
}

function manifest(key: string, whenToUse: readonly string[]): AgentPackageManifest {
  return {
    apiVersion: 'ambrosio/v1',
    kind: 'AgentPackage',
    metadata: {
      key,
      version: '1.0.0',
      description: `${key} agent`,
      license: 'Apache-2.0',
      source: { kind: 'git', url: `https://example.com/${key}.git`, commit: 'c'.repeat(40) },
      contentHash: `sha256:${'e'.repeat(64)}`,
    },
    spec: {
      blueprint: 'blueprint.yaml',
      card: {
        whenToUse: [...whenToUse],
        notFor: ['frontend work with a very long explanation that pushes the card over budget'],
        inputs: ['dossier', 'plan step', 'repository guidance and conventions'],
        outputs: ['patch', 'test report', 'summary of changes for the reviewer'],
        typicalCost: { minutes: 5, cursorUsage: 'low' },
      },
      permissions: { shell: ['pnpm test'], mcp: ['github'], network: false, scripts: [] },
      knowledgeBag: { required: false, layers: ['team'], tokenBudget: 1500 },
      compat: { ambrosio: '>=1.1.0' },
    },
  };
}

function agent(
  key: string,
  status: AgentInstall['status'] = 'trusted',
  whenToUse: readonly string[] = ['implement'],
): InventoryAgent {
  return {
    install: {
      agentKey: key,
      version: '1.0.0',
      status,
      pinned: false,
      scriptsTrusted: false,
      versionHistory: [],
      package: { manifest: manifest(key, whenToUse) },
    },
    lane: 'interactive',
    modelClass: 'fast-coder',
  };
}

function service(
  agents: readonly InventoryAgent[],
  suggestions: readonly { agentKey: string; reason: string }[] = [],
): DiscoveryService {
  return new DiscoveryService(
    buildDeps(),
    createInMemoryBagPorts({
      agents: new InMemoryAgentInventory(agents),
      catalogueSuggestions: new StaticCatalogueSuggestions(suggestions),
    }),
  );
}

function roster(
  requests: readonly AgentRequest[],
  extra: Partial<RosterContext> = {},
): RosterContext {
  return { discovery, requests, ...extra };
}

const manyAgents = Array.from({ length: 25 }, (_, index) =>
  agent(`a${String(index).padStart(2, '0')}`),
);

describe('DiscoveryService', () => {
  it('returns a required agent ranked beyond the 20-card cap and never shows excluded agents', async () => {
    const requests: AgentRequest[] = [
      { scope: 'work_item', mode: 'require', agentKey: 'a24', reason: 'asked for it' },
      { scope: 'profile', mode: 'exclude', agentKey: 'a00', reason: 'not on this team' },
    ];
    const result = await service(manyAgents, [{ agentKey: 'a00', reason: 'fits' }]).rosterFor(
      ctx,
      roster(requests),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const keys = result.value.cards.map((entry) => entry.card.key);
    expect(keys).toContain('a24');
    expect(keys).toHaveLength(20);
    expect(keys).not.toContain('a00');
    expect(result.value.considered.map((entry) => entry.agentKey)).not.toContain('a00');
    expect(result.value.considered.map((entry) => entry.agentKey)).not.toContain('a24');
    expect(result.value.suggestions).toEqual([]);
  });

  it('returns a required agent that fails a check as needing my decision with its reason', async () => {
    const result = await service([agent('a01'), agent('off', 'disabled')]).rosterFor(
      ctx,
      roster([{ scope: 'work_item', mode: 'require', agentKey: 'off', reason: 'asked' }]),
    );
    expect(result.ok && result.value.needsDecision).toEqual([
      { status: 'needs_decision', agentKey: 'off', reason: 'disabled' },
    ]);
  });

  it('shortlists trial agents only when named and gives every not-used agent a reason', async () => {
    const agents = [agent('a01'), agent('a02'), agent('tri', 'trial')];
    const unnamed = await service(agents).rosterFor(ctx, roster([]));
    expect(unnamed.ok).toBe(true);
    if (!unnamed.ok) return;
    expect(unnamed.value.cards.map((entry) => entry.card.key)).toEqual(['a01', 'a02']);
    expect(unnamed.value.considered).toEqual([
      { agentKey: 'tri', reason: TRIAL_NOT_SHORTLISTED_REASON },
    ]);

    const named = await service(agents).rosterFor(ctx, roster([], { namedAgentKeys: ['tri'] }));
    expect(named.ok && named.value.cards.map((entry) => entry.card.key)).toEqual([
      'a01',
      'a02',
      'tri',
    ]);

    const fit = await service(agents).fitReport(
      ctx,
      { roster: unnamed.value, selectedAgentKeys: ['a01'], waivers: [] },
      [],
    );
    expect(fit.ok).toBe(true);
    if (!fit.ok) return;
    const notUsed = fit.value.entries.filter((entry) => !entry.used);
    expect(notUsed.map((entry) => entry.agentKey)).toEqual(['a02', 'tri']);
    for (const entry of notUsed) {
      expect(entry.reason.trim().length).toBeGreaterThan(0);
    }
  });

  it('renders cards within 100 tokens and never makes disabled agents into cards', async () => {
    const result = await service([agent('a01'), agent('off', 'disabled')]).rosterFor(
      ctx,
      roster([]),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.cards.map((entry) => entry.card.key)).toEqual(['a01']);
    for (const entry of result.value.cards) {
      expect(estimateTokens(entry.text)).toBeLessThanOrEqual(100);
    }
    expect(result.value.considered.map((entry) => entry.agentKey)).not.toContain('off');
  });

  it('lists agents that are not installed only as install suggestions', async () => {
    const result = await service(
      [agent('a01')],
      [
        { agentKey: 'a01', reason: 'already installed' },
        { agentKey: 'ui-builder', reason: 'fits the UI step' },
      ],
    ).rosterFor(ctx, roster([]));
    expect(result.ok && result.value.suggestions).toEqual([
      { kind: 'suggest_install', agentKey: 'ui-builder', reason: 'fits the UI step' },
    ]);
  });

  it('rejects a fit report that neither uses nor waives a required agent', async () => {
    const requests: AgentRequest[] = [
      { scope: 'work_item', mode: 'require', agentKey: 'a02', reason: 'asked' },
    ];
    const svc = service([agent('a01'), agent('a02')]);
    const built = await svc.rosterFor(ctx, roster(requests));
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const missing = await svc.fitReport(
      ctx,
      { roster: built.value, selectedAgentKeys: ['a01'], waivers: [] },
      requests,
    );
    expect(!missing.ok && missing.error.code).toBe('invariant_violated');

    const waived = await svc.fitReport(
      ctx,
      {
        roster: built.value,
        selectedAgentKeys: ['a01'],
        waivers: [{ agentKey: 'a02', reason: 'no backend change', waivedBy: 'human:test.user' }],
      },
      requests,
    );
    expect(waived.ok).toBe(true);
  });

  it('rejects a fit report whose not-used entry has an empty reason', async () => {
    const svc = service([agent('a01'), agent('a02')]);
    const built = await svc.rosterFor(ctx, roster([]));
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const fit = await svc.fitReport(
      ctx,
      {
        roster: built.value,
        selectedAgentKeys: ['a01'],
        waivers: [],
        notUsedReasons: { a02: '  ' },
      },
      [],
    );
    expect(!fit.ok && fit.error.code).toBe('validation_failed');
  });
});
