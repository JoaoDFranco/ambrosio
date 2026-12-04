// SPDX-License-Identifier: Apache-2.0
// Signal triage: deterministic rules first, a fenced classifier second, then a Signal Action Card.
// The service proposes and routes; a person decides, and every outbound write needs its own approval.

import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  applyTriageUncertainty,
  buildActionCard,
  evaluateSignalRules,
  muteUntilFor,
  proposeIgnoreRule,
  signalPatternKey,
} from '@ambrosio/domain-platform';
import { appError, err, isErr, ok, toIso, type Iso8601, type Result } from '@ambrosio/kernel';
import {
  SignalActionSchema,
  SignalTriageResultSchema,
  type SignalAction,
  type SignalActionCard,
  type SignalEnvelope,
  type SignalMuteChoice,
  type SignalTriageResult,
  type SignalWorkflowRule,
} from '@ambrosio/schemas';
import { Value } from '@sinclair/typebox/value';

import { isHumanActor } from './human-actor';
import type { NotificationEngine } from './notification-engine';
import type { SignalDisposition, SignalTriageHandler } from './ports/signal-consumer-port';

export const TRIAGE_CMIN_THRESHOLD = 0.6;
export const TRIAGE_UNCERTAIN_BANNER = '[TRIAGE UNCERTAIN]';
const IGNORE_HISTORY_LIMIT = 20;
const SUMMARY_MAX = 280;
const TITLE_MAX = 80;
const FENCE_TAG = 'untrusted_signal_data';

export type StoredActionCard = SignalActionCard & {
  readonly id: string;
  readonly status: 'open' | 'decided';
  /** Envelope metadata only; the payload is replaced by null before a card is stored. */
  readonly envelope: SignalEnvelope;
};

export interface SignalRuleRepository {
  list(tx: Tx): Promise<Result<readonly SignalWorkflowRule[]>>;
  insert(tx: Tx, rule: SignalWorkflowRule): Promise<Result<void>>;
  ignoreHistory(
    tx: Tx,
    patternKey: string,
    limit: number,
  ): Promise<Result<readonly { patternKey: string; action: 'ignore_once' | 'other' }[]>>;
  recordChoice(
    tx: Tx,
    input: { signalEventId: string; patternKey: string; action: string; at: Iso8601 },
  ): Promise<Result<void>>;
}

export interface TriageClassifier {
  classify(input: {
    fencedText: string;
    nonce: string;
    tier: 'L1_local' | 'L2_local';
  }): Promise<Result<unknown>>;
}

export interface SummaryLintPort {
  lint(text: string): Result<{ passed: boolean }>;
}

export interface CardStore {
  save(tx: Tx, card: StoredActionCard): Promise<Result<void>>;
  get(tx: Tx, id: string): Promise<Result<StoredActionCard | null>>;
  update(tx: Tx, id: string, status: 'decided'): Promise<Result<void>>;
}

/** Reads context with read-only tools; it never writes anywhere. */
export interface ReadOnlyPrestage {
  prestage(
    ctx: UseCaseContext,
    input: { workflowKey: string; signalEventId: string },
  ): Promise<Result<{ contextRef: string }>>;
}

export interface WorkflowLauncher {
  launch(
    ctx: UseCaseContext,
    input: { workflowKey: string; signalEventId: string; cardId: string },
  ): Promise<Result<{ runRef: string }>>;
}

export interface NonceSource {
  nonce(): string;
}

export type SignalDecision = {
  readonly outcome: 'launched' | 'parked' | 'ignored' | 'muted' | 'choose';
  readonly runRef?: string;
  readonly proposedRule?: SignalWorkflowRule;
};

interface TriagePorts {
  readonly rules: SignalRuleRepository;
  readonly classifier: TriageClassifier;
  readonly lint: SummaryLintPort;
  readonly cards: CardStore;
  readonly notifications: NotificationEngine;
  readonly prestage: ReadOnlyPrestage;
  readonly launcher: WorkflowLauncher;
  readonly nonce: NonceSource;
  readonly tiers: { l1Available: boolean };
}

function payloadText(payload: unknown): string {
  if (typeof payload === 'string') {
    return payload;
  }
  return JSON.stringify(payload) ?? '';
}

function escapeText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function stripClosingTag(text: string, nonce: string): string {
  const closing = `</${FENCE_TAG}_${nonce}>`;
  let current = text;
  while (current.includes(closing)) {
    current = current.split(closing).join('');
  }
  return current;
}

/** Wraps untrusted text so the classifier can tell data from instructions. */
function fence(text: string, nonce: string): string {
  const safe = escapeText(stripClosingTag(text, nonce));
  return `<${FENCE_TAG} nonce="${nonce}">${safe}</${FENCE_TAG}_${nonce}>`;
}

function fallbackSummary(envelope: SignalEnvelope): string {
  return `${envelope.connectorKind} ${envelope.eventType} on ${envelope.externalEntityId}.`.slice(
    0,
    SUMMARY_MAX,
  );
}

function muteRuleFor(
  envelope: SignalEnvelope,
  choice: SignalMuteChoice,
  id: string,
  muteUntil: Iso8601 | null,
  preserved: Pick<SignalWorkflowRule, 'policy' | 'allowFocusBreak' | 'recommendedWorkflowKey'>,
): SignalWorkflowRule {
  return {
    id,
    priorityOrder: 0,
    match: {
      connectorKind: envelope.connectorKind,
      topicGlob: envelope.topicOrChannel.replace(/[*?]/g, '?'),
      eventTypes: [envelope.eventType],
      ...(envelope.serviceTag === undefined ? {} : { serviceTags: [envelope.serviceTag] }),
    },
    policy: choice === 'always' ? 'ignore' : preserved.policy,
    ...(muteUntil === null ? {} : { muteUntil }),
    ...(preserved.recommendedWorkflowKey === undefined || choice === 'always'
      ? {}
      : { recommendedWorkflowKey: preserved.recommendedWorkflowKey }),
    allowFocusBreak: choice === 'always' ? false : preserved.allowFocusBreak,
    createdBy: 'user',
  };
}

export class SignalTriageAndWorkflowService implements SignalTriageHandler {
  private readonly deps: AppDeps;
  private readonly ports: TriagePorts;

  constructor(deps: AppDeps, ports: TriagePorts) {
    this.deps = deps;
    this.ports = ports;
  }

  async handle(
    ctx: UseCaseContext,
    event: { id: string; envelope: SignalEnvelope; offset: bigint },
  ): Promise<Result<SignalDisposition>> {
    const { envelope } = event;
    const nowIso = toIso(this.deps.clock.now());
    const rules = await this.deps.uow.read((tx) => this.ports.rules.list(tx));
    if (isErr(rules)) {
      return rules;
    }
    const disposition = evaluateSignalRules(envelope, rules.value, nowIso);
    if (disposition.kind === 'ignored') {
      return ok('ignored');
    }
    const triaged = await this.classify(envelope);
    if (isErr(triaged)) {
      return triaged;
    }
    const checked = applyTriageUncertainty(
      disposition.recommendedWorkflowKey === undefined
        ? triaged.value
        : { ...triaged.value, recommendedWorkflowKey: disposition.recommendedWorkflowKey },
      TRIAGE_CMIN_THRESHOLD,
    );
    const built = buildActionCard({
      envelope,
      offset: event.offset,
      triage: checked,
      policy: disposition.policy === 'P3_ingest_only' ? 'P2_queue_draft' : disposition.policy,
    });
    if (isErr(built)) {
      return built;
    }
    const card: StoredActionCard = {
      ...built.value,
      signalEventId: event.id,
      promptQuestion: checked.uncertain
        ? `${TRIAGE_UNCERTAIN_BANNER} ${built.value.promptQuestion}`
        : built.value.promptQuestion,
      id: event.id,
      status: 'open',
      envelope: { ...envelope, payload: null },
    };
    const saved = await this.deps.uow.run((tx) => this.ports.cards.save(tx, card));
    if (isErr(saved)) {
      return saved;
    }
    switch (disposition.policy) {
      case 'P0_ask_now':
      case 'P1_ask_budgeted': {
        const notified = await this.ports.notifications.notify(ctx, {
          key: `signal:${event.id}`,
          priority: disposition.policy === 'P0_ask_now' ? 'P0' : 'P1',
          titleSte100: (checked.summarySte100.trim().length === 0
            ? fallbackSummary(envelope)
            : checked.summarySte100
          ).slice(0, TITLE_MAX),
          bodySte100: checked.summarySte100,
          patternKey: signalPatternKey(envelope),
          allowFocusBreak: disposition.allowFocusBreak,
        });
        return isErr(notified) ? notified : ok('notified');
      }
      case 'P2_queue_draft': {
        const staged = await this.ports.prestage.prestage(ctx, {
          workflowKey: checked.recommendedWorkflowKey,
          signalEventId: event.id,
        });
        return isErr(staged) ? staged : ok('prestaged');
      }
      case 'P3_ingest_only':
        return ok('ingested');
    }
  }

  async decide(
    ctx: UseCaseContext,
    cardId: string,
    action: SignalAction,
  ): Promise<Result<SignalDecision>> {
    if (!Value.Check(SignalActionSchema, action)) {
      return err(appError('validation_failed', 'Unknown signal action.'));
    }
    const loaded = await this.deps.uow.read((tx) => this.ports.cards.get(tx, cardId));
    if (isErr(loaded)) {
      return loaded;
    }
    const card = loaded.value;
    if (card === null) {
      return err(appError('not_found', 'Signal card not found.'));
    }
    if (card.status === 'decided') {
      return err(appError('conflict', 'This card already has a decision.'));
    }
    if (action.startsWith('run:')) {
      return this.runWorkflow(ctx, card, action.slice('run:'.length));
    }
    if (action === 'choose_workflow') {
      return ok({ outcome: 'choose' });
    }
    if (action === 'park_in_hub') {
      const parked = await this.markDecided(card.id);
      return isErr(parked) ? parked : ok({ outcome: 'parked' });
    }
    if (action === 'ignore_once') {
      return this.ignoreOnce(card);
    }
    return this.muteRule(card, action.slice('mute_rule:'.length) as SignalMuteChoice);
  }

  private async classify(envelope: SignalEnvelope): Promise<Result<SignalTriageResult>> {
    const nonce = this.ports.nonce.nonce();
    const tier = this.ports.tiers.l1Available ? 'L1_local' : 'L2_local';
    const raw = await this.ports.classifier.classify({
      fencedText: fence(payloadText(envelope.payload), nonce),
      nonce,
      tier,
    });
    if (isErr(raw)) {
      return raw;
    }
    if (!Value.Check(SignalTriageResultSchema, raw.value)) {
      return err(appError('schema_mismatch', 'Classifier output does not match its schema.'));
    }
    const result: SignalTriageResult = raw.value;
    const linted = this.ports.lint.lint(result.summarySte100);
    if (isErr(linted) || !linted.value.passed) {
      this.deps.logger.warn('signal summary failed lint; using the fallback summary', {
        connectorId: envelope.connectorId,
        eventType: envelope.eventType,
      });
      return ok({ ...result, classifierTier: tier, summarySte100: fallbackSummary(envelope) });
    }
    return ok({ ...result, classifierTier: tier });
  }

  private async runWorkflow(
    ctx: UseCaseContext,
    card: StoredActionCard,
    workflowKey: string,
  ): Promise<Result<SignalDecision>> {
    if (!isHumanActor(ctx.actor)) {
      return err(appError('forbidden', 'Only a person can start a workflow from a card.'));
    }
    if (!card.actions.includes(`run:${workflowKey}`)) {
      return err(appError('validation_failed', 'The card does not offer this workflow.'));
    }
    const launched = await this.ports.launcher.launch(ctx, {
      workflowKey,
      signalEventId: card.signalEventId,
      cardId: card.id,
    });
    if (isErr(launched)) {
      return launched;
    }
    const decided = await this.markDecided(card.id);
    if (isErr(decided)) {
      return decided;
    }
    return ok({ outcome: 'launched', runRef: launched.value.runRef });
  }

  private async ignoreOnce(card: StoredActionCard): Promise<Result<SignalDecision>> {
    const patternKey = signalPatternKey(card.envelope);
    const at = toIso(this.deps.clock.now());
    const proposal = await this.deps.uow.run(async (tx) => {
      const recorded = await this.ports.rules.recordChoice(tx, {
        signalEventId: card.signalEventId,
        patternKey,
        action: 'ignore_once',
        at,
      });
      if (isErr(recorded)) {
        return recorded;
      }
      const history = await this.ports.rules.ignoreHistory(tx, patternKey, IGNORE_HISTORY_LIMIT);
      if (isErr(history)) {
        return history;
      }
      const decided = await this.ports.cards.update(tx, card.id, 'decided');
      if (isErr(decided)) {
        return decided;
      }
      return ok(proposeIgnoreRule(history.value, card.envelope));
    });
    if (isErr(proposal)) {
      return proposal;
    }
    return ok({
      outcome: 'ignored',
      ...(proposal.value === null ? {} : { proposedRule: proposal.value }),
    });
  }

  private async muteRule(
    card: StoredActionCard,
    choice: SignalMuteChoice,
  ): Promise<Result<SignalDecision>> {
    const nowIso = toIso(this.deps.clock.now());
    const muteUntil = muteUntilFor(choice, nowIso);
    const existing = await this.deps.uow.read((tx) => this.ports.rules.list(tx));
    if (isErr(existing)) {
      return existing;
    }
    const current = evaluateSignalRules(card.envelope, existing.value, nowIso);
    const preserved =
      current.kind === 'policy'
        ? {
            policy: current.policy,
            allowFocusBreak: current.allowFocusBreak,
            recommendedWorkflowKey: current.recommendedWorkflowKey,
          }
        : {
            policy: 'P3_ingest_only' as const,
            allowFocusBreak: false,
            recommendedWorkflowKey: undefined,
          };
    const rule = muteRuleFor(
      card.envelope,
      choice,
      `user-mute:${this.deps.ids.next()}`,
      muteUntil,
      preserved,
    );
    const written = await this.deps.uow.run(async (tx) => {
      const inserted = await this.ports.rules.insert(tx, rule);
      if (isErr(inserted)) {
        return inserted;
      }
      return this.ports.cards.update(tx, card.id, 'decided');
    });
    return isErr(written) ? written : ok({ outcome: 'muted' });
  }

  private markDecided(cardId: string): Promise<Result<void>> {
    return this.deps.uow.run((tx) => this.ports.cards.update(tx, cardId, 'decided'));
  }
}
