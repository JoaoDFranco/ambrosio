// SPDX-License-Identifier: Apache-2.0
/**
 * `brain transfer` commands: compile a cited transfer book from one brain, verify it and inject
 * it into the target. Injection into a team brain is a promotion and needs an approval bound to
 * the book hash and the base revision.
 */

import { hashPayload } from '@ambrosio/kernel';
import {
  InjectTransferBookResponse,
  TransferBookSchema,
  TransferVerifyResponse,
  compileValidator,
} from '@ambrosio/schemas';
import type { Command } from 'commander';

import type { CliContext } from '../context.js';

import { requestApproval } from './approval-flow.js';
import { throwOnErr } from './infra-shared.js';
import {
  invalid,
  parseWholeNumber,
  requireBrainScope,
  requireText,
  requireUuid,
} from './platform-support.js';

const bookValidator = compileValidator(TransferBookSchema);
const verifyValidator = compileValidator(TransferVerifyResponse);
const injectValidator = compileValidator(InjectTransferBookResponse);

const TEAM_TARGET = /^team:/;

type NewOptions = { readonly from?: string; readonly to?: string; readonly topic?: string };
type InjectOptions = { readonly baseRev?: string; readonly approval?: string };

function transferTarget(raw: string | undefined): 'personal' | { readonly team: string } {
  const text = requireText(raw, '--to');
  if (text === 'personal') {
    return 'personal';
  }
  if (!TEAM_TARGET.test(text)) {
    return invalid('--to must be personal or team:<scope>', { value: text });
  }
  return { team: requireBrainScope(text, '--to') };
}

async function cmdNew(ctx: CliContext, opts: NewOptions): Promise<void> {
  const body = {
    sourceBrain: requireBrainScope(requireText(opts.from, '--from'), '--from'),
    target: transferTarget(opts.to),
    topic: requireText(opts.topic, '--topic'),
  };
  const client = throwOnErr(await ctx.client());
  const book = throwOnErr(
    await client.request('POST', '/transfer-books', { body, schema: bookValidator }),
  );
  ctx.output.success(
    book,
    () =>
      `transfer book ${book.id}: ${book.sourceBrain} to ${book.targetBrain} on "${book.topic}" (${book.status})`,
  );
}

async function cmdVerify(ctx: CliContext, rawId: string): Promise<void> {
  const id = requireUuid(rawId, 'The transfer book');
  const client = throwOnErr(await ctx.client());
  const verdict = throwOnErr(
    await client.request('POST', '/transfer-books/{id}/verify', {
      params: { id },
      body: {},
      schema: verifyValidator,
    }),
  );
  ctx.output.success(verdict, () => {
    const lines = [
      `${verdict.verified ? 'verified' : 'not verified'}: ${verdict.paragraphCount} paragraphs`,
    ];
    for (const failure of verdict.failures) {
      lines.push(`paragraph ${failure.paragraphId}: ${failure.reason}`);
    }
    return lines.join('\n');
  });
}

async function cmdInject(ctx: CliContext, rawId: string, opts: InjectOptions): Promise<void> {
  const id = requireUuid(rawId, 'The transfer book');
  const client = throwOnErr(await ctx.client());
  const book = throwOnErr(
    await client.request('GET', '/transfer-books/{id}', {
      params: { id },
      schema: bookValidator,
    }),
  );
  let body: Record<string, unknown> = { bookAstSha256: book.bookAstSha256 };
  if (book.targetBrain !== 'personal') {
    const baseRev = parseWholeNumber(
      requireText(opts.baseRev, '--base-rev'),
      '--base-rev',
      0,
      2_147_483_647,
    );
    const payload = { transferId: id, bookAstSha256: book.bookAstSha256, baseRev };
    const grant = throwOnErr(
      await requestApproval(ctx, {
        action: 'brain.promote',
        payload,
        binding: { destination: book.targetBrain },
        approvalId: opts.approval,
      }),
    );
    body = {
      bookAstSha256: book.bookAstSha256,
      baseRev,
      payloadHash: hashPayload(payload),
      approvalId: grant.approvalId,
    };
  }
  const injected = throwOnErr(
    await client.request('POST', '/transfer-books/{id}/inject', {
      params: { id },
      body,
      schema: injectValidator,
    }),
  );
  ctx.output.success(injected, () => {
    const lines = [
      `promoted: ${injected.promoted.length === 0 ? 'none' : injected.promoted.join(', ')}`,
    ];
    for (const blocked of injected.blocked) {
      lines.push(`blocked at stage ${blocked.stage}: ${blocked.item} (${blocked.reason})`);
    }
    if (injected.changesetId !== null) {
      lines.push(`changeset: ${injected.changesetId}`);
    }
    return lines.join('\n');
  });
}

export function registerTransferSubcommands(brain: Command, ctx: CliContext): void {
  const transfer = brain.command('transfer').description('Move cited knowledge between brains');
  transfer
    .command('new')
    .description('Compile a transfer book')
    .requiredOption('--from <brain>', 'Source brain scope')
    .requiredOption('--to <target>', 'personal or team:<scope>')
    .requiredOption('--topic <text>', 'Topic the book covers')
    .action(async (opts: NewOptions) => {
      await cmdNew(ctx, opts);
    });
  transfer
    .command('verify')
    .description('Check that every paragraph is cited and quoted exactly')
    .argument('<id>', 'Transfer book id')
    .action(async (id: string) => {
      await cmdVerify(ctx, id);
    });
  transfer
    .command('inject')
    .description('Inject a verified book into its target; a team target needs an approval')
    .argument('<id>', 'Transfer book id')
    .option('--base-rev <n>', 'Target brain revision (team targets)')
    .option('--approval <id>', 'Approval issued in the console')
    .action(async (id: string, opts: InjectOptions) => {
      await cmdInject(ctx, id, opts);
    });
}
