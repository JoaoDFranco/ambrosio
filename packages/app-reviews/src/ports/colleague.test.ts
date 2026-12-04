// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

const FORBIDDEN_PORT_FIELD = /author|reviewer|person|score/i;
const PORTS_DIR = dirname(fileURLToPath(import.meta.url));

describe('colleague review ports', () => {
  it('repository, checkout, agents and learning sink types expose no author, person or score fields', () => {
    const source = readFileSync(join(PORTS_DIR, 'colleague.ts'), 'utf8');
    const exportedTypes = [
      'StoredExternalReview',
      'StoredReviewNote',
      'StoredReviewCommentDraft',
      'StoredColleagueFinding',
      'ColleagueCheckoutResult',
      'LensRunInput',
      'DraftCommentsInput',
      'LearningHumanSignal',
      'LearningBagSignal',
    ];
    for (const name of exportedTypes) {
      expect(name).not.toMatch(FORBIDDEN_PORT_FIELD);
    }
    expect(source.includes('author')).toBe(false);
    expect(source.includes('score')).toBe(false);
    expect(source).toMatch(/from '\.\/github\.js'/);
    expect(source).not.toMatch(/own-review/i);
  });

  it('depends only on the shared GitHub port types from the reviews github module', () => {
    const source = readFileSync(join(PORTS_DIR, 'colleague.ts'), 'utf8');
    expect(source).toMatch(/GitHubPort/);
    expect(source).toMatch(/PrRepository/);
  });

  it('app-reviews sources import the domain package only through its public entry point', () => {
    const srcDir = join(PORTS_DIR, '..');
    const files = [
      join(srcDir, 'colleague-review.ts'),
      join(srcDir, 'colleague-review.test.ts'),
      join(PORTS_DIR, 'colleague.ts'),
    ];
    for (const file of files) {
      expect(readFileSync(file, 'utf8')).not.toMatch(/from '(\.\.\/)+domain-reviews\//);
    }
  });

  it('domain-reviews exposes the colleague and review round modules from its index', async () => {
    const domain = await import('@ambrosio/domain-reviews');
    for (const name of [
      'classifyAgentConfigChanges',
      'resolveBrief',
      'buildPostedReviewPayload',
      'createDraft',
      'assertNoPersonFields',
      'markAlreadyRaised',
      'startRound',
    ]) {
      expect(typeof (domain as Record<string, unknown>)[name]).toBe('function');
    }
  });
});
