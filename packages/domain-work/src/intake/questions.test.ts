// SPDX-License-Identifier: Apache-2.0
import { type Clock } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import {
  MAX_QUESTIONS_PER_ROUND,
  acceptAssumption,
  answerDontKnow,
  answerQuestion,
  hasOpenBlockingQuestions,
  markSent,
  planQuestionRound,
  validateQuestion,
  withdrawQuestion,
  type IntakeQuestion,
  type IntakeQuestionCandidate,
} from './questions';

function baseQuestion(overrides: Partial<IntakeQuestion> = {}): IntakeQuestion {
  return {
    intakeRunId: 'run-1',
    id: 'q-default',
    text: 'Who owns rollout?',
    why: 'Ownership affects the approval path.',
    checkedRefs: ['ticket:DEMO-1'],
    options: ['Platform', 'Product'],
    assumption: 'Platform owns rollout',
    blocking: false,
    audience: 'me',
    channel: 'console',
    status: 'open',
    answer: null,
    answeredBy: null,
    answeredAt: null,
    ...overrides,
  };
}

function candidate(overrides: Partial<IntakeQuestionCandidate> = {}): IntakeQuestionCandidate {
  return {
    ...baseQuestion(),
    impact: 1,
    topic: 'scope',
    ...overrides,
  };
}

const fixedClock: Clock = {
  now: () => new Date('2026-03-01T12:00:00.000Z'),
};

describe('planQuestionRound', () => {
  it('returns at most seven questions per round with blocking questions first ranked by impact', () => {
    const candidates = Array.from({ length: 10 }, (_, index) =>
      candidate({
        id: `q-${index}`,
        blocking: index % 3 === 0,
        impact: index,
      }),
    );
    const round = planQuestionRound(candidates, { round: 1 });
    expect(round.questions).toHaveLength(MAX_QUESTIONS_PER_ROUND);
    expect(round.recommendation).toBeUndefined();
    const first = round.questions[0];
    expect(first?.blocking).toBe(true);
    let seenNonBlocking = false;
    for (const question of round.questions) {
      if (!question.blocking) {
        seenNonBlocking = true;
      } else {
        expect(seenNonBlocking).toBe(false);
      }
    }
    let previousImpact: number | undefined;
    let previousBlocking: boolean | undefined;
    for (const question of round.questions) {
      const impact = candidates.find((entry) => entry.id === question.id)?.impact ?? 0;
      if (previousImpact !== undefined && previousBlocking === question.blocking) {
        expect(previousImpact).toBeGreaterThanOrEqual(impact);
      }
      previousImpact = impact;
      previousBlocking = question.blocking;
    }
  });

  it('refuses a third round and suggests a spike or conversation', () => {
    const round = planQuestionRound([candidate()], { round: 3 });
    expect(round.questions).toHaveLength(0);
    expect(round.recommendation).toBe('spike_or_conversation');
  });
});

describe('validateQuestion', () => {
  it('rejects empty text, empty why, empty checked refs, empty options, and missing assumption when required', () => {
    const emptyText = validateQuestion(baseQuestion({ text: '   ' }));
    expect(emptyText.ok).toBe(false);
    if (!emptyText.ok) {
      expect(emptyText.error.code).toBe('validation_failed');
    }

    const emptyWhy = validateQuestion(baseQuestion({ why: '' }));
    expect(emptyWhy.ok).toBe(false);
    if (!emptyWhy.ok) {
      expect(emptyWhy.error.code).toBe('validation_failed');
    }

    const noRefs = validateQuestion(baseQuestion({ checkedRefs: [] }));
    expect(noRefs.ok).toBe(false);
    if (!noRefs.ok) {
      expect(noRefs.error.code).toBe('validation_failed');
    }

    const noOptions = validateQuestion(baseQuestion({ options: [] }));
    expect(noOptions.ok).toBe(false);
    if (!noOptions.ok) {
      expect(noOptions.error.code).toBe('validation_failed');
    }

    const missingAssumption = validateQuestion(
      baseQuestion({ assumption: null, blocking: false, audience: 'me' }),
    );
    expect(missingAssumption.ok).toBe(false);
    if (!missingAssumption.ok) {
      expect(missingAssumption.error.code).toBe('validation_failed');
    }
  });

  it('accepts a valid question and blocking non-me questions without an assumption', () => {
    const valid = validateQuestion(baseQuestion());
    expect(valid.ok).toBe(true);

    const blockingOther = validateQuestion(
      baseQuestion({
        blocking: true,
        audience: 'owner',
        assumption: null,
      }),
    );
    expect(blockingOther.ok).toBe(true);
  });
});

describe('hasOpenBlockingQuestions', () => {
  it('is true for open or sent blocking questions and false once answered or assumed', () => {
    expect(hasOpenBlockingQuestions([baseQuestion({ blocking: true, status: 'open' })])).toBe(true);
    expect(hasOpenBlockingQuestions([baseQuestion({ blocking: true, status: 'sent' })])).toBe(true);
    expect(hasOpenBlockingQuestions([baseQuestion({ blocking: true, status: 'answered' })])).toBe(
      false,
    );
    expect(hasOpenBlockingQuestions([baseQuestion({ blocking: true, status: 'assumed' })])).toBe(
      false,
    );
  });
});

describe('question transitions', () => {
  it('acceptAssumption without an assumption fails and markSent with external questions off returns toggle_off', () => {
    const withoutAssumption = acceptAssumption(
      baseQuestion({ assumption: null, blocking: true, audience: 'owner' }),
    );
    expect(withoutAssumption.ok).toBe(false);
    if (!withoutAssumption.ok) {
      expect(withoutAssumption.error.code).toBe('validation_failed');
    }

    const sent = markSent(
      baseQuestion({
        audience: 'reporter',
        channel: 'ticket_comment',
        status: 'open',
      }),
      false,
    );
    expect(sent.ok).toBe(false);
    if (!sent.ok) {
      expect(sent.error.code).toBe('toggle_off');
    }
  });

  it('answerQuestion records answer metadata from the clock', () => {
    const answered = answerQuestion(baseQuestion(), {
      answer: 'Product',
      answeredBy: 'me',
      clock: fixedClock,
    });
    expect(answered.ok).toBe(true);
    if (answered.ok) {
      expect(answered.value.status).toBe('answered');
      expect(answered.value.answeredAt).toBe('2026-03-01T12:00:00.000Z');
    }
  });

  it('answerDontKnow accept_assumption uses the assumption and retarget reopens with a new audience', () => {
    const accept = answerDontKnow(baseQuestion({ status: 'sent' }), {
      outcome: { kind: 'accept_assumption' },
      answeredBy: 'reporter',
      clock: fixedClock,
    });
    expect(accept.ok).toBe(true);
    if (accept.ok) {
      expect(accept.value.status).toBe('assumed');
      expect(accept.value.answer).toBe('Platform owns rollout');
      expect(accept.value.answeredAt).toBe('2026-03-01T12:00:00.000Z');
    }

    const retarget = answerDontKnow(baseQuestion({ audience: 'me', status: 'open' }), {
      outcome: { kind: 'retarget', audience: 'owner' },
      answeredBy: 'me',
      clock: fixedClock,
    });
    expect(retarget.ok).toBe(true);
    if (retarget.ok) {
      expect(retarget.value.status).toBe('open');
      expect(retarget.value.audience).toBe('owner');
      expect(retarget.value.answer).toBe("I don't know");
    }

    const noAssumption = answerDontKnow(
      baseQuestion({ assumption: null, blocking: true, audience: 'owner' }),
      {
        outcome: { kind: 'accept_assumption' },
        answeredBy: 'me',
        clock: fixedClock,
      },
    );
    expect(noAssumption.ok).toBe(false);
    if (!noAssumption.ok) {
      expect(noAssumption.error.code).toBe('validation_failed');
    }

    const sameAudience = answerDontKnow(baseQuestion({ audience: 'reporter' }), {
      outcome: { kind: 'retarget', audience: 'reporter' },
      answeredBy: 'me',
      clock: fixedClock,
    });
    expect(sameAudience.ok).toBe(false);
    if (!sameAudience.ok) {
      expect(sameAudience.error.code).toBe('validation_failed');
    }

    for (const status of ['answered', 'assumed', 'withdrawn'] as const) {
      const conflict = answerDontKnow(baseQuestion({ status }), {
        outcome: { kind: 'accept_assumption' },
        answeredBy: 'me',
        clock: fixedClock,
      });
      expect(conflict.ok).toBe(false);
      if (!conflict.ok) {
        expect(conflict.error.code).toBe('conflict');
      }
    }
  });

  it('withdrawQuestion succeeds from open or sent and conflicts on terminal statuses', () => {
    const fromOpen = withdrawQuestion(baseQuestion({ status: 'open' }));
    expect(fromOpen.ok).toBe(true);
    if (fromOpen.ok) {
      expect(fromOpen.value.status).toBe('withdrawn');
    }

    const fromSent = withdrawQuestion(baseQuestion({ status: 'sent' }));
    expect(fromSent.ok).toBe(true);
    if (fromSent.ok) {
      expect(fromSent.value.status).toBe('withdrawn');
    }

    for (const status of ['answered', 'assumed', 'withdrawn'] as const) {
      const conflict = withdrawQuestion(baseQuestion({ status }));
      expect(conflict.ok).toBe(false);
      if (!conflict.ok) {
        expect(conflict.error.code).toBe('conflict');
      }
    }
  });
});
