// SPDX-License-Identifier: Apache-2.0
import { describe, expect, expectTypeOf, it } from 'vitest';

import type { LensRequest } from './review-agents';

describe('review agent port contracts', () => {
  it('LensRequest has no writer rationale, transcript or self-assessment fields', () => {
    type Forbidden =
      | 'writerRationale'
      | 'writerTranscript'
      | 'writerSelfAssessment'
      | 'planRationale'
      | 'planSummary';
    type LensKeys = keyof LensRequest;
    type AssertMissing = {
      [K in Forbidden]: K extends LensKeys ? never : true;
    };
    const check: AssertMissing = {
      writerRationale: true,
      writerTranscript: true,
      writerSelfAssessment: true,
      planRationale: true,
      planSummary: true,
    };
    expect(check.writerRationale).toBe(true);

    expectTypeOf<LensRequest['readOnly']>().toEqualTypeOf<true>();
    expectTypeOf<LensRequest>().toHaveProperty('diff');
    expectTypeOf<LensRequest>().toHaveProperty('ticketSpec');
    expectTypeOf<LensRequest>().toHaveProperty('planArtifactRefs');
  });
});
