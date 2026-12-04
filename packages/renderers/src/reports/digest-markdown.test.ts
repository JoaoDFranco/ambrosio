// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { isErr, isOk } from '@ambrosio/kernel';

import { renderDigestMarkdown, type DigestRenderInput } from './digest-markdown';

describe('renderDigestMarkdown', () => {
  it('renders a daily digest with sections in digest order and omits empty sections', () => {
    const input: DigestRenderInput = {
      kind: 'daily',
      sections: {
        mergedPrsInWatchedAreas: {
          items: [
            {
              id: 'm1',
              statement: 'Merged analytics fix',
              references: [{ kind: 'pr', repo: 'org/repo', number: 42 }],
            },
          ],
        },
        prGraph: { items: [] },
        myRunsAndReviews: {
          items: [
            {
              id: 'r1',
              statement: 'Reviewed dependency bump',
              references: [{ kind: 'run', id: 'run_9' }],
            },
          ],
        },
      },
    };

    const result = renderDigestMarkdown(input);
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    const mergedIndex = result.value.indexOf('## Merged PRs in watched areas');
    const runsIndex = result.value.indexOf('## My runs and reviews');
    expect(mergedIndex).toBeGreaterThan(-1);
    expect(runsIndex).toBeGreaterThan(mergedIndex);
    expect(result.value).not.toContain('## PR graph');
    expect(result.value.endsWith('\n')).toBe(true);
  });

  it('rejects an item without any unit, pull request, run or event reference with validation_failed', () => {
    const result = renderDigestMarkdown({
      kind: 'daily',
      sections: {
        notesIngested: {
          items: [{ id: 'missing-refs', statement: 'Orphan note', references: [] }],
        },
      },
    });
    expect(isErr(result)).toBe(true);
    if (!isErr(result)) {
      return;
    }
    expect(result.error.code).toBe('validation_failed');
    expect(result.error.details?.itemId).toBe('missing-refs');
  });

  it('weekly digest includes ecosystem drift and weekly cost from input numbers verbatim', () => {
    const result = renderDigestMarkdown({
      kind: 'weekly',
      sections: {
        ecosystemDrift: {
          statistics: [{ label: 'New repos indexed', value: '3' }],
        },
        weeklyCost: {
          statistics: [{ label: 'USD spent', value: '128.40' }],
        },
      },
    });
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    expect(result.value).toContain('New repos indexed: 3');
    expect(result.value).toContain('USD spent: 128.40');
    const driftIndex = result.value.indexOf('## Ecosystem drift');
    const costIndex = result.value.indexOf('## Weekly cost');
    expect(driftIndex).toBeGreaterThan(-1);
    expect(costIndex).toBeGreaterThan(driftIndex);
  });

  it('escapes raw HTML in item text and is byte-identical across two renders', () => {
    const input: DigestRenderInput = {
      kind: 'daily',
      sections: {
        learningCards: {
          items: [
            {
              id: 'x1',
              statement: '<script>alert(1)</script>',
              references: [{ kind: 'unit', ref: 'topic/card@r1' }],
            },
          ],
        },
      },
    };
    const first = renderDigestMarkdown(input);
    const second = renderDigestMarkdown(input);
    expect(isOk(first)).toBe(true);
    expect(isOk(second)).toBe(true);
    if (!isOk(first) || !isOk(second)) {
      return;
    }
    expect(first.value).toContain('&lt;script>alert(1)&lt;/script>');
    expect(first.value).toBe(second.value);
  });
});
