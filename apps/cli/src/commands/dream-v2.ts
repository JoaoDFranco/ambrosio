// SPDX-License-Identifier: Apache-2.0
/**
 * `dream` commands: start, inspect, pause and resume the consolidation cycle and manage the OS
 * timer that wakes it. Dream only stages proposals; installing the timer writes outside the
 * workspace and therefore needs an approval.
 */

import {
  DreamRunStartedResponse,
  DreamStatusResponse,
  DreamTimerResponse,
  compileValidator,
} from '@ambrosio/schemas';
import type { Command } from 'commander';

import type { CliContext, CommandModule } from '../context.js';

import { requestApproval } from './approval-flow.js';
import { throwOnErr } from './infra-shared.js';
import { describeRecord, invalid, parseWholeNumber, pickChoice } from './platform-support.js';

const RUN_MODES = ['quick', 'full', 'stage'] as const;
const DEFAULT_TIMER_TIME = '03:00';
const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

const startedValidator = compileValidator(DreamRunStartedResponse);
const statusValidator = compileValidator(DreamStatusResponse);
const timerValidator = compileValidator(DreamTimerResponse);

type RunOptions = { readonly mode?: string; readonly stage?: string };
type InstallOptions = { readonly at?: string; readonly approval?: string };

async function startRun(
  ctx: CliContext,
  body: { readonly mode: string; readonly stage?: number },
): Promise<void> {
  const client = throwOnErr(await ctx.client());
  const started = throwOnErr(
    await client.request('POST', '/dream/runs', { body, schema: startedValidator }),
  );
  ctx.output.success(
    started,
    () =>
      `dream run ${started.id} (${started.mode}): ${started.status}, started ${started.startedAt}`,
  );
}

async function cmdRun(ctx: CliContext, opts: RunOptions): Promise<void> {
  const mode = pickChoice(RUN_MODES, opts.mode, '--mode');
  if (mode === 'stage') {
    if (opts.stage === undefined) {
      invalid('--stage is required with --mode stage');
    }
    await startRun(ctx, { mode, stage: parseWholeNumber(opts.stage, '--stage', 1, 7) });
    return;
  }
  if (opts.stage !== undefined) {
    invalid('--stage is only valid with --mode stage');
  }
  await startRun(ctx, { mode });
}

async function cmdStatus(ctx: CliContext): Promise<void> {
  const client = throwOnErr(await ctx.client());
  const status = throwOnErr(
    await client.request('GET', '/dream/status', { schema: statusValidator }),
  );
  ctx.output.success(status, () => describeRecord(status));
}

async function cmdToggle(ctx: CliContext, action: 'pause' | 'resume'): Promise<void> {
  const client = throwOnErr(await ctx.client());
  const status = throwOnErr(
    await client.request('POST', action === 'pause' ? '/dream/pause' : '/dream/resume', {
      body: {},
      schema: statusValidator,
    }),
  );
  ctx.output.success(status, () => describeRecord(status));
}

function describeTimer(timer: DreamTimerResponse): string {
  return [
    timer.installed
      ? `timer installed (${timer.platform})`
      : `no timer installed (${timer.platform})`,
    `next fire: ${timer.nextFireAt ?? 'none'}`,
  ].join('\n');
}

async function cmdTimerStatus(ctx: CliContext): Promise<void> {
  const client = throwOnErr(await ctx.client());
  const timer = throwOnErr(
    await client.request('GET', '/dream/timers', { schema: timerValidator }),
  );
  ctx.output.success(timer, () => describeTimer(timer));
}

async function cmdTimerInstall(ctx: CliContext, opts: InstallOptions): Promise<void> {
  const match = TIME_PATTERN.exec(opts.at ?? DEFAULT_TIMER_TIME);
  if (match === null) {
    invalid('--at must be a 24-hour time written HH:MM', { value: opts.at });
  }
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const client = throwOnErr(await ctx.client());
  const grant = throwOnErr(
    await requestApproval(ctx, {
      action: 'files.write_outside',
      payload: { timer: 'dream', hour, minute },
      binding: {},
      approvalId: opts.approval,
    }),
  );
  const timer = throwOnErr(
    await client.request('POST', '/dream/timers', {
      body: { hour, minute, approvalId: grant.approvalId },
      schema: timerValidator,
    }),
  );
  ctx.output.success(timer, () => describeTimer(timer));
}

async function cmdTimerUninstall(ctx: CliContext): Promise<void> {
  const client = throwOnErr(await ctx.client());
  const timer = throwOnErr(
    await client.request('DELETE', '/dream/timers', { schema: timerValidator }),
  );
  ctx.output.success(timer, () => describeTimer(timer));
}

export const dreamCommand: CommandModule = {
  name: 'dream',
  register(program: Command, ctx: CliContext): void {
    const dream = program.command('dream').description('Run and schedule the dream cycle');

    dream
      .command('run')
      .description('Start a dream run; it only stages proposals')
      .requiredOption('--mode <mode>', `Run mode: ${RUN_MODES.join(', ')}`)
      .option('--stage <n>', 'Stage 1 to 7 (with --mode stage)')
      .action(async (opts: RunOptions) => {
        await cmdRun(ctx, opts);
      });

    dream
      .command('catch-up')
      .description('Run the catch-up the OS timer starts after a wake')
      .action(async () => {
        await startRun(ctx, { mode: 'wake_catchup' });
      });

    dream
      .command('status')
      .description('Show the dream cycle state')
      .action(async () => {
        await cmdStatus(ctx);
      });

    dream
      .command('pause')
      .description('Pause the dream cycle')
      .action(async () => {
        await cmdToggle(ctx, 'pause');
      });

    dream
      .command('resume')
      .description('Resume the dream cycle')
      .action(async () => {
        await cmdToggle(ctx, 'resume');
      });

    const timers = dream.command('timers').description('Manage the OS wake timer');
    timers
      .command('status')
      .description('Show whether the timer is installed')
      .action(async () => {
        await cmdTimerStatus(ctx);
      });
    timers
      .command('install')
      .description('Install the timer; needs an approval')
      .option('--at <time>', `Daily time as HH:MM (default ${DEFAULT_TIMER_TIME})`)
      .option('--approval <id>', 'Approval issued in the console')
      .action(async (opts: InstallOptions) => {
        await cmdTimerInstall(ctx, opts);
      });
    timers
      .command('uninstall')
      .description('Remove the timer')
      .action(async () => {
        await cmdTimerUninstall(ctx);
      });
  },
};
