// SPDX-License-Identifier: Apache-2.0
/**
 * `ticket` commands: start a draft, search tickets and publish a draft to the ticket tracker.
 *
 * Publishing is an external write. The placement is always chosen explicitly, the human approves
 * the exact payload, and the write is sent once with that approval.
 */

import { appError, type AppError } from '@ambrosio/kernel';
import {
  CreateTicketDraftRequest,
  NamespacedKeySchema,
  PublishResultResponse,
  TicketDraftResponse,
  TicketPreviewResponse,
  TicketProviderResponse,
  TicketSearchResponse,
  UuidSchema,
  buildTicketIssueCreateApprovalPayload,
  compileValidator,
  validate,
  type TicketPlacementChoice,
} from '@ambrosio/schemas';
import type { Command } from 'commander';

import type { CliContext, CommandModule } from '../context.js';
import { renderTable } from '../output.js';
import { CliExecutionError } from '../program.js';

import { ensureApprovalPath, isInteractive, requestApproval } from './approval-flow.js';
import { throwOnErr } from './infra-shared.js';

const SEARCH_TEXT_MAX = 200;
const SEARCH_LIMIT_MAX = 100;

const draftValidator = compileValidator(TicketDraftResponse);
const providerValidator = compileValidator(TicketProviderResponse);
const previewValidator = compileValidator(TicketPreviewResponse);
const publishValidator = compileValidator(PublishResultResponse);
const searchValidator = compileValidator(TicketSearchResponse);

type NewOptions = {
  readonly flavour: string;
  readonly site: string;
  readonly project: string;
  readonly intent?: string;
  readonly parentEpic?: string;
};

type SearchOptions = {
  readonly container?: string;
  readonly limit?: string;
  readonly cursor?: string;
};

type PublishOptions = {
  readonly iteration?: string;
  readonly backlog?: boolean;
  /** Commander sets this to false when `--no-iteration-confirmed` is given. */
  readonly iterationConfirmed?: boolean;
  readonly approval?: string;
};

type Placement =
  | { readonly kind: 'iteration'; readonly iterationId: string }
  | { readonly kind: 'backlog' }
  | { readonly kind: 'none' };

function invalid(message: string, details?: Record<string, unknown>): never {
  throw new CliExecutionError(appError('validation_failed', message, details));
}

function fail(error: AppError): never {
  throw new CliExecutionError(error);
}

function draftId(raw: string): string {
  const checked = validate(UuidSchema, raw);
  if (!checked.ok) {
    return invalid('The draft must be given by its id');
  }
  return checked.value;
}

async function cmdTicketNew(ctx: CliContext, opts: NewOptions): Promise<void> {
  const flavour = validate(NamespacedKeySchema, opts.flavour);
  if (!flavour.ok) {
    invalid('--flavour must be a flavour key such as team/feature', { flavour: opts.flavour });
  }
  const body = {
    flavourKey: opts.flavour,
    site: opts.site,
    project: opts.project,
    ...(opts.intent === undefined ? {} : { intent: opts.intent }),
    ...(opts.parentEpic === undefined ? {} : { parentEpicKey: opts.parentEpic }),
  };
  const checked = validate(CreateTicketDraftRequest, body);
  if (!checked.ok) {
    return fail(checked.error);
  }
  const client = throwOnErr(await ctx.client());
  const draft = throwOnErr(
    await client.request('POST', '/ticket-drafts', {
      body: checked.value,
      schema: draftValidator,
    }),
  );
  ctx.output.success(draft, () => `draft ${draft.id} (${draft.status}) from ${draft.flavourKey}`);
}

async function cmdTicketSearch(ctx: CliContext, text: string, opts: SearchOptions): Promise<void> {
  const query = text.trim();
  if (query.length === 0 || query.length > SEARCH_TEXT_MAX) {
    invalid(`The search text must be 1 to ${SEARCH_TEXT_MAX} characters`);
  }
  let limit: number | undefined;
  if (opts.limit !== undefined) {
    limit = Number(opts.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > SEARCH_LIMIT_MAX) {
      invalid(`--limit must be a whole number from 1 to ${SEARCH_LIMIT_MAX}`);
    }
  }
  const client = throwOnErr(await ctx.client());
  const found = throwOnErr(
    await client.request('GET', '/tickets', {
      query: { text: query, container: opts.container, limit, cursor: opts.cursor },
      schema: searchValidator,
    }),
  );
  ctx.output.success(found, () => {
    const table = renderTable(
      found.items.map((issue) => ({
        key: issue.externalKey,
        status: issue.statusCategory,
        kind: issue.kind,
        title: issue.title,
      })),
      [
        { header: 'Key', key: 'key' },
        { header: 'Status', key: 'status' },
        { header: 'Kind', key: 'kind' },
        { header: 'Title', key: 'title' },
      ],
      { useColor: ctx.output.useColor },
    );
    return found.nextCursor === null ? table : `${table}\nnext page: --cursor ${found.nextCursor}`;
  });
}

/** Placement is never defaulted: exactly one of the three flags must name where the ticket lands. */
function chosenPlacement(opts: PublishOptions): Placement {
  const chosen: Placement[] = [];
  if (opts.iteration !== undefined) {
    if (opts.iteration.trim().length === 0) {
      invalid('--iteration needs an iteration id');
    }
    chosen.push({ kind: 'iteration', iterationId: opts.iteration });
  }
  if (opts.backlog === true) {
    chosen.push({ kind: 'backlog' });
  }
  if (opts.iterationConfirmed === false) {
    chosen.push({ kind: 'none' });
  }
  const [only] = chosen;
  if (only === undefined || chosen.length > 1) {
    return invalid(
      'Choose exactly one placement: --iteration <id>, --backlog or --no-iteration-confirmed',
    );
  }
  return only;
}

function describeIterations(
  iterations: TicketPreviewResponse['iterationOptions'],
  boardName: string,
): string {
  if (iterations.length === 0) {
    return `Board ${boardName} offers no iterations.\n`;
  }
  const lines = iterations.map(
    (iteration) =>
      `${iteration.state === 'active' ? '*' : ' '} ${iteration.name} (${iteration.state}) id: ${iteration.id}`,
  );
  return [
    `Iterations on ${boardName}; the active one is marked with * and is never chosen for you:`,
    ...lines.map((line) => `  ${line}`),
    '',
  ].join('\n');
}

function placementChoice(
  placement: Placement,
  boardId: string,
  preview: TicketPreviewResponse,
): TicketPlacementChoice {
  switch (placement.kind) {
    case 'iteration': {
      const offered = preview.iterationOptions.find(
        (iteration) => iteration.id === placement.iterationId,
      );
      if (offered === undefined || offered.state === 'closed') {
        return invalid('The board does not offer that iteration for new tickets', {
          iteration: placement.iterationId,
          offered: preview.iterationOptions
            .filter((iteration) => iteration.state !== 'closed')
            .map((iteration) => iteration.id),
        });
      }
      return { kind: 'sprint', boardId, sprintId: placement.iterationId };
    }
    case 'backlog':
      if (preview.allowBacklog !== true) {
        return fail(
          appError('precondition_failed', 'This board does not allow publishing to the backlog', {
            hint: 'Choose an iteration with --iteration <id>',
          }),
        );
      }
      return { kind: 'backlog', boardId };
    case 'none':
      return { kind: 'kanban', boardId, confirmNoSprint: true };
    default: {
      const exhaustive: never = placement;
      return exhaustive;
    }
  }
}

async function cmdTicketPublish(
  ctx: CliContext,
  rawDraft: string,
  opts: PublishOptions,
): Promise<void> {
  const id = draftId(rawDraft);
  const placement = chosenPlacement(opts);
  throwOnErr(ensureApprovalPath(ctx, opts.approval));

  const client = throwOnErr(await ctx.client());
  const draft = throwOnErr(
    await client.request('GET', '/ticket-drafts/{id}', {
      params: { id },
      schema: draftValidator,
    }),
  );
  if (draft.status === 'published' || draft.status === 'publishing') {
    fail(
      appError('conflict', `This draft is already ${draft.status}`, {
        ...(draft.issueKey === undefined ? {} : { issueKey: draft.issueKey }),
      }),
    );
  }
  if (draft.status === 'abandoned') {
    fail(appError('precondition_failed', 'This draft was abandoned'));
  }
  if (draft.childDraftIds.length > 0) {
    fail(
      appError('unsupported', 'Publishing a draft with child drafts is done in the console', {
        childDrafts: draft.childDraftIds.length,
      }),
    );
  }

  const provider = throwOnErr(
    await client.request('GET', '/ticket-provider', {
      query: { project: draft.project },
      schema: providerValidator,
    }),
  );
  if (provider.id === 'none') {
    fail(
      appError(
        'unsupported_in_none_mode',
        'Tickets cannot be published while the ticket provider is none',
      ),
    );
  }
  if (!provider.capabilities.publish) {
    fail(appError('unsupported', `The ${provider.label} provider cannot publish tickets`));
  }

  const preview = throwOnErr(
    await client.request('GET', '/ticket-drafts/{id}/preview', {
      params: { id },
      schema: previewValidator,
    }),
  );
  const resolution = preview.boardResolution;
  if (resolution === undefined) {
    return fail(appError('precondition_failed', 'The preview did not name a board'));
  }
  if (resolution.kind === 'ask') {
    return fail(appError('precondition_failed', resolution.reason));
  }
  const choice = placementChoice(placement, resolution.boardId, preview);
  if (isInteractive(ctx)) {
    ctx.output.writeErr(describeIterations(preview.iterationOptions, resolution.boardName));
  }

  const container = draft.spec.target.container;
  const payload = buildTicketIssueCreateApprovalPayload({
    draft,
    preview,
    provider: provider.id,
    container,
    placement: choice,
    childDraftIds: [],
    saveIterationAsDefault: false,
  });
  const grant = throwOnErr(
    await requestApproval(ctx, {
      action: 'ticket.issue.create',
      payload,
      binding: { destination: `${provider.id}:${container}` },
      approvalId: opts.approval,
    }),
  );

  const published = throwOnErr(
    await client.request('POST', '/ticket-drafts/{id}/publish', {
      params: { id },
      body: { payloadHash: grant.payloadHash, approvalId: grant.approvalId, placement: choice },
      schema: publishValidator,
    }),
  );
  const unresolved = [published.create, published.place].some(
    (step) =>
      step !== undefined && (step.status === 'unknown' || step.needsRecoveryConfirmation === true),
  );
  if (unresolved) {
    fail(
      appError(
        'unknown_outcome',
        'The tracker did not confirm the result; check it and confirm in the console before trying again',
        { ...(published.issueKey === undefined ? {} : { issueKey: published.issueKey }) },
      ),
    );
  }
  if (published.create.status === 'failed' || published.place?.status === 'failed') {
    fail(
      appError('external_failed', 'The tracker rejected the write', {
        create: published.create.status,
        ...(published.place === undefined ? {} : { place: published.place.status }),
      }),
    );
  }
  ctx.output.success(published, () => {
    const steps = [`create: ${published.create.status}`];
    if (published.place !== undefined) {
      steps.push(`place: ${published.place.status}`);
    }
    return `published ${published.issueKey ?? '(key pending)'} (${steps.join(', ')})`;
  });
}

export const ticketCommands: CommandModule = {
  name: 'ticket',
  register(program: Command, ctx: CliContext): void {
    const ticket = program.command('ticket').description('Draft, search and publish tickets');

    ticket
      .command('new')
      .description('Start a ticket draft from a flavour')
      .requiredOption('--flavour <key>', 'Flavour key of the ticket')
      .requiredOption('--site <site>', 'Ticket site the draft targets')
      .requiredOption('--project <project>', 'Project the draft belongs to')
      .option('--intent <text>', 'What the ticket should achieve')
      .option('--parent-epic <key>', 'Key of the parent epic')
      .action(async (opts: NewOptions) => {
        await cmdTicketNew(ctx, opts);
      });

    ticket
      .command('search')
      .description('Search tickets by text')
      .argument('<query>', 'Text to search for')
      .option('--container <container>', 'Limit the search to one container')
      .option('--limit <n>', `Page size, up to ${SEARCH_LIMIT_MAX}`)
      .option('--cursor <cursor>', 'Continue from the cursor of a previous page')
      .action(async (query: string, opts: SearchOptions) => {
        await cmdTicketSearch(ctx, query, opts);
      });

    ticket
      .command('publish')
      .description('Publish a draft after you approve the exact payload')
      .argument('<draft>', 'Draft id')
      .option('--iteration <id>', 'Place the ticket in this iteration')
      .option('--backlog', 'Place the ticket in the backlog')
      .option('--no-iteration-confirmed', 'Confirm the ticket goes on a board without iterations')
      .option('--approval <id>', 'Use an approval issued in the console')
      .action(async (draft: string, opts: PublishOptions) => {
        await cmdTicketPublish(ctx, draft, opts);
      });
  },
};
