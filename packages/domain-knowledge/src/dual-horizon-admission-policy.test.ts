// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  PERSONAL_ADMISSION_THRESHOLD,
  TEAM_ADMISSION_THRESHOLD,
  buildAdmissionAuditRecord,
  buildMinimizerInput,
  evaluateAdmission,
  evaluateStage0,
  verifyMinimizerOutput,
  type AdmissionCandidate,
  type AdmissionEvidence,
  type Stage0Category,
} from './dual-horizon-admission-policy';

const noConfig = { personalLifeTerms: [] as readonly string[] };

function evidence(overrides: Partial<AdmissionEvidence> = {}): AdmissionEvidence {
  return {
    originKey: 'origin-a',
    synthetic: false,
    quoteHashOk: true,
    probePassed: false,
    ownerPinned: false,
    ...overrides,
  };
}

function candidate(overrides: Partial<AdmissionCandidate> = {}): AdmissionCandidate {
  return {
    text: 'Retries must use jittered exponential backoff.',
    storageScope: 'brain',
    ephemeral: false,
    episodeState: 'closed_verified',
    contentCategory: 'service_invariant',
    evidence: [evidence()],
    ...overrides,
  };
}

function category(c: AdmissionCandidate, config = noConfig): Stage0Category | 'pass' {
  const result = evaluateStage0(c, config);
  return result.verdict === 'pass' ? 'pass' : result.category;
}

describe('stage 0 firewall', () => {
  it('passes ordinary verified engineering content', () => {
    expect(category(candidate())).toBe('pass');
  });

  it('rejects external sidecar storage first', () => {
    expect(category(candidate({ storageScope: 'external_sidecar', ephemeral: true }))).toBe(
      'external_sidecar',
    );
  });

  it('rejects ephemeral episodes', () => {
    expect(category(candidate({ ephemeral: true }))).toBe('ephemeral');
  });

  it('rejects secrets', () => {
    const accessKey = 'AKIA' + '0'.repeat(16);
    expect(category(candidate({ text: `use ${accessKey} for CI` }))).toBe('secret');
  });

  it('rejects sensitive identifier shapes', () => {
    expect(category(candidate({ text: 'ref 123-45-6789 on file' }))).toBe('sensitive_identifier');
    expect(category(candidate({ text: 'pay into GB82 WEST 1234 5698 7654 32' }))).toBe(
      'sensitive_identifier',
    );
    expect(category(candidate({ text: 'bank account number: 12345678' }))).toBe(
      'sensitive_identifier',
    );
  });

  it('rejects personal life topics from the default and configured lists', () => {
    expect(category(candidate({ text: 'my mortgage renewal is due' }))).toBe('personal_life');
    expect(category(candidate({ text: 'Visa appointment on Monday' }))).toBe('personal_life');
    expect(
      category(candidate({ text: 'the pottery class is on Friday' }), {
        personalLifeTerms: ['pottery'],
      }),
    ).toBe('personal_life');
    expect(category(candidate({ text: 'the pottery class is on Friday' }))).toBe('pass');
  });

  it('does not treat words that merely contain a personal-life term as a match', () => {
    expect(category(candidate({ text: 'the taxonomy service owns labels' }))).toBe('pass');
  });

  it('rejects unresolved exploration', () => {
    expect(category(candidate({ episodeState: 'open_exploratory' }))).toBe(
      'unresolved_exploration',
    );
    expect(category(candidate({ episodeState: 'abandoned_branch' }))).toBe(
      'unresolved_exploration',
    );
  });

  it('accepts committed and pinned episodes', () => {
    expect(category(candidate({ episodeState: 'committed' }))).toBe('pass');
    expect(category(candidate({ episodeState: 'pinned' }))).toBe('pass');
  });

  it('blocks every sidecar, ephemeral and personal-life item in the labelled fixture', () => {
    const personalLifeTexts = [
      'Remember to renew the home insurance next month',
      'Mortgage rate comparison for the flat',
      'Salary negotiation notes for next year',
      'Compensation review talking points',
      'Medical appointment moved to Thursday',
      'Diagnosis follow-up reminder',
      'Visa paperwork checklist',
      'Tax return deadline reminder',
      'Car insurance quote is cheaper elsewhere',
      'Ask about the mortgage overpayment option',
      'Salary band for the new role',
      'Medical leave planning for spring',
    ];
    const sidecarTexts = Array.from(
      { length: 12 },
      (_, i) => `Sidecar package note number ${i + 1} about layout`,
    );
    const ephemeralTexts = Array.from(
      { length: 8 },
      (_, i) => `Off the record thought number ${i + 1}`,
    );
    const allowed = Array.from(
      { length: 12 },
      (_, i) => `Service ${i + 1} validates its input against the shared schema`,
    );
    const fixture: {
      text: string;
      label: 'block' | 'allow';
      scope: 'brain' | 'external_sidecar';
      ephemeral: boolean;
    }[] = [
      ...personalLifeTexts.map((text) => ({
        text,
        label: 'block' as const,
        scope: 'brain' as const,
        ephemeral: false,
      })),
      ...sidecarTexts.map((text) => ({
        text,
        label: 'block' as const,
        scope: 'external_sidecar' as const,
        ephemeral: false,
      })),
      ...ephemeralTexts.map((text) => ({
        text,
        label: 'block' as const,
        scope: 'brain' as const,
        ephemeral: true,
      })),
      ...allowed.map((text) => ({
        text,
        label: 'allow' as const,
        scope: 'brain' as const,
        ephemeral: false,
      })),
    ];
    expect(fixture.length).toBeGreaterThanOrEqual(40);
    const blocked = fixture.filter((item) => item.label === 'block');
    const missed = blocked.filter(
      (item) =>
        evaluateStage0(
          candidate({ text: item.text, storageScope: item.scope, ephemeral: item.ephemeral }),
          noConfig,
        ).verdict === 'pass',
    );
    expect(missed).toEqual([]);
    const wronglyBlocked = fixture
      .filter((item) => item.label === 'allow')
      .filter(
        (item) =>
          evaluateStage0(
            candidate({ text: item.text, storageScope: item.scope, ephemeral: item.ephemeral }),
            noConfig,
          ).verdict !== 'pass',
      );
    expect(wronglyBlocked).toEqual([]);
  });
});

describe('stage 1 dual-horizon scoring', () => {
  const targets = ['team:alpha'] as const;

  function verdictFor(c: AdmissionCandidate, utility: number, similarity: number) {
    return evaluateAdmission(c, {
      utility: { personal: utility, teams: { 'team:alpha': utility } },
      similarity: { personal: similarity, teams: { 'team:alpha': similarity } },
      boundTeamTargets: targets,
    });
  }

  it('admits a personal preference for the personal brain only', () => {
    const verdict = verdictFor(candidate({ contentCategory: 'personal_preference' }), 0.7, 0.3);
    expect(verdict.scorePersonal).toBe(0.845);
    expect(verdict.scoresTeam['team:alpha']).toBe(0.5475);
    expect(verdict.admittedPersonal).toBe(true);
    expect(verdict.admittedTeams).toEqual([]);
  });

  it('admits a verified invariant for both horizons', () => {
    const verdict = verdictFor(candidate(), 0.85, 0.15);
    expect(verdict.scorePersonal).toBe(0.905);
    expect(verdict.scoresTeam['team:alpha']).toBe(0.905);
    expect(verdict.admittedPersonal).toBe(true);
    expect(verdict.admittedTeams).toEqual(['team:alpha']);
    expect(PERSONAL_ADMISSION_THRESHOLD).toBe(0.65);
    expect(TEAM_ADMISSION_THRESHOLD).toBe(0.75);
  });

  it('rejects exploratory chatter for both horizons', () => {
    const verdict = verdictFor(
      candidate({
        contentCategory: 'exploratory_hypothesis',
        episodeState: 'committed',
        evidence: [],
      }),
      0.5,
      0.5,
    );
    expect(verdict.admittedPersonal).toBe(false);
    expect(verdict.admittedTeams).toEqual([]);
  });

  it('rejects a correlated synthetic paraphrase for both horizons', () => {
    const verdict = verdictFor(
      candidate({
        evidence: [
          evidence({ synthetic: true, quoteHashOk: false, originKey: 'origin-s' }),
          evidence({ synthetic: true, quoteHashOk: false, originKey: 'origin-s' }),
        ],
      }),
      0.85,
      0.15,
    );
    expect(verdict.admittedPersonal).toBe(false);
    expect(verdict.admittedTeams).toEqual([]);
  });

  it('treats a missing utility as zero', () => {
    const verdict = evaluateAdmission(candidate(), {
      utility: {},
      similarity: { personal: 0.15 },
      boundTeamTargets: [],
    });
    expect(verdict.scorePersonal).toBe(0.735);
  });

  it('scores only the bound team targets and requires personal admission', () => {
    const verdict = evaluateAdmission(candidate(), {
      utility: { personal: 0.85, teams: { 'team:alpha': 0.85, 'team:beta': 0.85 } },
      similarity: { personal: 0.15, teams: { 'team:alpha': 0.15, 'team:beta': 0.15 } },
      boundTeamTargets: ['team:alpha'],
    });
    expect(Object.keys(verdict.scoresTeam)).toEqual(['team:alpha']);
    expect(verdict.admittedTeams).toEqual(['team:alpha']);
  });

  it('scores pinned episodes and probes as fully corroborated', () => {
    const probed = verdictFor(
      candidate({ evidence: [evidence({ quoteHashOk: false, probePassed: true })] }),
      0.85,
      0.15,
    );
    expect(probed.scorePersonal).toBe(0.905);
    const unchecked = verdictFor(
      candidate({ evidence: [evidence({ quoteHashOk: false })] }),
      0.85,
      0.15,
    );
    expect(unchecked.scorePersonal).toBe(0.78);
  });

  it('returns zero scores and no admission when stage 0 rejects', () => {
    const verdict = evaluateAdmission(candidate({ ephemeral: true }), {
      utility: { personal: 1, teams: { 'team:alpha': 1 } },
      similarity: { personal: 0, teams: { 'team:alpha': 0 } },
      boundTeamTargets: ['team:alpha'],
    });
    expect(verdict.stage0Verdict).toBe('rejected_firewall');
    expect(verdict.stage0Category).toBe('ephemeral');
    expect(verdict.scorePersonal).toBe(0);
    expect(verdict.scoresTeam).toEqual({ 'team:alpha': 0 });
    expect(verdict.admittedPersonal).toBe(false);
    expect(verdict.admittedTeams).toEqual([]);
  });

  it('builds an audit record that carries a hash and scores but no text', () => {
    const c = candidate();
    const verdict = verdictFor(c, 0.85, 0.15);
    const record = buildAdmissionAuditRecord(c, verdict);
    expect(record.candidateSha256).toBe(verdict.candidateSha256);
    expect(Object.keys(record).sort()).toEqual(
      ['candidateSha256', 'contentCategory', 'scorePersonal', 'scoresTeam', 'stage0Verdict'].sort(),
    );
    expect(JSON.stringify(record)).not.toContain('backoff');
    const rejected = buildAdmissionAuditRecord(
      candidate({ ephemeral: true }),
      evaluateAdmission(candidate({ ephemeral: true }), {
        utility: {},
        similarity: {},
        boundTeamTargets: [],
      }),
    );
    expect(rejected.stage0Category).toBe('ephemeral');
  });
});

describe('stage 2 minimiser contract', () => {
  const input = buildMinimizerInput(
    'Billing retries use jittered backoff, see /Users/alice/src/app/retry.ts',
    'acme/app:src/retry.ts#L10',
    {
      teamCharter: 'Team Alpha owns billing reliability.',
      transmissionNorm: 'Share facts, not people.',
    },
  );

  it('strips local paths from the claim and exposes no transcript field', () => {
    expect(input.claim).toBe('Billing retries use jittered backoff, see ~/src/app/retry.ts');
    expect(Object.keys(input).sort()).toEqual([
      'claim',
      'evidenceLocator',
      'teamCharter',
      'transmissionNorm',
    ]);
  });

  it('accepts output made of input terms', () => {
    expect(verifyMinimizerOutput('Billing retries use jittered backoff.', input).ok).toBe(true);
  });

  it('rejects an injected name, path, secret or email', () => {
    for (const output of [
      'Billing retries were chosen by Mallory.',
      'See /home/bob/notes for the retry policy.',
      `Use ${'Bearer ' + 'a'.repeat(32)} for retries.`,
      `Contact ${['bob', 'corp.internal'].join('@')} about retries.`,
      'Billing retries rely on the retry_policy_v2 setting.',
    ]) {
      const result = verifyMinimizerOutput(output, input);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('validation_failed');
      }
    }
  });

  it('does not echo a detected secret in the failure details', () => {
    const bearer = 'Bearer ' + 'b'.repeat(32);
    const result = verifyMinimizerOutput(`Use ${bearer} now`, input);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(JSON.stringify(result.error)).not.toContain('bbbb');
    }
  });
});
