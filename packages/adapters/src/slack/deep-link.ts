// SPDX-License-Identifier: Apache-2.0
// Slack deep links for the copy-and-open delivery path: the app link and the web fallback.

import type { SlackDeepLinks } from '@ambrosio/app-platform';
import type { OutboxDestination } from '@ambrosio/domain-platform';
import { appError, err, ok, type Result } from '@ambrosio/kernel';

export const SLACK_ID_PATTERN = /^[A-Z0-9]{8,12}$/;

/**
 * Builds Slack links from the team id of the workspace configuration. An invalid team id is a
 * programmer error at construction; an invalid destination id returns `validation_failed` from the
 * `try*` methods.
 */
export class SlackDeepLinkBuilder implements SlackDeepLinks {
  private readonly teamId: string;

  constructor(teamId: string) {
    if (!SLACK_ID_PATTERN.test(teamId)) {
      throw new Error('Slack team id must be 8 to 12 upper-case letters or digits');
    }
    this.teamId = teamId;
  }

  tryBuild(destination: OutboxDestination): Result<string> {
    if (!SLACK_ID_PATTERN.test(destination.to)) {
      return err(appError('validation_failed', 'Slack destination id is malformed'));
    }
    const kind = destination.type === 'dm' ? 'user' : 'channel';
    return ok(`slack://${kind}?team=${this.teamId}&id=${destination.to}`);
  }

  tryBuildWeb(destination: OutboxDestination): Result<string> {
    if (!SLACK_ID_PATTERN.test(destination.to)) {
      return err(appError('validation_failed', 'Slack destination id is malformed'));
    }
    return ok(`https://app.slack.com/client/${this.teamId}/${destination.to}`);
  }

  build(destination: OutboxDestination): string {
    const built = this.tryBuild(destination);
    if (!built.ok) {
      throw new Error(built.error.message);
    }
    return built.value;
  }

  buildWeb(destination: OutboxDestination): string {
    const built = this.tryBuildWeb(destination);
    if (!built.ok) {
      throw new Error(built.error.message);
    }
    return built.value;
  }
}
