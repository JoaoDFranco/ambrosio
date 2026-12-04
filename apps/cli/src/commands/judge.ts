// SPDX-License-Identifier: Apache-2.0
/** `judge` commands: read how well the automatic judges agree with human labels. */

import {
  CalibrationResponse,
  JudgeMeasurementsResponse,
  compileValidator,
} from '@ambrosio/schemas';
import type { Command } from 'commander';

import type { CliContext, CommandModule } from '../context.js';
import { renderTable } from '../output.js';

import { throwOnErr } from './infra-shared.js';

const measurementsValidator = compileValidator(JudgeMeasurementsResponse);
const calibrationValidator = compileValidator(CalibrationResponse);

type MeasureOptions = { readonly family?: string; readonly calibration?: boolean };

function percent(value: number | null): string {
  return value === null ? 'n/a' : `${(value * 100).toFixed(1)}%`;
}

async function cmdMeasure(ctx: CliContext, opts: MeasureOptions): Promise<void> {
  const client = throwOnErr(await ctx.client());
  const measured = throwOnErr(
    await client.request('GET', '/judges/measurements', { schema: measurementsValidator }),
  );
  const items =
    opts.family === undefined
      ? measured.items
      : measured.items.filter((item) => item.flavour === opts.family);
  const calibration =
    opts.calibration === true
      ? throwOnErr(await client.request('GET', '/calibration', { schema: calibrationValidator }))
      : undefined;
  const flavours =
    calibration === undefined || opts.family === undefined
      ? calibration?.flavours
      : calibration.flavours.filter((entry) => entry.flavour === opts.family);
  const document = flavours === undefined ? { items } : { items, calibration: { flavours } };
  ctx.output.success(document, () => {
    const table = renderTable(
      items.map((item) => ({
        family: item.flavour,
        labelled: item.labelled,
        agreement: percent(item.agreement),
      })),
      [
        { header: 'Family', key: 'family' },
        { header: 'Labelled', key: 'labelled' },
        { header: 'Agreement', key: 'agreement' },
      ],
      { useColor: ctx.output.useColor },
    );
    if (flavours === undefined) {
      return table;
    }
    const calibrationTable = renderTable(
      flavours.map((entry) => ({
        family: entry.flavour,
        brier: entry.brier === null ? 'n/a' : entry.brier.toFixed(3),
        bins: entry.reliability.length,
      })),
      [
        { header: 'Family', key: 'family' },
        { header: 'Brier score', key: 'brier' },
        { header: 'Reliability bins', key: 'bins' },
      ],
      { useColor: ctx.output.useColor },
    );
    return `${table}\n\n${calibrationTable}`;
  });
}

export const judgeCommand: CommandModule = {
  name: 'judge',
  register(program: Command, ctx: CliContext): void {
    const judge = program.command('judge').description('Judge measurement');
    judge
      .command('measure')
      .description('Show judge agreement with human labels')
      .option('--family <name>', 'Only one judge family')
      .option('--calibration', 'Also show calibration')
      .action(async (opts: MeasureOptions) => {
        await cmdMeasure(ctx, opts);
      });
  },
};
