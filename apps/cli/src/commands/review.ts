// SPDX-License-Identifier: Apache-2.0
/**
 * `review` commands: start a review of one pull request and add notes to a colleague review.
 *
 * Reviews are only started and annotated here. Nothing in this module posts a review to the
 * forge; posting stays in the console behind its approval.
 */

import { appError } from '@ambrosio/kernel';
import {
  ExternalReviewResponse,
  PrListResponse,
  ReviewResponse,
  UuidSchema,
  compileValidator,
  validate,
  type ColleagueReviewBrief,
} from '@ambrosio/schemas';
import type { Command } from 'commander';

import type { ApiClient } from '../client.js';
import type { CliContext, CommandModule } from '../context.js';
import { CliExecutionError } from '../program.js';

import { throwOnErr } from './infra-shared.js';

const PR_REFERENCE = /^(?:([^/\s#]+)\/)?([^/\s#]+)#([1-9][0-9]*)$/;
const PR_PAGE_LIMIT = 100;
const PR_MAX_PAGES = 20;
const DEPTHS = ['quick', 'standard', 'deep'] as const;
const DEFAULT_TONE = 'direct';
const DEFAULT_COMMENT_BUDGET = 5;
const NOTE_MAX = 4_000;

const prListValidator = compileValidator(PrListResponse);
const reviewValidator = compileValidator(ReviewResponse);
const externalValidator = compileValidator(ExternalReviewResponse);

type ReviewOptions = {
  readonly brief?: string;
  readonly depth?: string;
};

type ParsedReference = {
  readonly owner: string | undefined;
  readonly repo: string;
  readonly number: number;
};

function invalid(message: string, details?: Record<string, unknown>): never {
  throw new CliExecutionError(appError('validation_failed', message, details));
}

function parseReference(raw: string): ParsedReference {
  const match = PR_REFERENCE.exec(raw.trim());
  if (match === null) {
    return invalid('The pull request must look like <owner>/<repo>#<number> or <repo>#<number>', {
      reference: raw,
    });
  }
  return { owner: match[1], repo: match[2] ?? '', number: Number(match[3]) };
}

function chosenDepth(raw: string | undefined): ColleagueReviewBrief['depth'] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const match = DEPTHS.find((depth) => depth === raw);
  if (match === undefined) {
    return invalid(`--depth must be one of ${DEPTHS.join(', ')}`, { depth: raw });
  }
  return match;
}

function sameRepo(known: string, wanted: ParsedReference): boolean {
  const [owner, name] = known.split('/');
  if (name !== wanted.repo) {
    return false;
  }
  return wanted.owner === undefined || owner === wanted.owner;
}

/**
 * Looks the pull request up among the tracked ones; null means it is not one of the user's own.
 * When the page cap is reached with more pages left the answer is unknown, so it fails closed.
 */
async function findOwnPr(client: ApiClient, wanted: ParsedReference): Promise<number | null> {
  let cursor: string | undefined;
  for (let page = 0; page < PR_MAX_PAGES; page += 1) {
    const listed = throwOnErr(
      await client.request('GET', '/prs', {
        query: { limit: PR_PAGE_LIMIT, cursor },
        schema: prListValidator,
      }),
    );
    const hit = listed.items.find(
      (item) => item.pr.number === wanted.number && sameRepo(item.pr.repo, wanted),
    );
    if (hit !== undefined) {
      return hit.pr.number;
    }
    if (listed.nextCursor === null) {
      return null;
    }
    cursor = listed.nextCursor;
  }
  return invalid('Too many tracked pull requests to tell whether this one is your own', {
    pages: PR_MAX_PAGES,
  });
}

async function cmdReview(ctx: CliContext, reference: string, opts: ReviewOptions): Promise<void> {
  const wanted = parseReference(reference);
  const depth = chosenDepth(opts.depth);
  const focus = opts.brief?.trim();
  if (opts.brief !== undefined && (focus === undefined || focus.length === 0)) {
    invalid('--brief must not be empty');
  }
  const client = throwOnErr(await ctx.client());
  const ownPr = await findOwnPr(client, wanted);

  if (ownPr !== null) {
    if (opts.brief !== undefined || opts.depth !== undefined) {
      invalid('--brief and --depth apply to colleague pull requests only');
    }
    const started = throwOnErr(
      await client.request('POST', '/prs/{id}/reviews', {
        params: { id: ownPr },
        body: {},
        schema: reviewValidator,
      }),
    );
    ctx.output.success(started, () => `review ${started.id} ${started.status} (own pull request)`);
    return;
  }

  if (wanted.owner === undefined) {
    invalid('A colleague pull request needs the full <owner>/<repo>#<number> form', {
      reference,
    });
  }
  const brief: ColleagueReviewBrief = {
    focus: focus === undefined ? [] : [focus],
    depth: depth ?? 'standard',
    tone: DEFAULT_TONE,
    commentBudget: DEFAULT_COMMENT_BUDGET,
    execution: 'off',
  };
  const started = throwOnErr(
    await client.request('POST', '/external-reviews', {
      body: { repo: `${wanted.owner}/${wanted.repo}`, number: wanted.number, brief },
      schema: externalValidator,
    }),
  );
  ctx.output.success(
    started,
    () => `review ${started.id} ${started.status} (colleague pull request, nothing is posted)`,
  );
}

async function cmdReviewNote(ctx: CliContext, review: string, text: string): Promise<void> {
  const id = validate(UuidSchema, review);
  if (!id.ok) {
    invalid('The review must be given as an id');
  }
  const body = text.trim();
  if (body.length === 0 || body.length > NOTE_MAX) {
    invalid(`The note must be 1 to ${NOTE_MAX} characters`);
  }
  const client = throwOnErr(await ctx.client());
  const updated = throwOnErr(
    await client.request('POST', '/external-reviews/{id}/notes', {
      params: { id: review },
      body: { body },
      schema: externalValidator,
    }),
  );
  ctx.output.success(updated, () => `review ${updated.id} ${updated.status}; note added`);
}

export const reviewCommand: CommandModule = {
  name: 'review',
  register(program: Command, ctx: CliContext): void {
    const review = program
      .command('review')
      .description('Start a review of a pull request, or add a note to a colleague review')
      .argument('[reference]', 'Pull request as <owner>/<repo>#<number> or <repo>#<number>')
      .option('--brief <focus>', 'What a colleague review should focus on')
      .option('--depth <depth>', `Colleague review depth: ${DEPTHS.join(', ')}`)
      .action(async (reference: string | undefined, opts: ReviewOptions) => {
        if (reference === undefined) {
          review.help();
          return;
        }
        await cmdReview(ctx, reference, opts);
      });
    review
      .command('note')
      .description('Add a note to a colleague review')
      .argument('<review>', 'Review id')
      .argument('<text>', 'Note text')
      .action(async (reviewId: string, text: string) => {
        await cmdReviewNote(ctx, reviewId, text);
      });
  },
};
