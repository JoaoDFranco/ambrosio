// SPDX-License-Identifier: Apache-2.0
// Deterministic first-pass signal rules: priority policies, mutes, auto-proposed ignores and cards.

import { appError, err, ok, type Result } from '@ambrosio/kernel';
import type {
  Iso8601,
  SignalAction,
  SignalActionCard,
  SignalEnvelope,
  SignalMuteChoice,
  SignalPolicy,
  SignalTriageResult,
  SignalWorkflowRule,
} from '@ambrosio/schemas';

import { dedupeKeyOf, partitionKeyOf } from './signal-partition-ordering';

export type RuleDisposition =
  | { kind: 'ignored'; ruleId: string; reason: 'ignore_policy' | 'muted' }
  | {
      kind: 'policy';
      ruleId: string | null;
      policy: Exclude<SignalPolicy, 'ignore'>;
      allowFocusBreak: boolean;
      recommendedWorkflowKey?: string;
    };

const DEFAULT_C_MIN_THRESHOLD = 0.6;
const AUTO_PROPOSAL_PRIORITY = 1_000;
const MUTE_DURATION_MS: Readonly<Record<'24h' | '7d', number>> = {
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
};

const compiledGlobs = new Map<string, RegExp>();

/** Compiles `*` and `?` globs; every other character is matched literally. */
function compileGlob(glob: string): RegExp {
  let source = '';
  let previousWasStar = false;
  for (const char of glob) {
    if (char === '*') {
      if (!previousWasStar) {
        source += '[\\s\\S]*';
      }
      previousWasStar = true;
      continue;
    }
    previousWasStar = false;
    source += char === '?' ? '[\\s\\S]' : char.replace(/[.*+?^${}()|[\]\\\-/]/g, '\\$&');
  }
  return new RegExp(`^${source}$`);
}

function globPattern(glob: string): RegExp {
  const cached = compiledGlobs.get(glob);
  if (cached !== undefined) {
    return cached;
  }
  const pattern = compileGlob(glob);
  compiledGlobs.set(glob, pattern);
  return pattern;
}

function compareRules(left: SignalWorkflowRule, right: SignalWorkflowRule): number {
  if (left.priorityOrder !== right.priorityOrder) {
    return left.priorityOrder - right.priorityOrder;
  }
  if (left.id < right.id) {
    return -1;
  }
  return left.id > right.id ? 1 : 0;
}

function listAllows(list: readonly string[] | undefined, value: string | undefined): boolean {
  if (list === undefined) {
    return true;
  }
  return value !== undefined && list.includes(value);
}

function matches(
  envelope: SignalEnvelope,
  match: SignalWorkflowRule['match'],
  topicPattern: RegExp | null,
): boolean {
  if (match.connectorKind !== undefined && match.connectorKind !== envelope.connectorKind) {
    return false;
  }
  if (topicPattern !== null && !topicPattern.test(envelope.topicOrChannel)) {
    return false;
  }
  if (match.excludeBots === true && envelope.senderIsBot) {
    return false;
  }
  return (
    listAllows(match.eventTypes, envelope.eventType) &&
    listAllows(match.severities, envelope.severity) &&
    listAllows(match.serviceTags, envelope.serviceTag) &&
    listAllows(match.repoSlugs, envelope.repoSlug)
  );
}

/**
 * First matching rule by ascending priority then id decides. Only envelope metadata is read;
 * payload text never influences the outcome.
 */
export function evaluateSignalRules(
  envelope: SignalEnvelope,
  rules: readonly SignalWorkflowRule[],
  nowIso: Iso8601,
): RuleDisposition {
  const nowMs = Date.parse(nowIso);
  const ordered = [...rules].sort(compareRules);
  for (const rule of ordered) {
    const { match } = rule;
    const topicPattern = match.topicGlob === undefined ? null : globPattern(match.topicGlob);
    if (!matches(envelope, match, topicPattern)) {
      continue;
    }
    if (rule.policy === 'ignore') {
      return { kind: 'ignored', ruleId: rule.id, reason: 'ignore_policy' };
    }
    if (rule.muteUntil !== undefined && Date.parse(rule.muteUntil) > nowMs) {
      return { kind: 'ignored', ruleId: rule.id, reason: 'muted' };
    }
    return {
      kind: 'policy',
      ruleId: rule.id,
      policy: rule.policy,
      allowFocusBreak: rule.policy === 'P0_ask_now' && rule.allowFocusBreak,
      ...(rule.recommendedWorkflowKey === undefined
        ? {}
        : { recommendedWorkflowKey: rule.recommendedWorkflowKey }),
    };
  }
  return { kind: 'policy', ruleId: null, policy: 'P3_ingest_only', allowFocusBreak: false };
}

/** Flags a triage result whose weakest confidence is below the threshold. */
export function applyTriageUncertainty(
  result: SignalTriageResult,
  cMinThreshold: number = DEFAULT_C_MIN_THRESHOLD,
): SignalTriageResult {
  return { ...result, uncertain: result.cMin < cMinThreshold };
}

export function signalPatternKey(e: SignalEnvelope): string {
  return [e.connectorKind, e.topicOrChannel, e.eventType, e.serviceTag ?? ''].join('|');
}

/** Proposes an ignore rule once the owner dismissed the same pattern twice in a row. */
export function proposeIgnoreRule(
  history: readonly { patternKey: string; action: 'ignore_once' | 'other' }[],
  envelope: SignalEnvelope,
): SignalWorkflowRule | null {
  const patternKey = signalPatternKey(envelope);
  const related = history.filter((entry) => entry.patternKey === patternKey);
  const lastTwo = related.slice(-2);
  if (lastTwo.length < 2 || lastTwo.some((entry) => entry.action !== 'ignore_once')) {
    return null;
  }
  if (envelope.serviceTag === undefined) {
    return null;
  }
  return {
    id: `auto-ignore:${patternKey}`,
    priorityOrder: AUTO_PROPOSAL_PRIORITY,
    match: {
      connectorKind: envelope.connectorKind,
      topicGlob: envelope.topicOrChannel.replace(/[*?]/g, '?'),
      eventTypes: [envelope.eventType],
      serviceTags: [envelope.serviceTag],
    },
    policy: 'ignore',
    allowFocusBreak: false,
    createdBy: 'auto_proposal',
  };
}

/** Returns the mute expiry, or null when the mute never expires. */
export function muteUntilFor(choice: SignalMuteChoice, nowIso: Iso8601): Iso8601 | null {
  if (choice === 'always') {
    return null;
  }
  return new Date(Date.parse(nowIso) + MUTE_DURATION_MS[choice]).toISOString();
}

const NON_PROMPTING_POLICIES: ReadonlySet<SignalPolicy> = new Set(['ignore', 'P3_ingest_only']);

export function buildActionCard(input: {
  envelope: SignalEnvelope;
  offset: bigint;
  triage: SignalTriageResult;
  policy: SignalPolicy;
}): Result<SignalActionCard> {
  if (NON_PROMPTING_POLICIES.has(input.policy)) {
    return err(
      appError('precondition_failed', 'This policy does not prompt the owner.', {
        policy: input.policy,
      }),
    );
  }
  const { envelope, offset, triage } = input;
  const actions: SignalAction[] = [
    `run:${triage.recommendedWorkflowKey}`,
    'choose_workflow',
    'park_in_hub',
    'ignore_once',
    'mute_rule:24h',
    'mute_rule:7d',
    'mute_rule:always',
  ];
  return ok({
    signalEventId: `${dedupeKeyOf(envelope)}@${offset.toString()}`,
    connectorId: envelope.connectorId,
    topicOrChannel: envelope.topicOrChannel,
    partitionKey: partitionKeyOf(envelope),
    triage,
    promptQuestion: `Run ${triage.recommendedWorkflowKey} for this ${envelope.eventType} signal?`,
    actions,
  });
}
