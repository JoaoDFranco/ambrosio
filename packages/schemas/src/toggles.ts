// SPDX-License-Identifier: Apache-2.0
// Capability toggle registry and helpers. Pack-locked policy toggles cannot be changed locally.

import { Type } from '@sinclair/typebox';

export const TOGGLE_MODES = ['off', 'on', 'shadow', 'trial', 'locked_on'] as const;
export type ToggleMode = (typeof TOGGLE_MODES)[number];
export const ToggleModeSchema = Type.Union(TOGGLE_MODES.map((mode) => Type.Literal(mode)));

export const TOGGLE_CATEGORIES = [
  'agents',
  'knowledge',
  'learning',
  'tickets',
  'reviews',
  'runs',
  'integrations',
  'models',
  'retrieval',
  'safety',
  'attention',
  'federation',
  'signals',
  'ingestion',
  'projects',
  'library',
  'ui',
  'evaluation',
  'platform',
] as const;
export type ToggleCategory = (typeof TOGGLE_CATEGORIES)[number];
export const ToggleCategorySchema = Type.Union(
  TOGGLE_CATEGORIES.map((category) => Type.Literal(category)),
);

/** Shape shared by every registry entry; `locked` entries default to `locked_on` and cannot be lowered. */
export type ToggleDefinition = {
  readonly default: ToggleMode;
  readonly locked: boolean;
  readonly category: ToggleCategory;
  readonly description: string;
};

const TOGGLES_V1 = {
  'agents.catalogue.team': {
    default: 'off',
    locked: false,
    category: 'agents',
    description: 'Team catalogue sync and proposals.',
  },
  'agents.import': {
    default: 'trial',
    locked: false,
    category: 'agents',
    description: 'Imports agents; imported agents start as trial agents.',
  },
  'agents.scripts': {
    default: 'off',
    locked: false,
    category: 'agents',
    description: 'Scripts in agent packages stay disabled until trusted per version.',
  },
  'bags.autoApplyMetadata': {
    default: 'off',
    locked: false,
    category: 'learning',
    description: 'Applies Class A bag metadata updates without review.',
  },
  'bags.enabled': {
    default: 'on',
    locked: false,
    category: 'learning',
    description: 'Retrieves knowledge-bag references into runs.',
  },
  'bags.useCandidates': {
    default: 'off',
    locked: false,
    category: 'learning',
    description: 'Lets unconfirmed bag references into runs, marked unconfirmed.',
  },
  'brain.embeddings.enabled': {
    default: 'off',
    locked: false,
    category: 'retrieval',
    description: 'Enables embedding-based retrieval.',
  },
  'dream.autoApplyClassA': {
    default: 'off',
    locked: false,
    category: 'learning',
    description: 'Automatically applies Class A dream proposals.',
  },
  'dream.enabled': {
    default: 'shadow',
    locked: false,
    category: 'learning',
    description: 'Overnight dream cycle; shadow mode hides proposals.',
  },
  'ecosystem.apply': {
    default: 'off',
    locked: false,
    category: 'platform',
    description: 'Approved purge decisions move files to the archive.',
  },
  'ecosystem.scan': {
    default: 'on',
    locked: false,
    category: 'platform',
    description: 'Read-only ecosystem scans and drift reports.',
  },
  'explainers.freeform': {
    default: 'off',
    locked: false,
    category: 'ui',
    description: 'Sandboxed free-form HTML explainers.',
  },
  'export.allowConfidential': {
    default: 'off',
    locked: false,
    category: 'safety',
    description: 'Includes confidential units in exports when enabled per export.',
  },
  'github.posting.enabled': {
    default: 'off',
    locked: false,
    category: 'integrations',
    description: 'Posts approved reviews on my PRs; when off, reviews stay local.',
  },
  'github.prCreation.enabled': {
    default: 'off',
    locked: false,
    category: 'integrations',
    description: 'Opens PRs automatically; when off, prints the command to run.',
  },
  'improver.enabled': {
    default: 'off',
    locked: false,
    category: 'learning',
    description: 'Enables improver proposals; never applied automatically.',
  },
  'intake.attachments.content': {
    default: 'off',
    locked: false,
    category: 'runs',
    description: 'Reads attachment content after classification scan.',
  },
  'intake.enabled': {
    default: 'locked_on',
    locked: true,
    category: 'runs',
    description: 'Mandatory intake before every implementation.',
  },
  'intake.externalQuestions': {
    default: 'off',
    locked: false,
    category: 'runs',
    description: 'Drafts colleague questions through the outbox or a ticket comment with approval.',
  },
  'intake.writeBack': {
    default: 'off',
    locked: false,
    category: 'tickets',
    description: 'Posts agreed clarifications to the ticket with approval.',
  },
  'learning.fromColleagueCode': {
    default: 'off',
    locked: false,
    category: 'learning',
    description: 'Exemplar candidates from colleagues merged PRs.',
  },
  'maintenance.schedule.enabled': {
    default: 'off',
    locked: false,
    category: 'platform',
    description: 'Scheduled curation jobs until M6.',
  },
  'mcp.server': {
    default: 'off',
    locked: false,
    category: 'integrations',
    description: 'Read-only MCP server.',
  },
  'models.api': {
    default: 'off',
    locked: false,
    category: 'models',
    description: 'Paid model providers, approved only.',
  },
  'models.local': {
    default: 'on',
    locked: false,
    category: 'models',
    description: 'Local model providers.',
  },
  'orchestrator.enabled': {
    default: 'on',
    locked: false,
    category: 'runs',
    description: 'Plan gate before implementation.',
  },
  'prsync.commentBlockers': {
    default: 'off',
    locked: false,
    category: 'reviews',
    description: 'With approval, comments Blocked by on PRs.',
  },
  'prsync.enabled': {
    default: 'on',
    locked: false,
    category: 'reviews',
    description: 'GitHub PR sync engine.',
  },
  'retrieval.rerank': {
    default: 'off',
    locked: false,
    category: 'retrieval',
    description: 'Local cross-encoder reranking.',
  },
  'retrieval.semantic': {
    default: 'off',
    locked: false,
    category: 'retrieval',
    description: 'pgvector semantic retrieval candidates.',
  },
  'review.others': {
    default: 'on',
    locked: false,
    category: 'reviews',
    description: 'Reviews of colleagues PRs on request only.',
  },
  'review.others.disclosure': {
    default: 'on',
    locked: false,
    category: 'reviews',
    description: 'Adds drafted-with-Ambrosio disclosure line.',
  },
  'review.others.execute': {
    default: 'off',
    locked: false,
    category: 'reviews',
    description: 'Runs colleague tests in a sandbox without network or credentials.',
  },
  'review.others.post': {
    default: 'off',
    locked: false,
    category: 'reviews',
    description: 'Posts approved comments on colleagues PRs.',
  },
  'runs.cloud.enabled': {
    default: 'off',
    locked: false,
    category: 'runs',
    description: 'Enables the Cursor Cloud Agents runner.',
  },
  'slack.post': {
    default: 'off',
    locked: false,
    category: 'integrations',
    description: 'Posts through an approved Slack app.',
  },
  'slack.selfDmException': {
    default: 'off',
    locked: false,
    category: 'integrations',
    description: 'Self-DM digests without per-post approval.',
  },
  'sql.execute': {
    default: 'off',
    locked: false,
    category: 'platform',
    description: 'SQL execution on allowlisted targets.',
  },
  'sweep.daily': {
    default: 'on',
    locked: false,
    category: 'knowledge',
    description: 'Daily code-truth sweep before the morning digest.',
  },
  'tickets.writes.enabled': {
    default: 'off',
    locked: false,
    category: 'tickets',
    description:
      'Ticket Studio writes to the configured ticket provider; when off, export-only mode.',
  },
} as const satisfies Record<string, ToggleDefinition>;

/** Optional subsystems and safety behaviours added after the first release; breadth switches that add outbound traffic, spend or a write path default off. */
export const TOGGLES_V2 = {
  'admission.dualHorizonGate': {
    default: 'locked_on',
    locked: true,
    category: 'federation',
    description: 'Dual-horizon admission gate for entries promoted into shared brains.',
  },
  'admission.ephemeralMode': {
    default: 'locked_on',
    locked: true,
    category: 'federation',
    description: 'Ephemeral admission mode that keeps rejected candidates out of every brain.',
  },
  'attention.focusShield': {
    default: 'on',
    locked: false,
    category: 'attention',
    description: 'Holds non-urgent notifications while a focus block is active.',
  },
  'attention.ste100Contract': {
    default: 'locked_on',
    locked: true,
    category: 'attention',
    description: 'Attention messages follow the simplified controlled-English contract.',
  },
  'brain.allenAlgebra': {
    default: 'locked_on',
    locked: true,
    category: 'knowledge',
    description: 'Interval-algebra reasoning over temporal relations between knowledge units.',
  },
  'brain.causalDecisionGraph': {
    default: 'on',
    locked: false,
    category: 'knowledge',
    description: 'Builds the causal decision graph from accepted decision units.',
  },
  'brain.federation.enabled': {
    default: 'off',
    locked: false,
    category: 'federation',
    description: 'Mounted brains and signed sync; stays off until a brain is mounted.',
  },
  'brain.t3AutoRetirementProbe': {
    default: 'off',
    locked: false,
    category: 'knowledge',
    description: 'Probes tier-3 units for automatic retirement candidates.',
  },
  'collab.multiplayerEnabled': {
    default: 'off',
    locked: false,
    category: 'projects',
    description: 'Collaborative project rooms with shared edits; chosen per project.',
  },
  'ingest.contextHeaders': {
    default: 'locked_on',
    locked: true,
    category: 'ingestion',
    description: 'Prepends source context headers to every ingested chunk.',
  },
  'ingest.dlqReplay': {
    default: 'locked_on',
    locked: true,
    category: 'ingestion',
    description: 'Failed ingestion items stay in the dead-letter queue and can be replayed.',
  },
  'judges.close': {
    default: 'on',
    locked: false,
    category: 'evaluation',
    description: 'Closing judges score completed runs against their acceptance checks.',
  },
  'library.transferBookStudio': {
    default: 'off',
    locked: false,
    category: 'library',
    description: 'Studio for compiling and exporting transfer books.',
  },
  'models.finetune': {
    default: 'off',
    locked: false,
    category: 'models',
    description: 'Fine-tuned adapter registry; needs local models.',
  },
  'models.local.airgapSidecars': {
    default: 'locked_on',
    locked: true,
    category: 'models',
    description: 'Local sidecars run without network access in an air-gapped workspace.',
  },
  'projects.multiTeamRouting': {
    default: 'locked_on',
    locked: true,
    category: 'projects',
    description:
      'Routes project knowledge to team brains; personal only until a team brain is bound.',
  },
  'retrieval.ppr': {
    default: 'off',
    locked: false,
    category: 'retrieval',
    description: 'Personalised PageRank expansion in retrieval, for ablation runs only.',
  },
  'retrieval.shadowReindex': {
    default: 'on',
    locked: false,
    category: 'retrieval',
    description: 'Rebuilds retrieval indexes in the background before swapping them in.',
  },
  'security.skillSpectorGate': {
    default: 'locked_on',
    locked: true,
    category: 'safety',
    description: 'Skill packages pass the SkillSpector scan before activation.',
  },
  'selfImprovement.enabled': {
    default: 'off',
    locked: false,
    category: 'learning',
    description: 'Self-improvement proposals with a per-item review matrix.',
  },
  'signals.enabled': {
    default: 'on',
    locked: false,
    category: 'signals',
    description: 'Receives signals from configured consumers and routes them by policy.',
  },
  'supervisor.concurrentWorkspaces': {
    default: 'off',
    locked: false,
    category: 'platform',
    description: 'Runs several workspaces at once; off keeps one active workspace.',
  },
  'truth.updateClassifier': {
    default: 'on',
    locked: false,
    category: 'knowledge',
    description: 'Classifies source updates as additions, corrections or contradictions.',
  },
  'ui.hoverExplainer': {
    default: 'on',
    locked: false,
    category: 'ui',
    description: 'Read-only hover explainer for references in the console.',
  },
  'ui.verificationCockpit': {
    default: 'on',
    locked: false,
    category: 'ui',
    description: 'Read-only verification cockpit for run results.',
  },
  'workspace.airgap': {
    default: 'off',
    locked: false,
    category: 'safety',
    description: 'Air-gapped workspace: refuses cloud model calls and cloud sidecars.',
  },
} as const satisfies Record<string, ToggleDefinition>;

export const TOGGLES = { ...TOGGLES_V1, ...TOGGLES_V2 } as const;

export type ToggleKey = keyof typeof TOGGLES;
export const TOGGLE_KEYS = Object.keys(TOGGLES) as ToggleKey[];

/** Keys of the toggles added after the first release. */
export const TOGGLES_V2_KEYS = Object.keys(TOGGLES_V2) as (keyof typeof TOGGLES_V2)[];

export const LOCKED_POLICY_KEYS = [
  'policies.externalWrites.requireApproval',
  'policies.classification.blockRestricted',
  'policies.gates.preventRemoval',
] as const;

export type LockedPolicyKey = (typeof LOCKED_POLICY_KEYS)[number];

/** Returns true when the toggle key is pack-locked. */
export function isLockedToggle(key: ToggleKey): boolean {
  return TOGGLES[key].locked;
}

/** True only for modes that count as enabled, matching ToggleReader.isOn. */
export function isToggleModeOn(mode: ToggleMode): boolean {
  return mode === 'on' || mode === 'locked_on';
}
