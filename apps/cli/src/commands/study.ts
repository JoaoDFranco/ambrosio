// SPDX-License-Identifier: Apache-2.0
/**
 * `study` commands: add and list the tasks of a study project and compile them into knowledge
 * proposals.
 */

import { appError } from '@ambrosio/kernel';
import {
  ProjectSlugSchema,
  STUDY_TASK_KIND_VALUES,
  STUDY_TASK_STATUS_VALUES,
  StudyCompileResponse,
  StudyTaskListResponse,
  StudyTaskSchema,
  compileValidator,
  validate,
} from '@ambrosio/schemas';
import { Option, type Command } from 'commander';

import type { CliContext, CommandModule } from '../context.js';
import { renderTable } from '../output.js';
import { CliExecutionError } from '../program.js';

import { throwOnErr } from './infra-shared.js';

type TaskKind = (typeof STUDY_TASK_KIND_VALUES)[number];
type TaskStatus = (typeof STUDY_TASK_STATUS_VALUES)[number];

const taskValidator = compileValidator(StudyTaskSchema);
const taskListValidator = compileValidator(StudyTaskListResponse);
const compileResponseValidator = compileValidator(StudyCompileResponse);

function projectSlug(raw: string): string {
  const checked = validate(ProjectSlugSchema, raw);
  if (!checked.ok) {
    throw new CliExecutionError(
      appError('validation_failed', 'Project slug is not valid', { slug: raw }),
    );
  }
  return checked.value;
}

async function cmdTaskAdd(
  ctx: CliContext,
  rawSlug: string,
  opts: { readonly kind: TaskKind; readonly title: string; readonly body?: string },
): Promise<void> {
  const slug = projectSlug(rawSlug);
  const title = opts.title.trim();
  if (title.length === 0) {
    throw new CliExecutionError(appError('validation_failed', '--title must not be empty'));
  }
  const client = throwOnErr(await ctx.client());
  const created = throwOnErr(
    await client.request('POST', '/projects/{slug}/study/tasks', {
      params: { slug },
      body: { kind: opts.kind, title, bodyMd: opts.body ?? '' },
      schema: taskValidator,
    }),
  );
  ctx.output.success(created, () => `added ${created.kind} "${created.title}" (${created.id})`);
}

async function cmdTaskList(
  ctx: CliContext,
  rawSlug: string,
  opts: { readonly status?: TaskStatus; readonly cursor?: string },
): Promise<void> {
  const slug = projectSlug(rawSlug);
  const client = throwOnErr(await ctx.client());
  const listed = throwOnErr(
    await client.request('GET', '/projects/{slug}/study/tasks', {
      params: { slug },
      query: { status: opts.status, cursor: opts.cursor },
      schema: taskListValidator,
    }),
  );
  ctx.output.success(listed, () => {
    const table = renderTable(
      listed.items.map((item) => ({
        id: item.id,
        kind: item.kind,
        title: item.title,
        status: item.status,
      })),
      [
        { header: 'Id', key: 'id' },
        { header: 'Kind', key: 'kind' },
        { header: 'Title', key: 'title' },
        { header: 'Status', key: 'status' },
      ],
      { useColor: ctx.output.useColor },
    );
    return listed.nextCursor === null
      ? table
      : `${table}\nnext page: --cursor ${listed.nextCursor}`;
  });
}

async function cmdCompile(ctx: CliContext, rawSlug: string): Promise<void> {
  const slug = projectSlug(rawSlug);
  const client = throwOnErr(await ctx.client());
  const result = throwOnErr(
    await client.request('POST', '/projects/{slug}/study/compile', {
      params: { slug },
      body: {},
      schema: compileResponseValidator,
    }),
  );
  ctx.output.success(
    result,
    () =>
      `submitted ${result.submitted} proposal${result.submitted === 1 ? '' : 's'}; ${result.demotedToQuestion} demoted to questions`,
  );
}

export const studyCommands: CommandModule = {
  name: 'study',
  register(program: Command, ctx: CliContext): void {
    const study = program.command('study').description('Study project tools');
    const task = study.command('task').description('Study tasks of a project');

    task
      .command('add')
      .description('Add a study task')
      .argument('<project>', 'Project slug')
      .addOption(
        new Option('--kind <kind>', 'Task kind')
          .choices(STUDY_TASK_KIND_VALUES)
          .makeOptionMandatory(),
      )
      .requiredOption('--title <text>', 'Task title')
      .option('--body <markdown>', 'Task body in Markdown')
      .action(async (project: string, opts: { kind: TaskKind; title: string; body?: string }) => {
        await cmdTaskAdd(ctx, project, opts);
      });

    task
      .command('list')
      .description('List the study tasks of a project')
      .argument('<project>', 'Project slug')
      .addOption(
        new Option('--status <status>', 'Only tasks in this status').choices(
          STUDY_TASK_STATUS_VALUES,
        ),
      )
      .option('--cursor <cursor>', 'Continue from the cursor of a previous page')
      .action(async (project: string, opts: { status?: TaskStatus; cursor?: string }) => {
        await cmdTaskList(ctx, project, opts);
      });

    study
      .command('compile')
      .description('Compile the finished study tasks into knowledge proposals')
      .argument('<project>', 'Project slug')
      .action(async (project: string) => {
        await cmdCompile(ctx, project);
      });
  },
};
