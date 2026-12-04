// SPDX-License-Identifier: Apache-2.0
// Debate arena: an author and a refuter from a different model family argue a spec for at most
// three rounds. A human referee settles every critique; the arena never decides on its own.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  appError,
  assertNever,
  err,
  hashPayload,
  ok,
  type AppError,
  type Result,
} from '@ambrosio/kernel';
import type { ModelFamilyRef } from '@ambrosio/schemas';
import {
  splitSentences,
  ste100OutputLint,
  STE100_LIMITS,
  type SensorRule,
} from '@ambrosio/sensor-dsl';

import type { SensorCompilerService } from './sensor-compiler-service';
import { compileSensor } from '@ambrosio/sensor-dsl';

import { isHumanActor } from './human-actor.js';
import type {
  CriticSelector,
  DebateCritique,
  DebateLintRecord,
  DebateRepository,
  DebateRow,
  DebateSide,
  DebateTurnRecord,
  DebateTurnRequest,
  DebateTurns,
  DebateView,
  SpecAmendments,
} from './ports/sensors';

export const DEBATE_MAX_ROUNDS = 3;

export type DebateArenaPorts = {
  readonly debates: DebateRepository;
  readonly turns: DebateTurns;
  readonly critic: CriticSelector;
  readonly amendments: SpecAmendments;
  readonly sensors: SensorCompilerService;
};

export type RefereeInput = {
  readonly critiqueId: string;
  readonly action: 'agree' | 'dismiss' | 'hard_constraint';
  readonly reason?: string;
  readonly constraintRules?: readonly SensorRule[];
};

type CleanedTurn = {
  readonly text: string | null;
  readonly truncated: boolean;
  readonly violations: readonly string[];
};

function cleanTurn(text: string, personaSkin: { readonly id: string } | undefined): CleanedTurn {
  const lintInput = (value: string) => ({
    text: value,
    outputKind: 'debate_turn' as const,
    ...(personaSkin === undefined ? {} : { personaSkin }),
  });
  const first = ste100OutputLint(lintInput(text));
  if (first.passed && first.wordCount <= STE100_LIMITS.debateTurnWords) {
    return { text, truncated: false, violations: [] };
  }
  const violations = [...new Set(first.violations.map((violation) => violation.kind))];
  const kept: string[] = [];
  for (const sentence of splitSentences(text)) {
    const candidate = [...kept, sentence].join(' ');
    const lint = ste100OutputLint(lintInput(candidate));
    if (!lint.passed || lint.wordCount > STE100_LIMITS.debateTurnWords) {
      break;
    }
    kept.push(sentence);
  }
  if (kept.length === 0) {
    return { text: null, truncated: true, violations };
  }
  return { text: kept.join(' '), truncated: true, violations };
}

function critiqueHash(text: string): string {
  return hashPayload(text.replace(/\s+/g, ' ').trim().toLowerCase());
}

function sameFamily(left: ModelFamilyRef, right: ModelFamilyRef): boolean {
  return left.familyId === right.familyId;
}

/** Runs bounded debates and applies the referee's decision. */
export class DebateArenaService {
  private readonly deps: AppDeps;
  private readonly ports: DebateArenaPorts;

  constructor(deps: AppDeps, ports: DebateArenaPorts) {
    this.deps = deps;
    this.ports = ports;
  }

  async start(
    ctx: UseCaseContext,
    input: {
      specId: string;
      authorFamily: ModelFamilyRef;
      personaSkin?: { id: string };
    },
  ): Promise<Result<DebateView, AppError>> {
    const selected = await this.ports.critic.critic(ctx, input.authorFamily);
    if (!selected.ok) {
      return err(selected.error);
    }
    if (sameFamily(selected.value.family, input.authorFamily)) {
      return err(
        appError('invariant_violated', 'the refuter must come from a different model family', {
          familyId: input.authorFamily.familyId,
        }),
      );
    }
    const row: DebateRow = Object.freeze({
      id: this.deps.ids.next(),
      workspaceId: ctx.workspaceId,
      specId: input.specId,
      version: 1,
      authorFamily: input.authorFamily,
      criticFamily: selected.value.family,
      banners: Object.freeze([...selected.value.banners]),
      personaSkin: input.personaSkin ?? null,
      round: 0,
      status: 'open',
      turns: Object.freeze([]),
      critiques: Object.freeze([]),
      suppressedCritiques: 0,
      lintRecords: Object.freeze([]),
      createdAt: this.deps.clock.now().toISOString(),
    });
    const stored = await this.deps.uow.run((tx) => this.ports.debates.insert(tx, row));
    if (!stored.ok) {
      return err(stored.error);
    }
    return ok(row);
  }

  async nextRound(ctx: UseCaseContext, debateId: string): Promise<Result<DebateView, AppError>> {
    const loaded = await this.load(ctx, debateId);
    if (!loaded.ok) {
      return err(loaded.error);
    }
    const row = loaded.value;
    if (row.round >= DEBATE_MAX_ROUNDS) {
      return err(
        appError('precondition_failed', 'the debate reached its last round', {
          reason: 'max_rounds',
          maxRounds: DEBATE_MAX_ROUNDS,
        }),
      );
    }
    const dismissed = await this.deps.uow.read((tx) =>
      this.ports.debates.dismissedCritiqueHashes(tx, row.specId),
    );
    if (!dismissed.ok) {
      return err(dismissed.error);
    }
    const round = row.round + 1;
    const turns: DebateTurnRecord[] = [...row.turns];
    const critiques: DebateCritique[] = [...row.critiques];
    const lintRecords: DebateLintRecord[] = [...row.lintRecords];
    let suppressed = row.suppressedCritiques;
    const skin = row.personaSkin ?? undefined;
    for (const side of ['author', 'refuter'] as const satisfies readonly DebateSide[]) {
      const request: DebateTurnRequest = {
        specId: row.specId,
        round,
        history: turns.map((turn) => ({ side: turn.side, text: turn.text })),
        ...(skin === undefined ? {} : { personaSkin: skin }),
      };
      const produced =
        side === 'author'
          ? await this.ports.turns.author(request)
          : await this.ports.turns.refuter(request);
      if (!produced.ok) {
        return err(produced.error);
      }
      const cleaned = cleanTurn(produced.value, skin);
      if (cleaned.violations.length > 0 || cleaned.text === null) {
        lintRecords.push({
          round,
          side,
          violations: cleaned.violations,
          dropped: cleaned.text === null,
        });
      }
      if (cleaned.text === null) {
        continue;
      }
      if (side === 'author') {
        turns.push({
          round,
          side,
          text: cleaned.text,
          truncated: cleaned.truncated,
          critiqueId: null,
        });
        continue;
      }
      const hash = critiqueHash(cleaned.text);
      if (dismissed.value.has(hash)) {
        suppressed += 1;
        continue;
      }
      const critiqueId = this.deps.ids.next();
      critiques.push({ id: critiqueId, hash, text: cleaned.text, status: 'open', reason: null });
      turns.push({
        round,
        side,
        text: cleaned.text,
        truncated: cleaned.truncated,
        critiqueId,
      });
    }
    const next: DebateRow = Object.freeze({
      ...row,
      version: row.version + 1,
      round,
      status: round >= DEBATE_MAX_ROUNDS ? 'max_rounds' : 'open',
      turns: Object.freeze(turns),
      critiques: Object.freeze(critiques),
      suppressedCritiques: suppressed,
      lintRecords: Object.freeze(lintRecords),
    });
    const written = await this.deps.uow.run((tx) =>
      this.ports.debates.update(tx, next, row.version),
    );
    if (!written.ok) {
      return err(written.error);
    }
    return ok(next);
  }

  async referee(
    ctx: UseCaseContext,
    debateId: string,
    input: RefereeInput,
  ): Promise<Result<DebateView, AppError>> {
    if (!isHumanActor(ctx.actor)) {
      return err(appError('forbidden', 'only a human referee can settle a critique'));
    }
    const loaded = await this.load(ctx, debateId);
    if (!loaded.ok) {
      return err(loaded.error);
    }
    const row = loaded.value;
    const critique = row.critiques.find((candidate) => candidate.id === input.critiqueId);
    if (critique === undefined) {
      return err(appError('not_found', 'critique not found', { id: input.critiqueId }));
    }
    if (critique.status !== 'open') {
      return err(
        appError('conflict', 'the critique is already settled', { status: critique.status }),
      );
    }
    const reason = input.reason?.trim() ?? '';
    let status: DebateCritique['status'];
    switch (input.action) {
      case 'agree': {
        const amended = await this.ports.amendments.amend(ctx, {
          specId: row.specId,
          text: critique.text,
          reason: reason.length > 0 ? reason : 'referee agreed with the critique',
        });
        if (!amended.ok) {
          return err(amended.error);
        }
        status = 'agreed';
        break;
      }
      case 'dismiss':
        if (reason.length === 0) {
          return err(appError('validation_failed', 'dismissing a critique needs a reason'));
        }
        status = 'dismissed';
        break;
      case 'hard_constraint': {
        const rules = input.constraintRules ?? [];
        for (const [ruleIndex, rule] of rules.entries()) {
          const probe = compileSensor({
            id: `probe:${ruleIndex}`,
            version: 1,
            rules: [rule],
          });
          if (!probe.ok) {
            return err(
              appError('validation_failed', probe.error.message, probe.error.details),
            );
          }
        }
        const added = await this.ports.amendments.addHardConstraint(ctx, {
          specId: row.specId,
          constraint: critique.text,
        });
        if (!added.ok) {
          return err(added.error);
        }
        if (rules.length > 0) {
          const staged = await this.ports.sensors.stage(ctx, {
            preferenceKey: `debate:${row.specId}:${critique.id}`,
            rules,
            origin: 'debate_constraint',
          });
          if (!staged.ok) {
            return err(staged.error);
          }
        }
        status = 'hard_constraint';
        break;
      }
      default:
        return assertNever(input.action);
    }
    const next: DebateRow = Object.freeze({
      ...row,
      version: row.version + 1,
      critiques: Object.freeze(
        row.critiques.map((candidate) =>
          candidate.id === critique.id
            ? { ...candidate, status, reason: reason.length > 0 ? reason : null }
            : candidate,
        ),
      ),
    });
    const written = await this.deps.uow.run((tx) =>
      this.ports.debates.update(tx, next, row.version),
    );
    if (!written.ok) {
      return err(written.error);
    }
    return ok(next);
  }

  private async load(ctx: UseCaseContext, debateId: string): Promise<Result<DebateRow, AppError>> {
    const loaded = await this.deps.uow.read((tx) => this.ports.debates.get(tx, debateId));
    if (!loaded.ok) {
      return err(loaded.error);
    }
    if (loaded.value === null || loaded.value.workspaceId !== ctx.workspaceId) {
      return err(appError('not_found', 'debate not found', { id: debateId }));
    }
    return ok(loaded.value);
  }
}
