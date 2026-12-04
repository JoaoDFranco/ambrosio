// SPDX-License-Identifier: Apache-2.0
/** `decision` commands: trace the causal chain of a decision and look up precedents. */

import { appError } from '@ambrosio/kernel';
import {
  DECISION_TRACE_DIRECTIONS,
  DecisionChainResponse,
  DecisionPrecedentsResponse,
  NamespacedKeySchema,
  compileValidator,
  validate,
} from '@ambrosio/schemas';
import type { Command } from 'commander';

import type { CliContext, CommandModule } from '../context.js';
import { renderTable } from '../output.js';
import { CliExecutionError } from '../program.js';

import { throwOnErr } from './infra-shared.js';

const LIMIT_MAX = 20;

const chainValidator = compileValidator(DecisionChainResponse);
const precedentsValidator = compileValidator(DecisionPrecedentsResponse);

type TraceOptions = { readonly direction?: string };
type PrecedentOptions = { readonly limit?: string };

function invalid(message: string, details?: Record<string, unknown>): never {
  throw new CliExecutionError(appError('validation_failed', message, details));
}

async function cmdTrace(ctx: CliContext, key: string, opts: TraceOptions): Promise<void> {
  if (!validate(NamespacedKeySchema, key).ok) {
    invalid('The decision key must look like namespace/name', { key });
  }
  const direction = DECISION_TRACE_DIRECTIONS.find(
    (value) => value === (opts.direction ?? 'upstream'),
  );
  if (direction === undefined) {
    return invalid(`--direction must be one of ${DECISION_TRACE_DIRECTIONS.join(', ')}`, {
      direction: opts.direction,
    });
  }
  const client = throwOnErr(await ctx.client());
  const chain = throwOnErr(
    await client.request('GET', '/decisions/{key}/chain', {
      params: { key },
      query: { direction },
      schema: chainValidator,
    }),
  );
  ctx.output.success(chain, () =>
    renderTable(
      chain.nodes.map((node) => ({
        depth: node.depth,
        unit: node.unitKey,
        kind: node.causalKind,
        path: node.path.join(' > '),
      })),
      [
        { header: 'Depth', key: 'depth' },
        { header: 'Unit', key: 'unit' },
        { header: 'Link', key: 'kind' },
        { header: 'Path', key: 'path' },
      ],
      { useColor: ctx.output.useColor },
    ),
  );
}

async function cmdPrecedents(
  ctx: CliContext,
  question: string,
  opts: PrecedentOptions,
): Promise<void> {
  const q = question.trim();
  if (q.length === 0) {
    invalid('The question must not be empty');
  }
  let limit: number | undefined;
  if (opts.limit !== undefined) {
    limit = Number(opts.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > LIMIT_MAX) {
      invalid(`--limit must be a whole number from 1 to ${LIMIT_MAX}`);
    }
  }
  const client = throwOnErr(await ctx.client());
  const found = throwOnErr(
    await client.request('GET', '/decisions/precedents', {
      query: { q, limit },
      schema: precedentsValidator,
    }),
  );
  ctx.output.success(found, () =>
    renderTable(
      found.items.map((item) => ({
        unit: item.unitKey,
        similarity: item.similarity.toFixed(2),
        statement: item.statement,
      })),
      [
        { header: 'Unit', key: 'unit' },
        { header: 'Similarity', key: 'similarity' },
        { header: 'Statement', key: 'statement' },
      ],
      { useColor: ctx.output.useColor },
    ),
  );
}

export const decisionCommand: CommandModule = {
  name: 'decision',
  register(program: Command, ctx: CliContext): void {
    const decision = program.command('decision').description('Decision intelligence');
    decision
      .command('trace')
      .description('Trace the chain of reasons behind or after a decision')
      .argument('<key>', 'Decision unit key')
      .option('--direction <direction>', `Trace direction: ${DECISION_TRACE_DIRECTIONS.join(', ')}`)
      .action(async (key: string, opts: TraceOptions) => {
        await cmdTrace(ctx, key, opts);
      });
    decision
      .command('precedents')
      .description('Find earlier decisions that resemble a question')
      .argument('<question>', 'The question to find precedents for')
      .option('--limit <n>', `Number of precedents, 1 to ${LIMIT_MAX}`)
      .action(async (question: string, opts: PrecedentOptions) => {
        await cmdPrecedents(ctx, question, opts);
      });
  },
};
