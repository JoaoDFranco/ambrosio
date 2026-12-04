// SPDX-License-Identifier: Apache-2.0
/**
 * `source event` and `privacy purge` commands. A source event records that material was deleted,
 * corrected, reclassified or narrowed; a purge erases a source and needs an approval.
 */

import { appError } from '@ambrosio/kernel';
import {
  CLASSIFICATIONS,
  PrivacyPurgeResponse,
  SOURCE_EVENT_REQUEST_KINDS,
  SourceEventSchema,
  UuidSchema,
  compileValidator,
  validate,
  type Classification,
} from '@ambrosio/schemas';
import type { Command } from 'commander';

import type { CliContext, CommandModule } from '../context.js';
import { CliExecutionError } from '../program.js';

import { requestApproval } from './approval-flow.js';
import { throwOnErr } from './infra-shared.js';

const DEFAULT_REASON = 'Recorded from the command line';
const DETAIL_MAX = 2_000;

const eventValidator = compileValidator(SourceEventSchema);
const purgeValidator = compileValidator(PrivacyPurgeResponse);

type EventOptions = {
  readonly kind?: string;
  readonly detail?: string;
  readonly classification?: string;
};
type PurgeOptions = { readonly approval?: string };

function invalid(message: string, details?: Record<string, unknown>): never {
  throw new CliExecutionError(appError('validation_failed', message, details));
}

function eventBody(opts: EventOptions): Record<string, unknown> {
  const kind = SOURCE_EVENT_REQUEST_KINDS.find((value) => value === opts.kind);
  if (kind === undefined) {
    return invalid(`--kind must be one of ${SOURCE_EVENT_REQUEST_KINDS.join(', ')}`, {
      kind: opts.kind,
    });
  }
  const reason = (opts.detail ?? DEFAULT_REASON).trim();
  if (reason.length === 0 || reason.length > DETAIL_MAX) {
    invalid(`--detail must be 1 to ${DETAIL_MAX} characters`);
  }
  const needsClassification = kind === 'reclassified' || kind === 'access_narrowed';
  if (!needsClassification) {
    if (opts.classification !== undefined) {
      invalid('--classification applies to reclassified and access_narrowed events only');
    }
    return { kind, reason };
  }
  const classification: Classification | undefined = CLASSIFICATIONS.find(
    (value) => value === opts.classification,
  );
  if (classification === undefined) {
    return invalid(`--classification must be one of ${CLASSIFICATIONS.join(', ')} for ${kind}`);
  }
  return { kind, newClassification: classification, reason };
}

async function cmdSourceEvent(
  ctx: CliContext,
  sourceId: string,
  opts: EventOptions,
): Promise<void> {
  if (!validate(UuidSchema, sourceId).ok) {
    invalid('The source must be given as an id', { sourceId });
  }
  const body = eventBody(opts);
  const client = throwOnErr(await ctx.client());
  const recorded = throwOnErr(
    await client.request('POST', '/sources/{id}/events', {
      params: { id: sourceId },
      body,
      schema: eventValidator,
    }),
  );
  ctx.output.success(
    recorded,
    () => `source event ${recorded.id} (${recorded.kind}) recorded at ${recorded.recordedAt}`,
  );
}

async function cmdPrivacyPurge(ctx: CliContext, target: string, opts: PurgeOptions): Promise<void> {
  const trimmed = target.trim();
  if (!validate(UuidSchema, trimmed).ok) {
    invalid('The purge target must be a source id');
  }
  const client = throwOnErr(await ctx.client());
  const grant = throwOnErr(
    await requestApproval(ctx, {
      action: 'privacy.purge',
      payload: { target: trimmed },
      binding: { destination: trimmed },
      approvalId: opts.approval,
    }),
  );
  const purged = throwOnErr(
    await client.request('POST', '/privacy/purge', {
      body: { target: trimmed, approvalId: grant.approvalId },
      schema: purgeValidator,
    }),
  );
  ctx.output.success(purged, () =>
    [
      `purge of ${purged.target}: ${purged.status} at ${purged.purgedAt}`,
      `units affected: ${purged.unitsAffected}`,
      `residual stores: ${purged.residualStores.join(', ') || 'none'}`,
    ].join('\n'),
  );
}

export const sourceCommand: CommandModule = {
  name: 'source',
  register(program: Command, ctx: CliContext): void {
    const source = program.command('source').description('Knowledge sources');
    source
      .command('event')
      .description('Record that a source was deleted, corrected, reclassified or narrowed')
      .argument('<source-id>', 'Source id')
      .requiredOption('--kind <kind>', `Event kind: ${SOURCE_EVENT_REQUEST_KINDS.join(', ')}`)
      .option('--detail <text>', 'Why the event happened')
      .option('--classification <level>', 'New classification for reclassified and access_narrowed')
      .action(async (sourceId: string, opts: EventOptions) => {
        await cmdSourceEvent(ctx, sourceId, opts);
      });
  },
};

export const privacyCommand: CommandModule = {
  name: 'privacy',
  register(program: Command, ctx: CliContext): void {
    const privacy = program.command('privacy').description('Privacy operations');
    privacy
      .command('purge')
      .description('Erase a source and everything derived from it (needs approval)')
      .argument('<target>', 'Source id to purge')
      .option('--approval <id>', 'Approval issued in the console')
      .action(async (target: string, opts: PurgeOptions) => {
        await cmdPrivacyPurge(ctx, target, opts);
      });
  },
};
