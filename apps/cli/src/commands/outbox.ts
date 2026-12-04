// SPDX-License-Identifier: Apache-2.0
/** `outbox` commands: list queued messages. Approving and sending stay in the console. */

import { OutboxListResponse, compileValidator } from '@ambrosio/schemas';
import type { Command } from 'commander';

import type { CliContext, CommandModule } from '../context.js';
import { renderTable } from '../output.js';

import { throwOnErr } from './infra-shared.js';

const listValidator = compileValidator(OutboxListResponse);

async function cmdOutboxList(ctx: CliContext): Promise<void> {
  const client = throwOnErr(await ctx.client());
  const listed = throwOnErr(await client.request('GET', '/outbox', { schema: listValidator }));
  ctx.output.success(listed, () =>
    renderTable(
      listed.items.map((message) => ({
        id: message.id,
        destination: `${message.destination.type}:${message.destination.to}`,
        status: message.status,
        text: message.text,
      })),
      [
        { header: 'Message', key: 'id' },
        { header: 'Destination', key: 'destination' },
        { header: 'Status', key: 'status' },
        { header: 'Text', key: 'text' },
      ],
      { useColor: ctx.output.useColor },
    ),
  );
}

export const outboxCommand: CommandModule = {
  name: 'outbox',
  register(program: Command, ctx: CliContext): void {
    const outbox = program.command('outbox').description('Queued outgoing messages');
    outbox
      .command('list')
      .description('List queued messages')
      .action(async () => {
        await cmdOutboxList(ctx);
      });
  },
};
