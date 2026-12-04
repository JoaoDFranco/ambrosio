// SPDX-License-Identifier: Apache-2.0
// Discovery roster cards: compact agent summaries for orchestrator pre-filtering.

import { estimateTokens, truncate } from '@ambrosio/kernel';
import type { CursorUsage } from '@ambrosio/schemas';

import type { AgentInstall, AgentInstallStatus, AgentPackage } from './agent-package';
import type { Lane, ModelClass } from './blueprint';

export const DEFAULT_CARD_TOKENS = 100 as const;

export type RosterCardTrackRecord = {
  readonly planned: number;
  readonly kept: number;
  readonly removedByMe: number;
};

export type RosterCardBagSummary = {
  readonly size: number;
  readonly freshness: string;
  readonly mainScopes: readonly string[];
};

export type RosterCardStats = {
  readonly lane: Lane;
  readonly modelClass: ModelClass;
  readonly evalScore: number;
  readonly trackRecord: RosterCardTrackRecord;
  readonly bagSummary: RosterCardBagSummary;
};

export type RosterCard = {
  readonly key: string;
  readonly version: string;
  readonly status: AgentInstallStatus;
  readonly lane: Lane;
  readonly modelClass: ModelClass;
  readonly whenToUse: readonly string[];
  readonly notFor: readonly string[];
  readonly inputs: readonly string[];
  readonly outputs: readonly string[];
  readonly toolsNeeded: readonly string[];
  readonly typicalCost: {
    readonly minutes: number;
    readonly cursorUsage: CursorUsage;
  };
  readonly evalScore: number;
  readonly trackRecord: RosterCardTrackRecord;
  readonly bagSummary: RosterCardBagSummary;
};

/**
 * Descriptive fields shortened first when renderRosterCard exceeds the token budget.
 * key, version, status and lane are never truncated or omitted.
 */
export const ROSTER_CARD_TRUNCATION_FIELD_ORDER = [
  'bagScopes',
  'bagFreshness',
  'whenToUse',
  'notFor',
  'inputs',
  'outputs',
  'toolsNeeded',
  'trackRecord',
  'evalScore',
  'typicalCost',
  'bagSize',
  'modelClass',
] as const;

type MutableRenderFields = {
  bagScopes: string;
  bagFreshness: string;
  whenToUse: string;
  notFor: string;
  inputs: string;
  outputs: string;
  toolsNeeded: string;
  trackRecord: string;
  evalScore: string;
  typicalCost: string;
  bagSize: string;
  modelClass: string;
};

function toolsFromPermissions(pkg: AgentPackage): readonly string[] {
  const permissions = pkg.manifest.spec.permissions;
  const tools: string[] = [];
  for (const command of permissions.shell) {
    tools.push(command);
  }
  for (const server of permissions.mcp) {
    tools.push(`mcp:${server}`);
  }
  for (const script of permissions.scripts) {
    tools.push(`script:${script}`);
  }
  if (permissions.network) {
    tools.push('network');
  }
  return Object.freeze(tools);
}

function joinList(values: readonly string[]): string {
  if (values.length === 0) {
    return '';
  }
  return values.join('; ');
}

/** Builds a roster card from an installed package and discovery stats. */
export function buildRosterCard(
  pkg: AgentPackage,
  install: AgentInstall,
  stats: RosterCardStats,
): RosterCard {
  const manifestCard = pkg.manifest.spec.card;
  const card = Object.freeze({
    key: install.agentKey,
    version: install.version,
    status: install.status,
    lane: stats.lane,
    modelClass: stats.modelClass,
    whenToUse: Object.freeze([...manifestCard.whenToUse]),
    notFor: Object.freeze([...manifestCard.notFor]),
    inputs: Object.freeze([...manifestCard.inputs]),
    outputs: Object.freeze([...manifestCard.outputs]),
    toolsNeeded: toolsFromPermissions(pkg),
    typicalCost: manifestCard.typicalCost,
    evalScore: stats.evalScore,
    trackRecord: stats.trackRecord,
    bagSummary: stats.bagSummary,
  }) satisfies RosterCard;

  return card;
}

function identityBlock(card: RosterCard): string {
  return [
    `key: ${card.key}`,
    `version: ${card.version}`,
    `status: ${card.status}`,
    `lane: ${card.lane}`,
  ].join('\n');
}

function renderBody(card: RosterCard, fields: MutableRenderFields): string {
  const lines = [
    identityBlock(card),
    `modelClass: ${fields.modelClass}`,
    `whenToUse: ${fields.whenToUse}`,
    `notFor: ${fields.notFor}`,
    `inputs: ${fields.inputs}`,
    `outputs: ${fields.outputs}`,
    `toolsNeeded: ${fields.toolsNeeded}`,
    `typicalCost: ${fields.typicalCost}`,
    `evalScore: ${fields.evalScore}`,
    `trackRecord: ${fields.trackRecord}`,
    `bagSummary: size=${fields.bagSize}; freshness=${fields.bagFreshness}; scopes=${fields.bagScopes}`,
  ];
  return lines.join('\n');
}

function initialRenderFields(card: RosterCard): MutableRenderFields {
  const track = card.trackRecord;
  return {
    bagScopes: joinList(card.bagSummary.mainScopes),
    bagFreshness: card.bagSummary.freshness,
    whenToUse: joinList(card.whenToUse),
    notFor: joinList(card.notFor),
    inputs: joinList(card.inputs),
    outputs: joinList(card.outputs),
    toolsNeeded: joinList(card.toolsNeeded),
    trackRecord: `planned=${track.planned}; kept=${track.kept}; removed=${track.removedByMe}`,
    evalScore: String(card.evalScore),
    typicalCost: `${card.typicalCost.minutes}m; ${card.typicalCost.cursorUsage}`,
    bagSize: String(card.bagSummary.size),
    modelClass: card.modelClass,
  };
}

function shrinkField(
  fields: MutableRenderFields,
  field: (typeof ROSTER_CARD_TRUNCATION_FIELD_ORDER)[number],
): void {
  const current = fields[field];
  if (current.length <= 0) {
    return;
  }
  if (current.length <= 4) {
    fields[field] = '';
    return;
  }
  fields[field] = truncate(current, Math.max(0, current.length - 4));
}

/** Renders a roster card within an approximate token budget. */
export function renderRosterCard(
  card: RosterCard,
  cardTokens: number = DEFAULT_CARD_TOKENS,
): string {
  const fields = initialRenderFields(card);
  let text = renderBody(card, fields);
  if (estimateTokens(text) <= cardTokens) {
    return text;
  }

  let guard = 0;
  while (estimateTokens(text) > cardTokens && guard < 10_000) {
    guard += 1;
    let progressed = false;
    for (const field of ROSTER_CARD_TRUNCATION_FIELD_ORDER) {
      if (estimateTokens(text) <= cardTokens) {
        break;
      }
      const before = fields[field];
      shrinkField(fields, field);
      if (fields[field] !== before) {
        progressed = true;
        text = renderBody(card, fields);
      }
    }
    if (!progressed) {
      break;
    }
  }
  return text;
}
