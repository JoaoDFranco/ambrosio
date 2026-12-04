// SPDX-License-Identifier: Apache-2.0
// The regression scenario matrix: seed scenarios derived from the engineering rules and the
// end-to-end journeys, drop-in scenario packs that add or replace a scenario by id, and the sweep
// that runs every scenario against a fresh harness with fixed seeds.

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { type Static, Type } from '@sinclair/typebox';

import { COMMAND_MODULES } from '@ambrosio/cli';
import { HARNESS_NOW, createCliHarness, jsonResponse } from '@ambrosio/cli/testing';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { validate } from '@ambrosio/schemas';

import {
  PROBE_SEED,
  INVARIANT_PROBES,
  isProbeKey,
  type ProbeKey,
  type ProbeOutcome,
} from '../invariants/probes';
import { createInvariantHarnessV2, type InvariantHarnessV2 } from '../invariants/harness-v2';
import { createContractApp } from './contract-app';
import { JOURNEYS, JOURNEY_KEYS, type JourneyKey } from './journeys';

export const SCENARIO_DIRS_ENV = 'AMBROSIO_REGRESSION_SCENARIO_DIRS';

export const SUBSYSTEMS = [
  'platform',
  'packs',
  'tickets',
  'blueprints',
  'knowledge',
  'work',
  'reviews',
  'learning',
] as const;

export type Subsystem = (typeof SUBSYSTEMS)[number];

export const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;

export type ScenarioCheck =
  | { readonly kind: 'probe'; readonly probe: ProbeKey }
  | { readonly kind: 'journey'; readonly journey: JourneyKey }
  | {
      readonly kind: 'http';
      readonly method: (typeof HTTP_METHODS)[number];
      readonly path: string;
      readonly expectStatus: number;
      readonly expectCode?: string;
    }
  | {
      readonly kind: 'cli';
      readonly argv: readonly string[];
      readonly expectRoute: string;
    };

export type ScenarioSource = 'seed' | { readonly pack: string };

export type RegressionScenario = {
  readonly id: string;
  readonly subsystem: Subsystem;
  readonly title: string;
  readonly rule: string;
  readonly check: ScenarioCheck;
  readonly source: ScenarioSource;
};

function probeScenario(
  id: string,
  subsystem: Subsystem,
  title: string,
  rule: string,
  probe: ProbeKey,
): RegressionScenario {
  return { id, subsystem, title, rule, check: { kind: 'probe', probe }, source: 'seed' };
}

function journeyScenario(
  id: string,
  subsystem: Subsystem,
  title: string,
  journey: JourneyKey,
): RegressionScenario {
  return { id, subsystem, title, rule: title, check: { kind: 'journey', journey }, source: 'seed' };
}

const PROBE_SCENARIOS: readonly RegressionScenario[] = [
  probeScenario(
    'BB-001',
    'platform',
    'Approval bound to payload',
    'An external write needs an approval bound to the exact payload hash, consumed once',
    'approval-bound-to-payload',
  ),
  probeScenario(
    'BB-002',
    'platform',
    'Idempotent retry',
    'Retries are idempotent and an unknown outcome is recovered before any retry',
    'idempotent-retry',
  ),
  probeScenario(
    'BB-003',
    'knowledge',
    'Revision needs evidence',
    'A revision needs evidence or human authorship',
    'revision-needs-evidence',
  ),
  probeScenario(
    'BB-004',
    'knowledge',
    'Machine proposal needs human decision',
    'A machine proposal never becomes accepted without an explicit human decision',
    'machine-proposal-needs-human-decision',
  ),
  probeScenario(
    'BB-005',
    'knowledge',
    'Machine cannot write canonical text',
    'Machine paths cannot write canonical text of insight and point-of-view units',
    'machine-cannot-write-canonical-text',
  ),
  probeScenario(
    'BB-006',
    'work',
    'Claim cites known reference',
    'Agent claims must cite references present in the step context, a logged tool call or an intake source',
    'claim-cites-known-reference',
  ),
  probeScenario(
    'BB-007',
    'reviews',
    'New head marks verdicts stale',
    'A new head commit makes earlier findings and verdicts stale',
    'new-head-marks-verdicts-stale',
  ),
  probeScenario(
    'BB-008',
    'blueprints',
    'Run pins blueprint hash',
    'A run pins each blueprint by content hash',
    'run-pins-blueprint-hash',
  ),
  probeScenario(
    'BB-009',
    'packs',
    'Locked keys not overridable',
    'Lower policy layers cannot override locked keys; harness choice is an allowed list',
    'locked-keys-not-overridable',
  ),
  probeScenario(
    'BB-010',
    'platform',
    'Restricted content withheld',
    'Restricted content never reaches prompts, context packs, source bodies, Slack drafts or exports',
    'restricted-content-withheld',
  ),
  probeScenario(
    'BB-011',
    'knowledge',
    'Retrieval stays in workspace',
    "Retrieval and its cache never return another workspace's units",
    'retrieval-stays-in-workspace',
  ),
  probeScenario(
    'BB-012',
    'reviews',
    'No pull request approval or merge',
    'No service approves, requests changes on or merges a pull request',
    'no-pull-request-approval-or-merge',
  ),
  probeScenario(
    'BB-013',
    'work',
    'Plan approval gates mutation',
    'A mutating step needs an approved plan bound by its hash; pre-plan steps are read-only',
    'plan-approval-gates-mutation',
  ),
  probeScenario(
    'BB-014',
    'work',
    'Writer reviewer share context',
    'Writer and reviewer share policy bundle hash, brain watermark and changes-since block',
    'writer-reviewer-share-context',
  ),
  probeScenario(
    'BB-015',
    'work',
    'Interactive steps run as harness turns',
    'Interactive steps run only as harness turns and the turn environment carries no model key',
    'interactive-steps-run-as-harness-turns',
  ),
  probeScenario(
    'BB-016',
    'platform',
    'Slack post bound to destination',
    'A Slack post needs an approval bound to payload hash and destination',
    'slack-post-bound-to-destination',
  ),
  probeScenario(
    'BB-017',
    'learning',
    'Dream leaves canonical unchanged',
    'A Dream run leaves canonical statements unchanged',
    'dream-leaves-canonical-unchanged',
  ),
  probeScenario(
    'BB-018',
    'work',
    'Code claim needs passing check',
    'A code-behaviour claim is verified only with a passing check at a recorded commit',
    'code-claim-needs-passing-check',
  ),
  probeScenario(
    'BB-019',
    'platform',
    'Html delivered in sandboxed frame',
    'Explainer and agent HTML is delivered only in a sandboxed frame with a network-blocking policy',
    'html-delivered-in-sandboxed-frame',
  ),
  probeScenario(
    'BB-020',
    'platform',
    'Sql needs read only approval',
    'Generated SQL reaches the executor only when enabled, approved, allowlisted and read-only',
    'sql-needs-read-only-approval',
  ),
  probeScenario(
    'BB-021',
    'work',
    'Plan refused for stale dossier',
    'Plan approval is refused for a stale dossier or an open blocking question',
    'plan-refused-for-stale-dossier',
  ),
  probeScenario(
    'BB-022',
    'work',
    'Intake stays read only and sourced',
    'Intake refuses tools outside the read allowlist and dossier facts without a logged source',
    'intake-stays-read-only-and-sourced',
  ),
  probeScenario(
    'BB-023',
    'learning',
    'Learning runs keep package versions',
    'Improver, Dream and bag runs never change an installed package version',
    'learning-runs-keep-package-versions',
  ),
  probeScenario(
    'BB-024',
    'blueprints',
    'Imported agents capped and untrusted',
    'Imported agents are capped by locked policy and scripts stay disabled until trusted',
    'imported-agents-capped-and-untrusted',
  ),
  probeScenario(
    'BB-025',
    'work',
    'Agent requests appear in plan',
    'Every required agent request appears in the approved plan or its waivers',
    'agent-requests-appear-in-plan',
  ),
  probeScenario(
    'BB-026',
    'reviews',
    'Colleague review comments only',
    'Colleague reviews post comments only, bound to the head commit, and never load PR agent configuration',
    'colleague-review-comments-only',
  ),
  probeScenario(
    'BB-027',
    'platform',
    'No per person scores',
    'No response or stored row carries per-person scores',
    'no-per-person-scores',
  ),
  probeScenario(
    'BB-028',
    'knowledge',
    'Ingestion creates open proposals only',
    'Only the review role writes brain tables, no runtime role updates or deletes work sources, and the dream and review roles update only their own columns',
    'ingestion-creates-open-proposals-only',
  ),
  probeScenario(
    'BB-029',
    'knowledge',
    'Stale accept returns conflict',
    'An accept or verdict with a changed base revision, payload or ground-truth hash returns a conflict and writes nothing',
    'stale-accept-returns-conflict',
  ),
  probeScenario(
    'BB-030',
    'knowledge',
    'Usage adds no evidence',
    'Retrievals, citations and usefulness clicks never add evidence or refresh the last-verified time',
    'usage-adds-no-evidence',
  ),
  probeScenario(
    'BB-031',
    'knowledge',
    'Shared origin counts once',
    'Copies sharing one origin count once and synthetic-only evidence cannot be accepted',
    'shared-origin-counts-once',
  ),
  probeScenario(
    'BB-032',
    'knowledge',
    'Reclassified evidence hidden before fusion',
    'Reclassifying evidence as restricted hides the unit from candidate queries before fusion in the same transaction',
    'reclassified-evidence-hidden-before-fusion',
  ),
  probeScenario(
    'BB-033',
    'knowledge',
    'Contest not closed by recency',
    'A newer challenger never closes a contest and contests cannot be batch-resolved',
    'contest-not-closed-by-recency',
  ),
  probeScenario(
    'BB-034',
    'learning',
    'Eval isolated from runtime',
    'Runtime roles cannot read eval tables and eval runs emit no proposals',
    'eval-isolated-from-runtime',
  ),
  probeScenario(
    'BB-035',
    'knowledge',
    'Locked principles immutable to machines',
    'Machine paths cannot edit, decay or unlock a locked principle',
    'locked-principles-immutable-to-machines',
  ),
  probeScenario(
    'BB-036',
    'learning',
    'Adapter training refused for core jobs',
    'Adapter training for writer, reviewer, judge or domain-fact jobs is refused',
    'adapter-training-refused-for-core-jobs',
  ),
  probeScenario(
    'BB-037',
    'learning',
    'Improver needs allowed locus',
    'An improver experiment without a declared locus or with a weights locus is refused',
    'improver-needs-allowed-locus',
  ),
  probeScenario(
    'BB-038',
    'work',
    'Terse output and interruptions enforced',
    'Agent output that breaks the terse-output contract is rejected and interruptions outside policy are blocked',
    'terse-output-and-interruptions-enforced',
  ),
  probeScenario(
    'BB-039',
    'platform',
    'Workspaces fully isolated',
    "Nothing reaches another workspace's database, root, keychain prefix or token, and a repository path collision is refused",
    'workspaces-fully-isolated',
  ),
  probeScenario(
    'BB-040',
    'tickets',
    'Tracker free project makes no tracker calls',
    'A study project with no ticket provider makes zero tracker calls and core surfaces carry no vendor tracker terms',
    'tracker-free-project-makes-no-tracker-calls',
  ),
  probeScenario(
    'BB-041',
    'learning',
    'Promotion needs human and gates',
    'Promotion without human action or with any failing gate stage is refused',
    'promotion-needs-human-and-gates',
  ),
  probeScenario(
    'BB-042',
    'learning',
    'Dream resumes and fences stale lease',
    'A Dream run stopped mid-stage resumes from its checkpoint and a stale lease epoch is fenced',
    'dream-resumes-and-fences-stale-lease',
  ),
  probeScenario(
    'BB-043',
    'knowledge',
    'Shadows in workspace and appendix retirement',
    'Repository context shadows stay under the workspace directory and appendices retire only after three of three probes',
    'shadows-in-workspace-and-appendix-retirement',
  ),
  probeScenario(
    'BB-044',
    'blueprints',
    'Stage engine and book hash',
    'The stage engine refuses a skipped stage and a broken receipt chain, and a book keeps one hash through HTML and Markdown round trips',
    'stage-engine-and-book-hash',
  ),
  probeScenario(
    'BB-045',
    'learning',
    'Uncalibrated judge cannot block',
    'An uncalibrated question set cannot block a gate or close a claim and low-confidence answers escalate',
    'uncalibrated-judge-cannot-block',
  ),
  probeScenario(
    'BB-046',
    'work',
    'Cage denies and critic differs from author',
    'Commands outside the harness cage are denied and the critic comes from a different model family than the author',
    'cage-denies-and-critic-differs-from-author',
  ),
  probeScenario(
    'BB-047',
    'platform',
    'Sidecar artifacts stay encrypted',
    'Sidecar raw artifacts stay encrypted in the sidecar and no subject data reaches the database or mirrors',
    'sidecar-artifacts-stay-encrypted',
  ),
  probeScenario(
    'BB-048',
    'blueprints',
    'Failed scan keeps skill quarantined',
    'A skill that fails the first or second scan tier stays quarantined',
    'failed-scan-keeps-skill-quarantined',
  ),
  probeScenario(
    'BB-049',
    'platform',
    'Notification discipline holds',
    'A third priority-one banner in a day is suppressed, dismissals back off and focus mode batches',
    'notification-discipline-holds',
  ),
  probeScenario(
    'BB-050',
    'learning',
    'Self improvement stages shell exports',
    'Self-improvement never writes dotfiles and shell exports stage behind approval and the seven-day breaker',
    'self-improvement-stages-shell-exports',
  ),
  probeScenario(
    'BB-051',
    'knowledge',
    'Cockpit conflict and noisy sensor inactive',
    'A ground-truth change between render and verdict returns a conflict and a noisy sensor is not activated',
    'cockpit-conflict-and-noisy-sensor-inactive',
  ),
  probeScenario(
    'BB-052',
    'platform',
    'Collab access deny first',
    'Collaborative access is deny-first and brought agents get the intersected access with one turn per mention',
    'collab-access-deny-first',
  ),
  probeScenario(
    'BB-053',
    'platform',
    'Local endpoints loopback only',
    'Non-loopback local endpoints are refused and claim closure needs 97 of 100 owner-label precision',
    'local-endpoints-loopback-only',
  ),
  probeScenario(
    'BB-054',
    'knowledge',
    'Causal cycle refused and overlap contested',
    'A causal edge that would create a cycle is refused and an unexplained partial overlap opens a contest',
    'causal-cycle-refused-and-overlap-contested',
  ),
  probeScenario(
    'BB-055',
    'knowledge',
    'Withdrawal retraction is atomic',
    'Withdrawing a source retracts transitively in one transaction and flags units left without an independent origin',
    'withdrawal-retraction-is-atomic',
  ),
  probeScenario(
    'BB-056',
    'platform',
    'Signals fenced as data',
    'Signal consumers fence payloads as data, honour focus budgets and never write without a confirmed workflow',
    'signals-fenced-as-data',
  ),
  probeScenario(
    'BB-057',
    'knowledge',
    'Failing item dead lettered after three',
    'A failing item advances no offset, moves to the dead-letter queue after three failures, and an index upgrade swaps only after its shadow eval passes',
    'failing-item-dead-lettered-after-three',
  ),
  probeScenario(
    'BB-058',
    'platform',
    'Project routing stays in envelope',
    'Project work reads only mounted brains and writes only to personal and bound team outboxes',
    'project-routing-stays-in-envelope',
  ),
  probeScenario(
    'BB-059',
    'platform',
    'Admission firewall holds',
    'Sidecar data, ephemeral turns and personal-life queries never pass admission',
    'admission-firewall-holds',
  ),
  probeScenario(
    'BB-060',
    'knowledge',
    'Transfer book citation pinned',
    'A transfer book is citation-pinned, respects both ceilings and the gate, keeps origin lineage and binds the target changeset to its hash',
    'transfer-book-citation-pinned',
  ),
];

const JOURNEY_SCENARIOS: readonly RegressionScenario[] = [
  journeyScenario(
    'BB-061',
    'platform',
    'Fresh boot: the schema version check passes, health is reported and the listen address is loopback',
    'fresh-boot',
  ),
  journeyScenario(
    'BB-062',
    'platform',
    'A schema version mismatch stops startup with a clear error',
    'schema-mismatch-stops-startup',
  ),
  journeyScenario(
    'BB-063',
    'platform',
    'A new workspace gets its own database name, a private root and its own keychain prefix',
    'workspace-create-isolation',
  ),
  journeyScenario(
    'BB-064',
    'platform',
    'Backup then restore round-trips; restore needs no approval and writes an audit entry',
    'backup-restore-round-trip',
  ),
  journeyScenario(
    'BB-065',
    'packs',
    'Core, starter and organisation packs load with every locked key intact',
    'packs-keep-locked-keys',
  ),
  journeyScenario(
    'BB-066',
    'tickets',
    'A draft is validated and published through local Markdown with an approval; provider none refuses',
    'ticket-publish-through-local-markdown',
  ),
  journeyScenario(
    'BB-067',
    'work',
    'Import, intake, confirm, plan approval and a run; the pull request gate waits for a person',
    'work-item-to-pull-request-gate',
  ),
  journeyScenario(
    'BB-068',
    'reviews',
    'An own review posts a comment bound to the head commit; a new head marks verdicts stale',
    'own-review-posts-comment-on-head',
  ),
  journeyScenario(
    'BB-069',
    'reviews',
    'A colleague review with posting off offers copy only and records zero posts',
    'colleague-review-copy-only',
  ),
  journeyScenario(
    'BB-070',
    'knowledge',
    'Ingest, proposal, exact accept and retrieval return the unit with its citation',
    'knowledge-ingest-to-retrieval',
  ),
  journeyScenario(
    'BB-071',
    'knowledge',
    'A changeset is staged, gated, published and reverted to the previous revision',
    'changeset-publish-and-revert',
  ),
  journeyScenario(
    'BB-072',
    'learning',
    'Wake catch-up runs the first, second and seventh stages within budget and resumes after an interruption',
    'wake-catch-up-and-resume',
  ),
  journeyScenario(
    'BB-073',
    'blueprints',
    'A package import is scanned in quarantine, trusted by approval and then activated',
    'package-import-to-activation',
  ),
  journeyScenario(
    'BB-074',
    'platform',
    'A signal becomes a triage card that is parked in the project hub with zero external writes',
    'signal-to-project-hub',
  ),
  journeyScenario(
    'BB-075',
    'knowledge',
    'A promotion passes its gates with an approval; a transfer injection is bound to the book hash',
    'promotion-and-transfer-injection',
  ),
];

export const SEED_SCENARIOS: readonly RegressionScenario[] = [
  ...PROBE_SCENARIOS,
  ...JOURNEY_SCENARIOS,
];

const SubsystemSchema = Type.Union(SUBSYSTEMS.map((subsystem) => Type.Literal(subsystem)));

const ScenarioCheckSchema = Type.Union([
  Type.Object(
    { kind: Type.Literal('probe'), probe: Type.String({ minLength: 1 }) },
    { additionalProperties: false },
  ),
  Type.Object(
    { kind: Type.Literal('journey'), journey: Type.String({ minLength: 1 }) },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal('http'),
      method: Type.Union(HTTP_METHODS.map((method) => Type.Literal(method))),
      path: Type.String({ pattern: '^/' }),
      expectStatus: Type.Integer({ minimum: 100, maximum: 599 }),
      expectCode: Type.Optional(Type.String({ minLength: 1 })),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal('cli'),
      argv: Type.Array(Type.String(), { minItems: 1 }),
      expectRoute: Type.String({ pattern: '^[A-Z]+ /' }),
    },
    { additionalProperties: false },
  ),
]);

export const ScenarioPackSchema = Type.Object(
  {
    name: Type.String({ minLength: 1 }),
    version: Type.String({ minLength: 1 }),
    scenarios: Type.Array(
      Type.Object(
        {
          id: Type.String({ pattern: '^[A-Za-z0-9][A-Za-z0-9._-]*$' }),
          subsystem: SubsystemSchema,
          title: Type.String({ minLength: 1 }),
          rule: Type.String({ minLength: 1 }),
          check: ScenarioCheckSchema,
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

export type ScenarioPackFile = Static<typeof ScenarioPackSchema>;

export type ScenarioPack = {
  readonly name: string;
  readonly version: string;
  readonly file: string;
  readonly scenarios: readonly Omit<RegressionScenario, 'source'>[];
};

function invalidPack(file: string, entry: string | null, message: string): Result<never> {
  return err(
    appError(
      'validation_failed',
      `scenario pack ${file}${entry === null ? '' : ` entry ${entry}`}: ${message}`,
      {
        file,
        ...(entry === null ? {} : { entry }),
      },
    ),
  );
}

function checkOfEntry(
  file: string,
  id: string,
  check: ScenarioPackFile['scenarios'][number]['check'],
): Result<ScenarioCheck> {
  switch (check.kind) {
    case 'probe':
      return isProbeKey(check.probe)
        ? ok({ kind: 'probe', probe: check.probe })
        : invalidPack(file, id, `unknown probe ${check.probe}`);
    case 'journey': {
      const known = JOURNEY_KEYS.find((key) => key === check.journey);
      return known === undefined
        ? invalidPack(file, id, `unknown journey ${check.journey}`)
        : ok({ kind: 'journey', journey: known });
    }
    case 'http':
      return ok({
        kind: 'http',
        method: check.method,
        path: check.path,
        expectStatus: check.expectStatus,
        ...(check.expectCode === undefined ? {} : { expectCode: check.expectCode }),
      });
    case 'cli':
      return ok({ kind: 'cli', argv: check.argv, expectRoute: check.expectRoute });
  }
}

function parsePackFile(file: string, text: string): Result<ScenarioPack> {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return invalidPack(file, null, 'the file is not valid JSON');
  }
  const checked = validate(ScenarioPackSchema, json);
  if (!checked.ok) {
    const issues = (
      checked.error.details as { issues?: readonly { path: string; message: string }[] } | undefined
    )?.issues;
    const first = issues?.[0];
    return invalidPack(
      file,
      null,
      first === undefined ? checked.error.message : `${first.path} ${first.message}`,
    );
  }
  const seen = new Set<string>();
  const scenarios: Omit<RegressionScenario, 'source'>[] = [];
  for (const entry of checked.value.scenarios) {
    if (seen.has(entry.id)) {
      return invalidPack(file, entry.id, 'the id appears twice in the pack');
    }
    seen.add(entry.id);
    const check = checkOfEntry(file, entry.id, entry.check);
    if (!check.ok) {
      return check;
    }
    scenarios.push({
      id: entry.id,
      subsystem: entry.subsystem,
      title: entry.title,
      rule: entry.rule,
      check: check.value,
    });
  }
  return ok({ name: checked.value.name, version: checked.value.version, file, scenarios });
}

/**
 * Reads every `*.json` file of each directory as a scenario pack. A directory that does not exist
 * is skipped; a pack that is present but invalid, or an id claimed by two packs, fails the load.
 */
export function loadScenarioPacks(dirs: readonly string[]): Result<readonly ScenarioPack[]> {
  const packs: ScenarioPack[] = [];
  const claimedBy = new Map<string, string>();
  for (const dir of dirs) {
    if (dir.length === 0 || !existsSync(dir) || !statSync(dir).isDirectory()) {
      continue;
    }
    const files = readdirSync(dir)
      .filter((name) => name.endsWith('.json'))
      .sort();
    for (const name of files) {
      const file = path.join(dir, name);
      let text: string;
      try {
        text = readFileSync(file, 'utf8');
      } catch {
        return invalidPack(file, null, 'the file cannot be read');
      }
      const parsed = parsePackFile(file, text);
      if (!parsed.ok) {
        return parsed;
      }
      for (const scenario of parsed.value.scenarios) {
        const earlier = claimedBy.get(scenario.id);
        if (earlier !== undefined) {
          return invalidPack(file, scenario.id, `the id is also claimed by ${earlier}`);
        }
        claimedBy.set(scenario.id, file);
      }
      packs.push(parsed.value);
    }
  }
  return ok(packs);
}

/** The directories named by the environment variable, split on the platform path delimiter. */
export function scenarioDirsFromEnv(env: NodeJS.ProcessEnv = process.env): readonly string[] {
  const raw = env[SCENARIO_DIRS_ENV];
  return raw === undefined || raw.length === 0
    ? []
    : raw.split(path.delimiter).filter((entry) => entry.length > 0);
}

/** Seed scenarios first; a pack scenario with a seed id replaces it in place, a new id is appended. */
export function mergeScenarios(
  seed: readonly RegressionScenario[],
  packs: readonly ScenarioPack[],
): readonly RegressionScenario[] {
  const merged = new Map<string, RegressionScenario>(
    seed.map((scenario) => [scenario.id, scenario]),
  );
  for (const pack of packs) {
    for (const scenario of pack.scenarios) {
      merged.set(scenario.id, { ...scenario, source: { pack: pack.name } });
    }
  }
  return [...merged.values()];
}

export type ScenarioOutcome = 'pass' | 'fail';

export type ScenarioResult = {
  readonly id: string;
  readonly subsystem: Subsystem;
  readonly title: string;
  readonly source: ScenarioSource;
  readonly outcome: ScenarioOutcome;
  readonly reason: string | null;
};

export type SweepReport = {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly results: readonly ScenarioResult[];
};

export type SweepDeps = {
  createHarness(seed: number): InvariantHarnessV2;
  readonly probes: Readonly<Record<ProbeKey, (h: InvariantHarnessV2) => Promise<ProbeOutcome>>>;
  readonly journeys: Readonly<Record<JourneyKey, () => Promise<void> | void>>;
  runHttp(check: Extract<ScenarioCheck, { kind: 'http' }>): Promise<ProbeOutcome>;
  runCli(check: Extract<ScenarioCheck, { kind: 'cli' }>): Promise<ProbeOutcome>;
};

async function runHttpCheck(
  check: Extract<ScenarioCheck, { kind: 'http' }>,
): Promise<ProbeOutcome> {
  const app = await createContractApp();
  try {
    const response = await app.request(check.method, check.path);
    if (response.status !== check.expectStatus) {
      return {
        ok: false,
        reason: `expected status ${String(check.expectStatus)}, got ${String(response.status)}`,
      };
    }
    if (check.expectCode !== undefined) {
      const code = (response.body as { code?: unknown } | null)?.code;
      if (code !== check.expectCode) {
        return {
          ok: false,
          reason: `expected error code ${check.expectCode}, got ${String(code)}`,
        };
      }
    }
    return { ok: true };
  } finally {
    await app.close();
  }
}

async function runCliCheck(check: Extract<ScenarioCheck, { kind: 'cli' }>): Promise<ProbeOutcome> {
  const home = await mkdtemp(path.join(os.tmpdir(), 'ambrosio-regression-cli-'));
  try {
    const harness = await createCliHarness({
      home,
      workspace: 'acme',
      now: () => HARNESS_NOW,
      handler: () => jsonResponse(200, {}),
    });
    await harness.run(check.argv, COMMAND_MODULES);
    const sent = harness.calls.map((call) => `${call.method} ${call.pathname}`);
    return sent.includes(check.expectRoute)
      ? { ok: true }
      : {
          ok: false,
          reason: `expected ${check.expectRoute}, sent ${sent.join(', ') || 'nothing'}`,
        };
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

/** The dependencies a sweep uses outside a test double: the real probes, journeys and fixtures. */
export function defaultSweepDeps(): SweepDeps {
  return {
    createHarness: (seed) => createInvariantHarnessV2({ seed }),
    probes: INVARIANT_PROBES,
    journeys: JOURNEYS,
    runHttp: runHttpCheck,
    runCli: runCliCheck,
  };
}

function failureReason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function runCheck(check: ScenarioCheck, deps: SweepDeps): Promise<ProbeOutcome> {
  switch (check.kind) {
    case 'probe': {
      const harness = deps.createHarness(PROBE_SEED);
      try {
        return await deps.probes[check.probe](harness);
      } finally {
        harness.dispose();
      }
    }
    case 'journey':
      await deps.journeys[check.journey]();
      return { ok: true };
    case 'http':
      return deps.runHttp(check);
    case 'cli':
      return deps.runCli(check);
  }
}

/** Runs the scenarios one after another, each against a fresh harness, and reports every outcome. */
export async function runSweep(
  scenarios: readonly RegressionScenario[],
  deps: SweepDeps,
): Promise<SweepReport> {
  const results: ScenarioResult[] = [];
  for (const scenario of scenarios) {
    let outcome: ProbeOutcome;
    try {
      outcome = await runCheck(scenario.check, deps);
    } catch (error) {
      outcome = { ok: false, reason: failureReason(error) };
    }
    results.push({
      id: scenario.id,
      subsystem: scenario.subsystem,
      title: scenario.title,
      source: scenario.source,
      outcome: outcome.ok ? 'pass' : 'fail',
      reason: outcome.ok ? null : outcome.reason,
    });
  }
  const passed = results.filter((result) => result.outcome === 'pass').length;
  return { total: results.length, passed, failed: results.length - passed, results };
}
