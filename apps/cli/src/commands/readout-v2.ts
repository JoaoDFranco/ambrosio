// SPDX-License-Identifier: Apache-2.0
/**
 * `eval readout-v2`: asks the server for the release readout, writes the Markdown report and the
 * optional JSON report to private files and exits non-zero when any check fails. The global
 * `--json` option prints the report as JSON instead of Markdown.
 */

import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { appError } from '@ambrosio/kernel';
import {
  ReadoutReportSchema,
  compileValidator,
  type ReadoutHypothesis,
  type ReadoutReport,
  type ReadoutVerdict,
} from '@ambrosio/schemas';
import type { Command } from 'commander';

import type { CliContext } from '../context.js';
import { CliExecutionError } from '../program.js';

import { throwOnErr } from './infra-shared.js';

const PRIVATE_FILE_MODE = 0o600;

const reportValidator = compileValidator(ReadoutReportSchema);

type ReadoutOptions = {
  readonly seedDemo?: boolean;
  readonly out?: string;
  readonly reportJson?: string;
};

const VERDICT_LABEL: Readonly<Record<ReadoutVerdict, string>> = {
  pass: 'pass',
  fail: 'fail',
  insufficient_data: 'insufficient data',
};

function cell(value: number | null): string {
  return value === null ? 'none' : String(value);
}

function intervalCell(hypothesis: ReadoutHypothesis): string {
  return hypothesis.interval === null
    ? 'none'
    : `${String(hypothesis.interval.lower)} to ${String(hypothesis.interval.upper)}`;
}

/** Renders the report as the Markdown readout. */
export function renderReadoutMarkdown(report: ReadoutReport): string {
  const lines: string[] = [
    '# Ambrosio v2.0 readout',
    '',
    `Mode: ${report.mode === 'seed_demo' ? 'seed demo (built-in sample data)' : 'live'}`,
    `Generated at: ${report.generatedAt}`,
    '',
    '## Summary verdict',
    '',
    `Verdict: **${VERDICT_LABEL[report.summary.verdict]}**`,
    `Pass: ${String(report.summary.pass)}. Fail: ${String(report.summary.fail)}. Insufficient data: ${String(report.summary.insufficientData)}.`,
    '',
    '## Hardware profile',
    '',
  ];
  if (report.hardware === null) {
    lines.push('No hardware profile was measured.');
  } else {
    lines.push(
      `- Platform: ${report.hardware.platform} (${report.hardware.arch})`,
      `- Processor: ${report.hardware.cpuModel} with ${String(report.hardware.cpuCores)} cores`,
      `- Memory: ${String(report.hardware.memoryGb)} GB`,
    );
  }
  lines.push(
    '',
    '## Hypotheses',
    '',
    '| Id | Hypothesis | Numerator | Denominator | Estimate | 95% interval | Threshold | Verdict |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
  );
  for (const hypothesis of report.hypotheses) {
    lines.push(
      `| ${hypothesis.id} | ${hypothesis.title} | ${cell(hypothesis.numerator)} | ${cell(hypothesis.denominator)} | ${cell(hypothesis.estimate)} | ${intervalCell(hypothesis)} | ${hypothesis.comparison === 'at_least' ? 'at least' : 'at most'} ${String(hypothesis.threshold)} ${hypothesis.unit} | ${VERDICT_LABEL[hypothesis.verdict]} |`,
    );
  }
  lines.push(
    '',
    '## Latency and memory',
    '',
    '| Target | Limit | Observed | Samples | Verdict |',
    '| --- | --- | --- | --- | --- |',
  );
  for (const target of report.targets) {
    lines.push(
      `| ${target.title} | at most ${String(target.target)} ${target.unit} | ${cell(target.observed)} | ${String(target.samples)} | ${VERDICT_LABEL[target.verdict]} |`,
    );
  }
  lines.push(
    '',
    '## Deferred feature triggers',
    '',
    '| Trigger | Threshold | Observed | State |',
    '| --- | --- | --- | --- |',
  );
  for (const trigger of report.deferredTriggers) {
    lines.push(
      `| ${trigger.title} | ${String(trigger.threshold)} ${trigger.unit} | ${cell(trigger.observed)} | ${trigger.state.replace('_', ' ')} |`,
    );
  }
  lines.push('', '## Rollout phases', '');
  for (const phase of report.rolloutPhases) {
    lines.push(`- [${phase.checked ? 'x' : ' '}] ${phase.id}: ${phase.title}`);
  }
  lines.push('');
  return lines.join('\n');
}

async function writePrivate(target: string, text: string): Promise<string> {
  const resolved = path.resolve(target);
  try {
    await mkdir(path.dirname(resolved), { recursive: true });
    await writeFile(resolved, text.endsWith('\n') ? text : `${text}\n`, {
      mode: PRIVATE_FILE_MODE,
    });
    await chmod(resolved, PRIVATE_FILE_MODE);
  } catch (cause) {
    throw new CliExecutionError(
      appError('external_failed', 'The readout file could not be written', { path: target }, cause),
    );
  }
  return resolved;
}

async function cmdReadout(ctx: CliContext, opts: ReadoutOptions): Promise<void> {
  const client = throwOnErr(await ctx.client());
  const report = throwOnErr(
    await client.request('POST', '/eval/readout-v2', {
      body: { mode: opts.seedDemo === true ? 'seed_demo' : 'live' },
      schema: reportValidator,
    }),
  );
  const markdown = renderReadoutMarkdown(report);
  const written: Record<string, string> = {};
  if (opts.out !== undefined) {
    written['markdown'] = await writePrivate(opts.out, markdown);
  }
  if (opts.reportJson !== undefined) {
    written['json'] = await writePrivate(opts.reportJson, JSON.stringify(report, null, 2));
  }
  ctx.output.success(report, () =>
    opts.out === undefined
      ? markdown
      : `${report.summary.verdict}: wrote ${Object.values(written).join(' and ')}`,
  );
  if (report.summary.fail > 0) {
    throw new CliExecutionError(
      appError('precondition_failed', 'The readout has failing checks', {
        failing: report.summary.fail,
      }),
    );
  }
}

/** Adds `readout-v2` to the `eval` group; it is not a top-level module. */
export function registerReadoutV2Subcommand(evalGroup: Command, ctx: CliContext): void {
  evalGroup
    .command('readout-v2')
    .description('Produce the release readout; exits non-zero when any check fails')
    .option('--seed-demo', 'Use the built-in sample measurements instead of live data')
    .option('--out <path>', 'Write the Markdown report to a file readable only by you')
    .option('--report-json <path>', 'Write the JSON report to a file readable only by you')
    .action(async (opts: ReadoutOptions) => {
      await cmdReadout(ctx, opts);
    });
}
