// SPDX-License-Identifier: Apache-2.0
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Value } from '@sinclair/typebox/value';
import { describe, expect, it } from 'vitest';

import type { UseCaseContext } from '@ambrosio/app-kit';
import {
  DEFAULT_CAPABILITY_ROUTES,
  FRONTIER_FALLBACK_BANNER,
  LOCAL_ONLY_BANNER,
  MIN_LOCAL_CRITIC_PARAMETER_BILLIONS,
  routeFrontierTask,
  selectCrossFamilyCritic,
  type AvailableModel,
  type RouterContext,
  SINGLE_FAMILY_FALLBACK_BANNER,
  TASK_CAPABILITIES,
} from '@ambrosio/domain-platform';
import { appError, err } from '@ambrosio/kernel';
import {
  compileBookToMarkdown,
  parseMarkdownToBook,
  verifyBookRoundTrip,
} from '@ambrosio/book-compiler';
import {
  PACKAGE_CATEGORIES,
  PackManifest,
  PackageFlavourOverlaySchema,
  type ModelFamilyRef,
} from '@ambrosio/schemas';
import { ste100OutputLint } from '@ambrosio/sensor-dsl';

import { scanTier1 } from '../skill-gate/skillspector-tier1.js';
import { evaluateTier2 } from '../skill-gate/tier2-token-and-dedup.js';

import { FsAgentPackageReader } from './agent-package-io.js';
import { parseSafeYaml } from './pack-loader.js';

const CORE_PACK = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../packs/core',
);
const AGENTS_DIR = path.join(CORE_PACK, 'agents');
const PACKAGES_DIR = path.join(CORE_PACK, 'packages');
const OSS_STARTER = path.resolve(CORE_PACK, '../oss-starter');
const ctx: UseCaseContext = { actor: 'tester', workspaceId: 'ws-1', requestId: 'req-1' };
const FORBIDDEN_TRACKER_TOKENS = [
  ['ji', 'ra'],
  ['j', 'ql'],
  ['atlas', 'sian'],
  ['a', 'df'],
].map((parts) => parts.join(''));
const EXPECTED_CATEGORIES: Readonly<Record<string, string>> = {
  'brain-ask': 'Investigator',
  clarifier: 'Planner',
  'comment-classifier': 'Verifier',
  curator: 'Synthesizer/Curator',
  'design-reviewer': 'Reviewer',
  'digest-writer': 'Synthesizer/Curator',
  'doc-writer': 'Implementer',
  'dream-integrator': 'Synthesizer/Curator',
  'ecosystem-auditor': 'Automator',
  explainer: 'Teacher/Rubber-Duck',
  extractor: 'Synthesizer/Curator',
  fixer: 'Fixer',
  'implementer-backend': 'Implementer',
  'implementer-frontend': 'Implementer',
  improver: 'Automator',
  'intake-researcher': 'Investigator',
  judge: 'Verifier',
  'meeting-extractor': 'Synthesizer/Curator',
  orchestrator: 'Planner',
  planner: 'Planner',
  'pr-writer': 'Communicator',
  'reference-curator': 'Synthesizer/Curator',
  researcher: 'Investigator',
  retrospective: 'Synthesizer/Curator',
  'review-commenter': 'Communicator',
  'reviewer-behaviour-preservation': 'Reviewer',
  'reviewer-conventions-taste': 'Reviewer',
  'reviewer-correctness': 'Reviewer',
  'reviewer-data-migrations': 'Reviewer',
  'reviewer-design-maintainability': 'Reviewer',
  'reviewer-docs-sync': 'Reviewer',
  'reviewer-error-handling': 'Reviewer',
  'reviewer-observability': 'Reviewer',
  'reviewer-performance': 'Reviewer',
  'reviewer-policy-compliance': 'Reviewer',
  'reviewer-rollout-flags': 'Reviewer',
  'reviewer-security-privacy': 'Reviewer',
  'reviewer-tests-fidelity': 'Reviewer',
  'reviewer-ticket-conformance': 'Reviewer',
  'review-explain': 'Teacher/Rubber-Duck',
  'slack-writer': 'Communicator',
  'sql-analyst': 'Investigator',
  'study-planner': 'Teacher/Rubber-Duck',
  'test-engineer': 'Implementer',
  'ticket-writer': 'Communicator',
  verifier: 'Verifier',
};
/**
 * Files that must contain text the scanner flags by design, listed by exact path: the shell policy
 * that matches download and credential patterns, tests and eval cases that embed attack strings as
 * fixtures, and conformance tests whose imports climb out of the pack to reach shared schemas.
 * Every other file in the pack, including all other hook files, is scanned.
 */
const SCAN_FIXTURE_ALLOWLIST: readonly string[] = [
  'agents/extractor/evals/cases.yaml',
  'agents/orchestrator/evals/cases.yaml',
  'agents/reviewer-security-privacy/evals/cases.yaml',
  'agents/test-engineer/evals/cases.yaml',
  'flavours/flavours-conformance.test.ts',
  'hooks/lib/io.test.mjs',
  'hooks/lib/policy.mjs',
  'hooks/lib/policy.test.mjs',
  'unit-flavours/conformance.test.ts',
];
const REQUIRED_HEADINGS = [
  '## Role',
  '## Inputs',
  '## Procedure',
  '## Output contract',
  '## Constraints',
  '## Failure handling',
];

const reader = new FsAgentPackageReader({
  workspaceRoot: () => Promise.resolve(err(appError('unavailable', 'not used'))),
  upgradeLegacyManifest: () => err(appError('invariant_violated', 'legacy upgrade path taken')),
  lookupPromotionEvals: () => Promise.resolve(err(appError('not_found', 'not used'))),
});

async function agentNames(): Promise<string[]> {
  const entries = await readdir(AGENTS_DIR, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

async function walk(dir: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await walk(full)));
    } else {
      files.push(full);
    }
  }
  return files.sort();
}

function identifierTokens(text: string): string[] {
  const tokens: string[] = [];
  for (const run of text.matchAll(/[A-Za-z0-9]+/g)) {
    for (const part of run[0].matchAll(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+/g)) {
      tokens.push(part[0].toLowerCase());
    }
  }
  return tokens;
}

function skillBody(text: string): string {
  return text.replace(/^---\n[\s\S]*?\n---\n/, '');
}

describe('core pack agents as version 2 packages', () => {
  it('ships forty-six agent folders', async () => {
    expect(await agentNames()).toHaveLength(46);
  });

  it('loads every agent from its version 2 manifest without the legacy upgrade path', async () => {
    for (const name of await agentNames()) {
      const prepared = await reader.prepareImport(ctx, {
        kind: 'folder',
        path: path.join(AGENTS_DIR, name),
      });
      expect(prepared.ok, name).toBe(true);
      if (!prepared.ok) {
        continue;
      }
      expect(prepared.value.format, name).toBe('ambrosio-package');
      expect(prepared.value.upgradedManifest, name).toBeUndefined();
      const manifest = prepared.value.manifest;
      expect(manifest?.key, name).toBe(name);
      expect(manifest?.writingStandard, name).toBe('ASD-STE100');
      expect(manifest?.license, name).toBe('Apache-2.0');
      expect(manifest?.storageScope, name).toBe('brain');
      expect(manifest === undefined ? '' : manifest.category, name).toSatisfy((value: string) =>
        (PACKAGE_CATEGORIES as readonly string[]).includes(value),
      );
      expect(manifest?.spec.tools.network, name).toBe(false);
      expect(manifest?.spec.instructions, name).toBe('SKILL.md');
    }
  });

  it('keeps no legacy manifest files in any agent folder', async () => {
    for (const name of await agentNames()) {
      const files = await readdir(path.join(AGENTS_DIR, name));
      expect(files, name).toContain('ambrosio-package.yaml');
      expect(files, name).not.toContain('agent.yaml');
      expect(files, name).not.toContain('blueprint.yaml');
    }
  });

  it('assigns each agent the category listed in the category table', async () => {
    const names = await agentNames();
    expect(names).toEqual(Object.keys(EXPECTED_CATEGORIES).sort());
    for (const name of names) {
      const prepared = await reader.prepareImport(ctx, {
        kind: 'folder',
        path: path.join(AGENTS_DIR, name),
      });
      const category = prepared.ok ? prepared.value.manifest?.category : undefined;
      expect(category, name).toBe(EXPECTED_CATEGORIES[name]);
    }
  });

  it('ships no install scripts and no script permissions in any agent package', async () => {
    for (const name of await agentNames()) {
      const prepared = await reader.prepareImport(ctx, {
        kind: 'folder',
        path: path.join(AGENTS_DIR, name),
      });
      expect(prepared.ok, name).toBe(true);
      if (!prepared.ok) {
        continue;
      }
      expect(prepared.value.manifest?.installScript, name).toBeUndefined();
      const files = await walk(path.join(AGENTS_DIR, name));
      const scriptFiles = files.filter((file) =>
        path.relative(path.join(AGENTS_DIR, name), file).startsWith(`scripts${path.sep}`),
      );
      expect(scriptFiles, name).toEqual([]);
    }
  });

  it('writes every SKILL.md with the six headings and a name equal to its folder', async () => {
    for (const name of await agentNames()) {
      const text = await readFile(path.join(AGENTS_DIR, name, 'SKILL.md'), 'utf8');
      expect(text, name).toMatch(new RegExp(`^---\\nname: ${name}\\n`));
      for (const heading of REQUIRED_HEADINGS) {
        expect(text, `${name} ${heading}`).toContain(`\n${heading}\n`);
      }
    }
  });

  it('passes the ASD-STE100 output lint for every SKILL.md', async () => {
    for (const name of await agentNames()) {
      const text = await readFile(path.join(AGENTS_DIR, name, 'SKILL.md'), 'utf8');
      const result = ste100OutputLint({ text: skillBody(text), outputKind: 'spec_section' });
      expect(result.passed, name).toBe(true);
      // Passive voice is advisory in the lint; every other violation kind blocks.
      expect(
        result.violations.filter((violation) => violation.kind !== 'passive_voice'),
        name,
      ).toEqual([]);
    }
  });

  it('reports no static scan findings over the core pack tree including hooks', async () => {
    const files = (await walk(CORE_PACK)).map((file) =>
      path.relative(CORE_PACK, file).split(path.sep).join('/'),
    );
    for (const allowed of SCAN_FIXTURE_ALLOWLIST) {
      expect(files, `${allowed} no longer exists; remove it from the allowlist`).toContain(allowed);
    }
    const tree: Record<string, { content: string }> = {};
    for (const relative of files.filter((file) => !SCAN_FIXTURE_ALLOWLIST.includes(file))) {
      tree[relative] = { content: await readFile(path.join(CORE_PACK, relative), 'utf8') };
    }
    expect(Object.keys(tree).some((file) => file.startsWith('hooks/'))).toBe(true);
    const report = await scanTier1(tree, {
      requiredPorts: [],
      storageScope: 'brain',
    });
    expect(report.ok).toBe(true);
    if (report.ok) {
      expect(report.value.findings).toEqual([]);
      expect(report.value.status).toBe('passed');
    }
  });

  it('reports no blocking static scan findings over the starter pack tree', async () => {
    const tree: Record<string, { content: string }> = {};
    for (const file of await walk(OSS_STARTER)) {
      const relative = path.relative(OSS_STARTER, file).split(path.sep).join('/');
      tree[relative] = { content: await readFile(file, 'utf8') };
    }
    expect(Object.keys(tree).length).toBeGreaterThan(0);
    const report = await scanTier1(tree, {
      requiredPorts: [],
      storageScope: 'brain',
    });
    expect(report.ok).toBe(true);
    if (report.ok) {
      const blocking = report.value.findings.filter(
        (finding) => finding.severity === 'high' || finding.severity === 'critical',
      );
      expect(blocking).toEqual([]);
      expect(report.value.status).toBe('passed');
    }
  });

  it('contains no ticket vendor tracker names in any core pack file or path', async () => {
    for (const file of await walk(CORE_PACK)) {
      const relative = path.relative(CORE_PACK, file);
      const text = await readFile(file, 'utf8');
      const tokens = new Set([...identifierTokens(relative), ...identifierTokens(text)]);
      for (const forbidden of FORBIDDEN_TRACKER_TOKENS) {
        expect(tokens.has(forbidden), `${relative} ${forbidden}`).toBe(false);
      }
    }
  });
});

describe('core pack model routing policy', () => {
  type RoutingRow = {
    taskKind: string;
    preferredRole: string;
    reasoningEffort: string;
    localFallbackTier: string;
  };
  type RoutingPolicy = {
    apiVersion: string;
    kind: string;
    spec: {
      routes: RoutingRow[];
      critic: { familyRule: string; minLocalCriticParameterBillions: number };
      banners: { frontierFallback: string; localOnly: string; singleFamilyFallback: string };
      airgap: { suppressCloudRoutes: boolean; banner: string };
    };
  };

  async function loadPolicy(): Promise<RoutingPolicy> {
    const text = await readFile(path.join(CORE_PACK, 'models/model_routing_policy.yaml'), 'utf8');
    const parsed = parseSafeYaml(text);
    expect(parsed.ok).toBe(true);
    return (parsed.ok ? parsed.value : {}) as RoutingPolicy;
  }

  it('declares a version 2 routing policy document', async () => {
    const policy = await loadPolicy();
    expect(policy.apiVersion).toBe('ambrosio/v2');
    expect(policy.kind).toBe('ModelRoutingPolicy');
  });

  it('lists exactly the domain capability routes in order', async () => {
    const policy = await loadPolicy();
    expect(policy.spec.routes.map((row) => row.taskKind)).toEqual([...TASK_CAPABILITIES]);
    for (const row of policy.spec.routes) {
      const capability = row.taskKind as (typeof TASK_CAPABILITIES)[number];
      expect(row.preferredRole, row.taskKind).toBe(DEFAULT_CAPABILITY_ROUTES[capability]);
      expect(row.reasoningEffort, row.taskKind).toBe('max');
      expect(row.localFallbackTier, row.taskKind).toBe('L2');
    }
  });

  it('encodes the cross-family critic rule, banners and air-gap suppression of the domain router', async () => {
    const { spec } = await loadPolicy();
    expect(spec.critic.familyRule).toBe('different-from-author');
    expect(spec.critic.minLocalCriticParameterBillions).toBe(MIN_LOCAL_CRITIC_PARAMETER_BILLIONS);
    expect(spec.banners).toEqual({
      frontierFallback: FRONTIER_FALLBACK_BANNER,
      localOnly: LOCAL_ONLY_BANNER,
      singleFamilyFallback: SINGLE_FAMILY_FALLBACK_BANNER,
    });
    expect(spec.airgap.suppressCloudRoutes).toBe(true);
    expect(spec.airgap.banner).toBe(LOCAL_ONLY_BANNER);
  });

  it('starts the pack manifest with an SPDX licence line', async () => {
    const text = await readFile(path.join(CORE_PACK, 'pack.yaml'), 'utf8');
    expect(text.split('\n')[0]).toBe('# SPDX-License-Identifier: Apache-2.0');
  });

  it('is listed in the pack manifest contents', async () => {
    const text = await readFile(path.join(CORE_PACK, 'pack.yaml'), 'utf8');
    const parsed = parseSafeYaml(text);
    expect(parsed.ok).toBe(true);
    const manifest = (parsed.ok ? parsed.value : {}) as {
      apiVersion: string;
      spec: { requires: { ambrosio: string }; locked: string[]; contents: string[] };
    };
    expect(Value.Check(PackManifest, parsed.ok ? parsed.value : undefined)).toBe(true);
    expect(manifest.apiVersion).toBe('ambrosio/v2');
    expect(manifest.spec.requires.ambrosio).toBe('>=2.0.0');
    expect(manifest.spec.contents).toEqual(
      expect.arrayContaining(['models', 'agents', 'packages']),
    );
    expect(manifest.spec.locked).not.toContain('gateway.cursorOnly');
  });
});

describe('core pack routing policy against the domain router', () => {
  const carbonFamily: ModelFamilyRef = { familyId: 'carbon', kind: 'frontier_cloud' };
  const opusFamily: ModelFamilyRef = { familyId: 'opus', kind: 'frontier_cloud' };
  const smallLocal: ModelFamilyRef = {
    familyId: 'small-local',
    kind: 'open_weight',
    parameterBillions: MIN_LOCAL_CRITIC_PARAMETER_BILLIONS - 1,
  };
  const largeLocal: ModelFamilyRef = {
    familyId: 'large-local',
    kind: 'open_weight',
    parameterBillions: MIN_LOCAL_CRITIC_PARAMETER_BILLIONS,
  };
  const otherLocal: ModelFamilyRef = {
    familyId: 'other-local',
    kind: 'open_weight',
    parameterBillions: 8,
  };

  const carbon: AvailableModel = { role: 'carbon_max', family: carbonFamily, verified: true };
  const opus: AvailableModel = { role: 'opus_max', family: opusFamily, verified: true };
  const l2Large: AvailableModel = { role: 'local_l2', family: largeLocal, verified: true };
  const l2Small: AvailableModel = { role: 'local_l2', family: smallLocal, verified: true };
  const l1Other: AvailableModel = { role: 'local_l1', family: otherLocal, verified: true };

  function context(
    available: readonly AvailableModel[],
    overrides: Partial<RouterContext> = {},
  ): RouterContext {
    return {
      routingPolicy: 'benchmark_max',
      available,
      airgapped: false,
      externalSidecar: false,
      ...overrides,
    };
  }

  type CriticPolicy = {
    critic: {
      order: Array<{ rule: string; banner?: string }>;
      reasoningEffort: { frontier: string; local: string };
    };
  };

  async function loadCritic(): Promise<CriticPolicy['critic']> {
    const text = await readFile(path.join(CORE_PACK, 'models/model_routing_policy.yaml'), 'utf8');
    const parsed = parseSafeYaml(text);
    expect(parsed.ok).toBe(true);
    return ((parsed.ok ? parsed.value : {}) as { spec: CriticPolicy }).spec.critic;
  }

  it('never routes an air-gapped or sidecar context to a frontier cloud family', () => {
    const available = [carbon, opus, l2Large, l1Other];
    for (const capability of TASK_CAPABILITIES) {
      for (const overrides of [{ airgapped: true }, { externalSidecar: true }]) {
        const routed = routeFrontierTask(capability, context(available, overrides));
        expect(routed.ok, capability).toBe(true);
        if (!routed.ok) {
          continue;
        }
        expect(routed.value.family.kind, capability).not.toBe('frontier_cloud');
        expect(routed.value.role, capability).toBe('local_l2');
        expect(routed.value.banners, capability).toEqual([LOCAL_ONLY_BANNER]);
      }
    }
  });

  it('fails closed in an air-gapped context that has no verified local model', () => {
    const unverified: AvailableModel = { ...l2Large, verified: false };
    const routed = routeFrontierTask(
      'rubber_duck',
      context([carbon, opus, unverified], { airgapped: true }),
    );
    expect(routed.ok).toBe(false);
  });

  it('falls back from level two to level one locally in an air-gapped context', () => {
    const routed = routeFrontierTask(
      'fixer_round',
      context([carbon, l1Other], { airgapped: true }),
    );
    expect(routed.ok && routed.value.role).toBe('local_l1');
  });

  it('launches frontier routes at the maximum reasoning effort the policy declares', async () => {
    const critic = await loadCritic();
    expect(critic.reasoningEffort.frontier).toBe('max');
    for (const capability of TASK_CAPABILITIES) {
      const routed = routeFrontierTask(capability, context([carbon, opus, l2Large]));
      expect(routed.ok, capability).toBe(true);
      if (routed.ok) {
        expect(routed.value.role, capability).toBe(DEFAULT_CAPABILITY_ROUTES[capability]);
        expect(routed.value.reasoningTier, capability).toBe(critic.reasoningEffort.frontier);
      }
    }
  });

  it('rejects a frontier launch below the maximum reasoning effort', () => {
    const routed = routeFrontierTask('rubber_duck', context([carbon, opus]), {
      reasoningTier: 'high',
    });
    expect(routed.ok).toBe(false);
  });

  it('shows the frontier fallback banner when the preferred frontier role is missing', () => {
    const routed = routeFrontierTask('root_cause_analysis', context([opus]));
    expect(routed.ok && routed.value.role).toBe('opus_max');
    expect(routed.ok && routed.value.banners).toEqual([FRONTIER_FALLBACK_BANNER]);
  });

  it('selects critics in the order the policy declares and with its reasoning effort', async () => {
    const critic = await loadCritic();
    expect(critic.order.map((entry) => entry.rule)).toEqual([
      'frontier-other-family',
      'verified-local-large',
      'local-only-multi-family',
      'single-family-fallback',
    ]);
    const bannerFor = (rule: string): string | undefined =>
      critic.order.find((entry) => entry.rule === rule)?.banner;

    const frontierOther = selectCrossFamilyCritic(carbonFamily, context([carbon, opus, l2Large]));
    expect(frontierOther.ok && frontierOther.value.family.familyId).toBe('opus');
    expect(frontierOther.ok && frontierOther.value.reasoningTier).toBe(
      critic.reasoningEffort.frontier,
    );
    expect(frontierOther.ok && frontierOther.value.banners).toEqual([]);

    const localLarge = selectCrossFamilyCritic(carbonFamily, context([carbon, l2Large, l2Small]));
    expect(localLarge.ok && localLarge.value.family.familyId).toBe('large-local');
    expect(localLarge.ok && localLarge.value.reasoningTier).toBe(critic.reasoningEffort.local);
    expect(localLarge.ok && localLarge.value.banners).toEqual([]);

    const localOnly = selectCrossFamilyCritic(largeLocal, context([l2Large, l2Small, l1Other]));
    expect(localOnly.ok && localOnly.value.family.familyId).toBe('other-local');
    expect(localOnly.ok && localOnly.value.reasoningTier).toBe(critic.reasoningEffort.local);
    expect(localOnly.ok && localOnly.value.banners).toEqual([bannerFor('local-only-multi-family')]);

    const single = selectCrossFamilyCritic(largeLocal, context([l2Large]));
    expect(single.ok && single.value.family.familyId).toBe('large-local');
    expect(single.ok && single.value.banners).toEqual([bannerFor('single-family-fallback')]);
  });

  it('never selects a frontier critic in an air-gapped context', () => {
    const critic = selectCrossFamilyCritic(
      carbonFamily,
      context([carbon, opus, l2Large], { airgapped: true }),
    );
    expect(critic.ok).toBe(true);
    if (critic.ok) {
      expect(critic.value.family.kind).toBe('open_weight');
      expect(critic.value.family.familyId).not.toBe(carbonFamily.familyId);
    }
  });

  it('refuses a same-family critic when other families exist but none qualify', () => {
    const critic = selectCrossFamilyCritic(carbonFamily, context([carbon, opus]));
    expect(critic.ok && critic.value.family.familyId).toBe('opus');
    const none = selectCrossFamilyCritic(smallLocal, context([carbon, l2Small]));
    expect(none.ok && none.value.family.familyId).toBe('carbon');
  });
});

const ARSENAL_CATEGORIES: Readonly<Record<string, string>> = {
  'agent-empathy-prompt-fixer': 'Fixer',
  communicator: 'Communicator',
  'interview-copilot': 'Teacher/Rubber-Duck',
  'refute-debate-agent': 'Debater/Refuter',
  'roadmap-dependency-mapper': 'Synthesizer/Curator',
  'rubber-duck-coach': 'Teacher/Rubber-Duck',
  'skill-opportunity-finder': 'Automator',
  'ticket-summary-pr-commenter': 'Communicator',
};

describe('core pack built-in arsenal packages', () => {
  async function arsenalNames(): Promise<string[]> {
    const entries = await readdir(PACKAGES_DIR, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() && entry.name in ARSENAL_CATEGORIES)
      .map((entry) => entry.name)
      .sort();
  }

  it('ships the eight arsenal packages', async () => {
    expect(await arsenalNames()).toEqual(Object.keys(ARSENAL_CATEGORIES).sort());
  });

  it('loads each arsenal package from its version 2 manifest', async () => {
    for (const name of await arsenalNames()) {
      const prepared = await reader.prepareImport(ctx, {
        kind: 'folder',
        path: path.join(PACKAGES_DIR, name),
      });
      expect(prepared.ok, name).toBe(true);
      if (!prepared.ok) {
        continue;
      }
      const manifest = prepared.value.manifest;
      expect(prepared.value.format, name).toBe('ambrosio-package');
      expect(prepared.value.upgradedManifest, name).toBeUndefined();
      expect(manifest?.key, name).toBe(`core/${name}`);
      expect(manifest?.category, name).toBe(ARSENAL_CATEGORIES[name]);
      expect(manifest?.license, name).toBe('Apache-2.0');
      expect(manifest?.writingStandard, name).toBe('ASD-STE100');
      expect(manifest?.spec.tools.network, name).toBe(false);
      expect(manifest?.spec.instructions, name).toBe('SKILL.md');
      expect(manifest?.installScript, name).toBeUndefined();
    }
  });

  it('declares the sidecar contract on the interview copilot only', async () => {
    for (const name of await arsenalNames()) {
      const prepared = await reader.prepareImport(ctx, {
        kind: 'folder',
        path: path.join(PACKAGES_DIR, name),
      });
      const manifest = prepared.ok ? prepared.value.manifest : undefined;
      if (name === 'interview-copilot') {
        expect(manifest?.storageScope).toBe('external_sidecar');
        expect(manifest?.brainIngest).toBe('lessons_only');
        expect(manifest?.sidecar?.encryption).toBe('age-keychain');
        expect(manifest?.preferredModelRole).toBe('local_jev');
      } else {
        expect(manifest?.storageScope, name).not.toBe('external_sidecar');
        expect(manifest?.sidecar, name).toBeUndefined();
      }
    }
  });

  it('writes every arsenal SKILL.md with the six headings and passes the ASD-STE100 lint', async () => {
    for (const name of await arsenalNames()) {
      const text = await readFile(path.join(PACKAGES_DIR, name, 'SKILL.md'), 'utf8');
      expect(text, name).toMatch(new RegExp(`^---\\nname: ${name}\\n`));
      for (const heading of REQUIRED_HEADINGS) {
        expect(text, `${name} ${heading}`).toContain(`\n${heading}\n`);
      }
      const result = ste100OutputLint({ text: skillBody(text), outputKind: 'spec_section' });
      expect(
        result.violations.filter((violation) => violation.kind !== 'passive_voice'),
        name,
      ).toEqual([]);
    }
  });

  it('keeps the witty flavour as a tone-only overlay of the debate package', async () => {
    const text = await readFile(
      path.join(PACKAGES_DIR, 'refute-debate-agent/flavours/witty-sparring.yaml'),
      'utf8',
    );
    const parsed = parseSafeYaml(text);
    expect(parsed.ok).toBe(true);
    const overlay = parsed.ok ? parsed.value : {};
    expect(Value.Check(PackageFlavourOverlaySchema, overlay)).toBe(true);
    expect(Object.keys(overlay as object).sort()).toEqual(
      ['apiVersion', 'basePackage', 'key', 'kind', 'promptOverlay', 'tone'].sort(),
    );
    expect((overlay as { tone: string }).tone).toBe('witty');
  });

  it('reports no static scan findings for each arsenal package under its own manifest', async () => {
    for (const name of await arsenalNames()) {
      const prepared = await reader.prepareImport(ctx, {
        kind: 'folder',
        path: path.join(PACKAGES_DIR, name),
      });
      const manifest = prepared.ok ? prepared.value.manifest : undefined;
      expect(manifest, name).toBeDefined();
      if (manifest === undefined) {
        continue;
      }
      const root = path.join(PACKAGES_DIR, name);
      const tree: Record<string, { content: string }> = {};
      for (const file of await walk(root)) {
        tree[path.relative(root, file).split(path.sep).join('/')] = {
          content: await readFile(file, 'utf8'),
        };
      }
      const report = await scanTier1(tree, {
        requiredPorts: manifest.requiredPorts,
        storageScope: manifest.storageScope,
      });
      expect(report.ok, name).toBe(true);
      if (report.ok) {
        expect(report.value.findings, name).toEqual([]);
        expect(report.value.status, name).toBe('passed');
      }
    }
  });

  it('keeps every arsenal skill within the size budget and free of near duplicates', async () => {
    const installed: { key: string; body: string }[] = [];
    for (const name of await arsenalNames()) {
      const text = await readFile(path.join(PACKAGES_DIR, name, 'SKILL.md'), 'utf8');
      installed.push({ key: name, body: skillBody(text) });
    }
    for (const candidate of installed) {
      const report = await evaluateTier2({
        key: candidate.key,
        instructions: candidate.body,
        installed,
      });
      expect(report.ok, candidate.key).toBe(true);
      if (report.ok) {
        expect(report.value.status, candidate.key).toBe('passed');
        expect(report.value.proposal, candidate.key).toBeNull();
      }
    }
  });
});

describe('open-source starter pack', () => {
  it('declares a valid public pack manifest that lists its contents', async () => {
    const parsed = parseSafeYaml(await readFile(path.join(OSS_STARTER, 'pack-v2.yaml'), 'utf8'));
    expect(parsed.ok).toBe(true);
    const manifest = parsed.ok ? parsed.value : {};
    expect(Value.Check(PackManifest, manifest)).toBe(true);
    const typed = manifest as PackManifest;
    expect(typed.metadata.id).toBe('oss-starter');
    expect(typed.metadata.visibility).toBe('public');
    expect(typed.spec.requires.ambrosio).toBe('>=2.0.0');
    for (const entry of typed.spec.contents) {
      const entries = await readdir(OSS_STARTER);
      expect(entries, entry).toContain(entry);
    }
  });

  it('defaults to local markdown tickets, opencode and an Ollama profile by family only', async () => {
    const parsed = parseSafeYaml(await readFile(path.join(OSS_STARTER, 'starter.yaml'), 'utf8'));
    expect(parsed.ok).toBe(true);
    const starter = (parsed.ok ? parsed.value : {}) as {
      license: string;
      tickets: { defaultProvider: string; optionalProviders: string[] };
      harness: { default: string };
      localModels: { runtime: string; profiles: Record<string, unknown>[] };
    };
    expect(starter.license).toBe('Apache-2.0');
    expect(starter.tickets.defaultProvider).toBe('local_md');
    expect(starter.tickets.optionalProviders).toEqual(['github-issues', 'linear', 'trello']);
    expect(starter.harness.default).toBe('opencode');
    expect(starter.localModels.runtime).toBe('ollama');
    for (const profile of starter.localModels.profiles) {
      expect(Object.keys(profile)).toEqual(['family']);
    }
  });

  it('ships a locked tier one brainlift with human-authored sections', async () => {
    const text = await readFile(
      path.join(OSS_STARTER, 'brainlifts/clean-architecture-t1.md'),
      'utf8',
    );
    const head = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? '';
    const parsed = parseSafeYaml(head);
    expect(parsed.ok).toBe(true);
    const meta = (parsed.ok ? parsed.value : {}) as Record<string, unknown>;
    expect(meta['tier']).toBe('T1');
    expect(meta['locked']).toBe(true);
    expect(meta['classification']).toBe('public');
    expect(meta['owner']).toEqual({ kind: 'human' });
    for (const heading of ['## Facts', '## Insights', '## Points of view']) {
      expect(text).toContain(`\n${heading}\n`);
    }
  });

  it('round-trips the study book through the book compiler', async () => {
    const text = await readFile(
      path.join(OSS_STARTER, 'books/distributed-systems-study-book.md'),
      'utf8',
    );
    const parsed = parseMarkdownToBook(text);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    expect(verifyBookRoundTrip(parsed.value).ok).toBe(true);
    expect(compileBookToMarkdown(parsed.value)).toBe(text);
  });

  it('contains no ticket vendor tracker names and its configuration passes the static scan', async () => {
    const tree: Record<string, { content: string }> = {};
    for (const file of await walk(OSS_STARTER)) {
      const relative = path.relative(OSS_STARTER, file);
      const text = await readFile(file, 'utf8');
      const tokens = new Set([...identifierTokens(relative), ...identifierTokens(text)]);
      for (const forbidden of FORBIDDEN_TRACKER_TOKENS) {
        expect(tokens.has(forbidden), `${relative} ${forbidden}`).toBe(false);
      }
      tree[relative.split(path.sep).join('/')] = { content: text };
    }
    expect(Object.keys(tree).sort()).toEqual([
      'books/distributed-systems-study-book.md',
      'brainlifts/clean-architecture-t1.md',
      'pack-v2.yaml',
      'starter.yaml',
    ]);
    const report = await scanTier1(tree, { requiredPorts: [], storageScope: 'brain' });
    expect(report.ok).toBe(true);
    if (report.ok) {
      expect(report.value.status).toBe('passed');
      expect(
        report.value.findings.filter(
          (finding) => finding.severity !== 'low' || finding.ruleId !== 'undeclared-network/04',
        ),
      ).toEqual([]);
    }
  });

  it('writes the brainlift body and the study book prose without ASD-STE100 blocking violations', async () => {
    const brainlift = skillBody(
      await readFile(path.join(OSS_STARTER, 'brainlifts/clean-architecture-t1.md'), 'utf8'),
    );
    const book = await readFile(
      path.join(OSS_STARTER, 'books/distributed-systems-study-book.md'),
      'utf8',
    );
    for (const [name, text] of [
      ['brainlift', brainlift],
      ['book', book],
    ] as const) {
      const result = ste100OutputLint({ text, outputKind: 'agent_turn' });
      expect(
        // Passive voice is advisory; starter prose states general facts, so citations are not required.
        result.violations.filter(
          (violation) =>
            violation.kind !== 'passive_voice' && violation.kind !== 'missing_citation',
        ),
        name,
      ).toEqual([]);
    }
  });
});
