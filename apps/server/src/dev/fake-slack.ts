// SPDX-License-Identifier: Apache-2.0
// Deterministic in-memory Slack poster for the offline dev mode. Only destinations on its
// allowlist are delivered; anything else is refused before any side effect, as a forbidden
// response.

import type { SlackPostOutcome, SlackPostPayload, SlackPoster } from '@ambrosio/app-platform';

export const FORBIDDEN_STATUS = 403;

export type DeliveredSlackMessage = {
  readonly destination: string;
  readonly text: string;
  readonly idempotencyKey: string;
  readonly ts: string;
};

export class FakeSlack implements SlackPoster {
  private readonly allowlist: ReadonlySet<string>;
  private readonly byKey = new Map<string, DeliveredSlackMessage>();
  readonly delivered: DeliveredSlackMessage[] = [];
  readonly refused: string[] = [];

  constructor(allowedDestinations: readonly string[]) {
    this.allowlist = new Set(allowedDestinations);
  }

  post(payload: SlackPostPayload, idempotencyKey: string): Promise<SlackPostOutcome> {
    const destination = payload.destination.to;
    if (!this.allowlist.has(destination)) {
      this.refused.push(destination);
      return Promise.resolve({
        kind: 'rejected',
        statusCode: FORBIDDEN_STATUS,
        beforeSideEffect: true,
      });
    }
    const previous = this.byKey.get(idempotencyKey);
    if (previous !== undefined) {
      return Promise.resolve(confirmation(previous));
    }
    const message: DeliveredSlackMessage = {
      destination,
      text: payload.text,
      idempotencyKey,
      ts: `1700000000.${String(this.delivered.length + 1).padStart(6, '0')}`,
    };
    this.byKey.set(idempotencyKey, message);
    this.delivered.push(message);
    return Promise.resolve(confirmation(message));
  }
}

function confirmation(message: DeliveredSlackMessage): SlackPostOutcome {
  return {
    kind: 'confirmed',
    ts: message.ts,
    permalink: `https://slack.example.com/archives/${message.destination}/p${message.ts.replace('.', '')}`,
  };
}
