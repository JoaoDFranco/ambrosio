// SPDX-License-Identifier: Apache-2.0
/**
 * `egm` commands: start the specification workflow jobs, follow their events and read the drift
 * report. Every job only stages proposals for review.
 */

import { appError } from '@ambrosio/kernel';
import {
  EGM_COMMANDS,
  EgmDriftReportResponse,
  EgmJobEvent,
  EgmJobResponse,
  compileValidator,
  type EgmCommand,
} from '@ambrosio/schemas';
import type { Command } from 'commander';

import type { ApiClient } from '../client.js';
import type { CliContext, CommandModule } from '../context.js';

import { throwOnErr } from './infra-shared.js';
import {
  describeRecord,
  failWith,
  invalid,
  readInputFile,
  readYamlFile,
  requireText,
  requireUuid,
} from './platform-support.js';

const SPEC_SHA = /^[0-9a-f]{64}$/;

const jobValidator = compileValidator(EgmJobResponse);
const eventValidator = compileValidator(EgmJobEvent);
const driftValidator = compileValidator(EgmDriftReportResponse);

type JobOptions = {
  readonly workItem?: string;
  readonly repo?: string;
  readonly session?: string;
  readonly prompt?: string;
  readonly spec?: string;
  readonly file?: readonly string[];
  readonly specSha?: string;
  readonly decisions?: string;
  readonly follow?: boolean;
};

function collect(value: string, previous: readonly string[] | undefined): string[] {
  return [...(previous ?? []), value];
}

function specSha(raw: string | undefined): string {
  const text = requireText(raw, '--spec-sha').toLowerCase();
  if (!SPEC_SHA.test(text)) {
    return invalid('--spec-sha must be a 64-character lower-case hex digest');
  }
  return text;
}

async function jobBody(command: EgmCommand, opts: JobOptions): Promise<Record<string, unknown>> {
  switch (command) {
    case 'bootstrap':
      return {
        workItemId: requireUuid(requireText(opts.workItem, '--work-item'), 'The work item'),
        repoSlug: requireText(opts.repo, '--repo'),
      };
    case 'brainstorm':
      return {
        sessionId: requireUuid(requireText(opts.session, '--session'), 'The session'),
        prompt: requireText(opts.prompt, '--prompt'),
      };
    case 'draft':
      return { sessionId: requireUuid(requireText(opts.session, '--session'), 'The session') };
    case 'review': {
      const files = opts.file ?? [];
      if (files.length === 0) {
        return invalid('Give at least one --file naming a repository file to review against');
      }
      return {
        sessionId: requireUuid(requireText(opts.session, '--session'), 'The session'),
        specMarkdown: await readInputFile(requireText(opts.spec, '--spec'), 'the specification'),
        targetRepoFiles: files,
      };
    }
    case 'resolve': {
      const decisions = await readYamlFile(
        requireText(opts.decisions, '--decisions'),
        'The decisions file',
      );
      if (!Array.isArray(decisions)) {
        return invalid('The decisions file must hold a list of decisions');
      }
      return {
        sessionId: requireUuid(requireText(opts.session, '--session'), 'The session'),
        specSha256: specSha(opts.specSha),
        decisions,
      };
    }
  }
}

function eventLines(stream: string): string[] {
  const lines: string[] = [];
  for (const raw of stream.split('\n')) {
    if (!raw.startsWith('data:')) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.slice('data:'.length).trim());
    } catch {
      continue;
    }
    const checked = eventValidator.validate(parsed);
    if (checked.ok) {
      const event = checked.value;
      lines.push(event.detail === undefined ? event.type : `${event.type}: ${event.detail}`);
    }
  }
  return lines;
}

const POLL_INTERVAL_MS = 2_000;
const MAX_POLLS = 1_800;

async function pollJob(
  ctx: CliContext,
  client: ApiClient,
  started: EgmJobResponse,
): Promise<EgmJobResponse> {
  let job = started;
  for (let attempt = 0; attempt < MAX_POLLS; attempt += 1) {
    job = throwOnErr(
      await client.request('GET', '/egm/jobs/{id}', {
        params: { id: started.id },
        schema: jobValidator,
      }),
    );
    if (job.status === 'succeeded' || job.status === 'failed') {
      return job;
    }
    await ctx.sleep(POLL_INTERVAL_MS);
  }
  return failWith(
    appError('timeout', `The ${started.command} job is still running; check it later`, {
      jobId: started.id,
    }),
  );
}

async function cmdJob(ctx: CliContext, command: EgmCommand, opts: JobOptions): Promise<void> {
  const body = await jobBody(command, opts);
  const client = throwOnErr(await ctx.client());
  const started = throwOnErr(
    await client.request('POST', '/egm/{command}', {
      params: { command },
      body,
      schema: jobValidator,
    }),
  );
  let events: string[] = [];
  let job = started;
  if (opts.follow !== false) {
    job = await pollJob(ctx, client, started);
    const stream = throwOnErr(
      await client.request('GET', '/egm/jobs/{id}/events', { params: { id: started.id } }),
    );
    events = typeof stream === 'string' ? eventLines(stream) : [];
  }
  ctx.output.success({ job, events }, () =>
    [
      `egm ${job.command} job ${job.id}: ${job.status}`,
      ...events.map((line) => `  ${line}`),
      ...(job.errorCode === null ? [] : [`error: ${job.errorCode}`]),
    ].join('\n'),
  );
  if (job.status === 'failed') {
    failWith(appError('external_failed', `The ${job.command} job failed`, { jobId: job.id }));
  }
}

async function cmdDrift(ctx: CliContext, opts: JobOptions): Promise<void> {
  const client = throwOnErr(await ctx.client());
  const report = throwOnErr(
    await client.request('GET', '/egm/drift-report', {
      query: { specSha: specSha(opts.specSha) },
      schema: driftValidator,
    }),
  );
  ctx.output.success(report, () =>
    report.entries.length === 0
      ? `no drift for ${report.specSha256}`
      : report.entries.map((entry) => describeRecord(entry)).join('\n\n'),
  );
}

export const egmCommand: CommandModule = {
  name: 'egm',
  register(program: Command, ctx: CliContext): void {
    const egm = program.command('egm').description('Specification workflow jobs');
    for (const name of EGM_COMMANDS) {
      egm
        .command(name)
        .description(`Run the ${name} job and follow its events`)
        .option('--work-item <id>', 'Work item (bootstrap)')
        .option('--repo <slug>', 'Repository slug (bootstrap)')
        .option('--session <id>', 'Session id')
        .option('--prompt <text>', 'Prompt (brainstorm)')
        .option('--spec <file>', 'Specification Markdown file (review)')
        .option('--file <path>', 'Repository file to review against; repeat for several', collect)
        .option('--spec-sha <sha>', 'Specification digest (resolve)')
        .option('--decisions <file>', 'Decisions YAML file (resolve)')
        .option('--no-follow', 'Return as soon as the job is queued')
        .action(async (opts: JobOptions) => {
          await cmdJob(ctx, name, opts);
        });
    }
    egm
      .command('drift-report')
      .description('Show where the code has drifted from a specification')
      .requiredOption('--spec-sha <sha>', 'Specification digest')
      .action(async (opts: JobOptions) => {
        await cmdDrift(ctx, opts);
      });
  },
};
