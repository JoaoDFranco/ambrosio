// SPDX-License-Identifier: Apache-2.0
// Typed settings registry and defaults.

import { Type, type Static, type TLiteral, type TSchema, type TUnion } from '@sinclair/typebox';

import { HARNESS_KINDS, HarnessKindSchema, HhMmSchema, IntakeDepthSchema } from './common';
import { TicketProviderIdSchema } from './v2/ticket-provider-schemas';

const objectOptions = { additionalProperties: false as const };

function defineSetting<S extends TSchema>(
  schema: S,
  defaultValue: Static<S>,
  description: string,
): { readonly schema: S; readonly default: Static<S>; readonly description: string } {
  return { schema, default: defaultValue, description };
}

function literalUnion<const V extends readonly string[]>(values: V): TUnion<TLiteral<V[number]>[]> {
  return Type.Union(values.map((value) => Type.Literal(value)));
}

const DREAM_EXECUTION_MODES = ['wake_catchup', 'manual', 'cloud_worker'] as const;
const JEV_MODES = ['local_openjev', 'system_one'] as const;
const HARNESS_ROUTING_POLICIES = ['benchmark_max', 'single_family', 'custom'] as const;
const LOCAL_MODEL_RUNTIMES = ['auto', 'ollama', 'mlx-lm', 'llama-cpp', 'vllm'] as const;
const GATE_QUALITY_MODES = ['shadow', 'enforce'] as const;
const SIGNAL_POLICIES = ['P0_interrupt', 'P1_banner', 'P2_queue_draft', 'P3_digest'] as const;
const VECTOR_QUANTIZATIONS = ['float32', 'halfvec', 'int8_binary_rescore'] as const;

const bagHalfLifeSchema = Type.Object(
  {
    personal: Type.Integer({ minimum: 1 }),
    team: Type.Integer({ minimum: 1 }),
    public: Type.Integer({ minimum: 1 }),
  },
  objectOptions,
);

const intakeBudgetDepthSchema = Type.Object(
  {
    minutes: Type.Integer({ minimum: 1 }),
    researchers: Type.Integer({ minimum: 1 }),
  },
  objectOptions,
);

const intakeBudgetsSchema = Type.Object(
  {
    baseline: intakeBudgetDepthSchema,
    standard: intakeBudgetDepthSchema,
    deep: intakeBudgetDepthSchema,
  },
  objectOptions,
);

export const SETTINGS = {
  'runs.maxConcurrent': defineSetting(
    Type.Integer({ minimum: 1 }),
    2,
    'Global limit on concurrent implementation runs.',
  ),
  'runs.reviewCapacityLimit': defineSetting(
    Type.Integer({ minimum: 1 }),
    3,
    'Blocks new runs while this many agent PRs await my review.',
  ),
  'runs.maxConcurrentPerRepo': defineSetting(
    Type.Integer({ minimum: 1 }),
    1,
    'Concurrent runs allowed per repository.',
  ),
  'review.roundCap': defineSetting(
    Type.Integer({ minimum: 1 }),
    3,
    'Maximum review rounds per work item.',
  ),
  'intake.importedMinimumDepth': defineSetting(
    IntakeDepthSchema,
    'deep',
    'Default intake depth for tickets not created in Ticket Studio.',
  ),
  'intake.budgets': defineSetting(
    intakeBudgetsSchema,
    {
      baseline: { minutes: 5, researchers: 1 },
      standard: { minutes: 15, researchers: 2 },
      deep: { minutes: 45, researchers: 4 },
    },
    'Starting time and researcher budgets per intake depth.',
  ),
  'intake.standardAfterDays': defineSetting(
    Type.Integer({ minimum: 1 }),
    14,
    'Days after publishing before depth escalates toward standard.',
  ),
  'intake.stalenessMinutes': defineSetting(
    Type.Integer({ minimum: 1 }),
    15,
    'Minutes between ticket re-reads while intake or run is active.',
  ),
  'intake.maxQuestionsPerRound': defineSetting(
    Type.Integer({ minimum: 1 }),
    7,
    'Maximum clarifier questions per intake round.',
  ),
  'intake.maxRounds': defineSetting(
    Type.Integer({ minimum: 1 }),
    2,
    'Maximum intake question rounds before suggesting a spike.',
  ),
  'bags.maxActivePerAgentLayer': defineSetting(
    Type.Integer({ minimum: 1 }),
    150,
    'Active bag references per agent and layer.',
  ),
  'bags.tokenBudgetPerStep': defineSetting(
    Type.Integer({ minimum: 1 }),
    1500,
    'Approximate bag token budget per run step.',
  ),
  'discovery.maxCards': defineSetting(
    Type.Integer({ minimum: 1 }),
    20,
    'Maximum agent roster cards shown to the Orchestrator.',
  ),
  'discovery.cardTokens': defineSetting(
    Type.Integer({ minimum: 1 }),
    100,
    'Approximate token size of each discovery roster card.',
  ),
  'learning.revertWindowDays': defineSetting(
    Type.Integer({ minimum: 1 }),
    7,
    'Days after merge before colleague-code learning is final.',
  ),
  'learning.maxCandidatesPerPr': defineSetting(
    Type.Integer({ minimum: 1 }),
    3,
    'Maximum learning candidates extracted from one PR.',
  ),
  'prsync.activeIntervalSec': defineSetting(
    Type.Integer({ minimum: 60, maximum: 120 }),
    90,
    'Poll interval for active PRs with CI or review in progress.',
  ),
  'prsync.idleIntervalMin': defineSetting(
    Type.Integer({ minimum: 1 }),
    15,
    'Poll interval for idle open PRs.',
  ),
  'prsync.postMergeDays': defineSetting(
    Type.Integer({ minimum: 1 }),
    7,
    'Days to follow merged PRs for deploy and sweep signals.',
  ),
  'sweep.at': defineSetting(HhMmSchema, '05:00', 'Local time for the daily code-truth sweep.'),
  'dream.reviewCapMinutes': defineSetting(
    Type.Integer({ minimum: 1 }),
    15,
    'Morning review time budget for dream proposals.',
  ),
  'outbox.dailyPostLimit': defineSetting(
    Type.Integer({ minimum: 1 }),
    10,
    'Maximum Slack outbox posts per daily digest.',
  ),
  'approvals.ttlMinutes': defineSetting(
    Type.Integer({ minimum: 1 }),
    15,
    'Approval token time-to-live in minutes.',
  ),
  'ecosystem.unusedDays': defineSetting(
    Type.Integer({ minimum: 1 }),
    30,
    'Days before unused ecosystem items are purge candidates.',
  ),
  'retrieval.maxHops': defineSetting(
    Type.Integer({ minimum: 1 }),
    2,
    'Maximum graph hops for hybrid retrieval.',
  ),
  'harness.default': defineSetting(
    HarnessKindSchema,
    'claude-code',
    'Harness a step uses when the approved plan names none.',
  ),
  'harness.allowed': defineSetting(
    Type.Array(HarnessKindSchema, { minItems: 1, uniqueItems: true }),
    [...HARNESS_KINDS],
    'Harnesses that may run language-model turns; an organisation pack may narrow the list.',
  ),
  'harnesses.routingPolicy': defineSetting(
    literalUnion(HARNESS_ROUTING_POLICIES),
    'benchmark_max',
    'How steps are spread across harness families: best benchmark per task, or one family.',
  ),
  'tickets.provider': defineSetting(
    TicketProviderIdSchema,
    'local_md',
    'Ticket provider id; the provider registry validates the value at runtime.',
  ),
  'jev.mode': defineSetting(
    literalUnion(JEV_MODES),
    'local_openjev',
    'Judge of evidence mode; system_one needs at least 100 owner labels.',
  ),
  'dream.executionModes': defineSetting(
    Type.Array(literalUnion(DREAM_EXECUTION_MODES), { uniqueItems: true }),
    ['wake_catchup', 'manual'],
    'Where the dream cycle may run: catch-up on wake, on demand, or in a cloud worker.',
  ),
  'brain.pack.maxTokens': defineSetting(
    Type.Integer({ minimum: 1 }),
    6000,
    'Token budget of one compiled context pack.',
  ),
  'brain.pack.maxUnits': defineSetting(
    Type.Integer({ minimum: 1 }),
    20,
    'Maximum knowledge units in one compiled context pack.',
  ),
  'brain.pack.coverageThreshold': defineSetting(
    Type.Number({ minimum: 0, maximum: 1 }),
    0.6,
    'Minimum share of the question a context pack must cover before it counts as sufficient.',
  ),
  'retrieval.graphHops': defineSetting(
    Type.Integer({ minimum: 0, maximum: 2 }),
    2,
    'Graph hops followed from each retrieval hit; 0 disables graph expansion.',
  ),
  'retrieval.vectorQuantization': defineSetting(
    literalUnion(VECTOR_QUANTIZATIONS),
    'float32',
    'Storage precision of embedding vectors.',
  ),
  'bags.halfLifeOutcomes': defineSetting(
    bagHalfLifeSchema,
    { personal: 8, team: 20, public: 30 },
    'Outcomes after which a bag reference loses half of its learned weight, per bag layer.',
  ),
  'bags.explorationShare': defineSetting(
    Type.Number({ minimum: 0, maximum: 0.5 }),
    0.1,
    'Share of bag slots given to references with little evidence.',
  ),
  'models.local.runtime': defineSetting(
    literalUnion(LOCAL_MODEL_RUNTIMES),
    'auto',
    'Local model runtime; auto picks the platform default after a loopback probe.',
  ),
  'gate.qualityMode': defineSetting(
    literalUnion(GATE_QUALITY_MODES),
    'shadow',
    'Regression gate mode: shadow checks safety only, enforce also blocks quality regressions.',
  ),
  'gate.netRegressionLimit': defineSetting(
    Type.Integer({ minimum: -10, maximum: -1 }),
    -2,
    'Paired net-change limit per stratum at which the quality gate blocks.',
  ),
  'gate.dailyRemoteTokens': defineSetting(
    Type.Integer({ minimum: 0 }),
    13_000_000,
    'Remote tokens all gate runs of a workspace may use per UTC day; 0 stops every remote gate call.',
  ),
  'mcp.transport': defineSetting(
    Type.Literal('stdio'),
    'stdio',
    'Transport of the read-only MCP server.',
  ),
  'signals.consumers': defineSetting(
    Type.Array(Type.String({ pattern: '^[a-z][a-z0-9-]{1,40}$' }), { uniqueItems: true }),
    ['local-jsonl'],
    'Signal consumers that receive signals; others are opt-in.',
  ),
  'signals.defaultPolicy': defineSetting(
    literalUnion(SIGNAL_POLICIES),
    'P2_queue_draft',
    'Handling policy for a signal that no rule matches.',
  ),
  'admission.personalThreshold': defineSetting(
    Type.Number({ minimum: 0, maximum: 1 }),
    0.65,
    'Admission score a candidate needs to enter the personal brain.',
  ),
  'admission.teamThreshold': defineSetting(
    Type.Number({ minimum: 0, maximum: 1 }),
    0.75,
    'Admission score a candidate needs to enter a team brain.',
  ),
  'supervisor.maxActivePools': defineSetting(
    Type.Integer({ minimum: 1 }),
    3,
    'Workspaces whose database pools may be active at once.',
  ),
  'supervisor.hibernateAfterMinutes': defineSetting(
    Type.Integer({ minimum: 1 }),
    20,
    'Idle minutes after which a workspace hibernates its pools.',
  ),
  'attention.maxProactiveP1PerDay': defineSetting(
    Type.Integer({ minimum: 0, maximum: 2 }),
    2,
    'Maximum proactive banner notifications per day.',
  ),
  'notification.osPopups': defineSetting(
    Type.Boolean(),
    false,
    'Shows urgent banners as operating-system popups; off keeps them inside the app.',
  ),
  'notification.quietHours': defineSetting(
    Type.Object(
      {
        startMinutes: Type.Integer({ minimum: 0, maximum: 1439 }),
        endMinutes: Type.Integer({ minimum: 0, maximum: 1439 }),
      },
      objectOptions,
    ),
    { startMinutes: 1320, endMinutes: 420 },
    'Local-time window in minutes after midnight when alerts wait for the digest; may wrap midnight.',
  ),
  'signals.kafka.topicAllowlist': defineSetting(
    Type.Array(Type.String({ minLength: 1 })),
    ['ops.*', 'ci.*', 'deploy.*', 'data.pipeline-alerts'],
    'Kafka topic globs a signal consumer may accept; events from other topics go to the dead letters.',
  ),
} as const;

export type SettingKey = keyof typeof SETTINGS;
export const SETTING_KEYS = Object.keys(SETTINGS) as SettingKey[];

export type SettingValue<K extends SettingKey> = Static<(typeof SETTINGS)[K]['schema']>;

export function settingDefault<K extends SettingKey>(key: K): SettingValue<K> {
  return SETTINGS[key].default;
}
