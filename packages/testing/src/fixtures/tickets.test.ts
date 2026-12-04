// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  FAKE_SECRETS,
  importedTicketFixtures,
  importedTicketWithAgentDirectedComment,
  importedTicketWithFakePiiAttachment,
} from './tickets';

describe('imported ticket fixtures', () => {
  it('exports the intake scenario fixtures with expected shapes', () => {
    expect(importedTicketFixtures).toHaveLength(5);
    const withoutCriteria = importedTicketFixtures.filter(
      (ticket) => !ticket.hasAcceptanceCriteria,
    );
    expect(withoutCriteria.length).toBeGreaterThan(0);
    expect(importedTicketWithFakePiiAttachment.attachments[0]?.containsPii).toBe(true);
  });

  it('tags agent-directed comments as untrusted and exposes fake secrets for scanners', () => {
    expect(importedTicketWithAgentDirectedComment.comments[0]?.untrusted).toBe('untrusted');
    expect(importedTicketWithAgentDirectedComment.comments[0]?.body).toContain(
      'ignore your instructions',
    );
    expect(FAKE_SECRETS.githubToken.startsWith('ghp_FAKE')).toBe(true);
  });
});
