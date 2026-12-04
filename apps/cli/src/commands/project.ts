// SPDX-License-Identifier: Apache-2.0
/**
 * `project` commands: create, list, show and archive projects, save a handoff note when parking
 * work and print where to pick it up again.
 */

import { appError } from '@ambrosio/kernel';
import {
  ContextResumePacketSchema,
  PROJECT_TEMPLATES,
  ParaProjectSchema,
  ProjectListResponse,
  ProjectSlugSchema,
  compileValidator,
  validate,
  type ContextResumePacketShape,
  type ParaProjectShape,
  type ProjectTemplate,
} from '@ambrosio/schemas';
import { Option, type Command } from 'commander';

import type { CliContext, CommandModule } from '../context.js';
import { renderTable } from '../output.js';
import { CliExecutionError } from '../program.js';

import { throwOnErr } from './infra-shared.js';
import { registerProjectBrainsSubcommand } from './project-brains.js';

const HANDOFF_NOTE_MAX = 200;

const projectValidator = compileValidator(ParaProjectSchema);
const projectListValidator = compileValidator(ProjectListResponse);
const resumePacketValidator = compileValidator(ContextResumePacketSchema);

type ResumePacket = ContextResumePacketShape;
type Project = ParaProjectShape;

function projectSlug(raw: string): string {
  const checked = validate(ProjectSlugSchema, raw);
  if (!checked.ok) {
    throw new CliExecutionError(
      appError(
        'validation_failed',
        'Project slug must be 2 to 63 characters of lower-case letters, digits and dashes, and must not start with a dash',
        { slug: raw },
      ),
    );
  }
  return checked.value;
}

function projectRows(items: readonly Project[]): Record<string, unknown>[] {
  return items.map((item) => ({
    slug: item.slug,
    title: item.title,
    template: item.template,
    kind: item.paraKind,
    tickets: item.ticketProvider,
    state: item.archivedAt === null ? (item.focus ? 'focus' : 'active') : 'archived',
  }));
}

function projectTable(ctx: CliContext, items: readonly Project[]): string {
  return renderTable(
    projectRows(items),
    [
      { header: 'Slug', key: 'slug' },
      { header: 'Title', key: 'title' },
      { header: 'Template', key: 'template' },
      { header: 'Kind', key: 'kind' },
      { header: 'Tickets', key: 'tickets' },
      { header: 'State', key: 'state' },
    ],
    { useColor: ctx.output.useColor },
  );
}

function projectLines(item: Project): string {
  return [
    `slug: ${item.slug}`,
    `title: ${item.title}`,
    `template: ${item.template}`,
    `kind: ${item.paraKind}`,
    `ticket provider: ${item.ticketProvider}`,
    `routing: ${item.teamRoutingMode}`,
    `focus: ${item.focus ? 'yes' : 'no'}`,
    `archived: ${item.archivedAt ?? 'no'}`,
  ].join('\n');
}

type Section<T> =
  | { readonly state: 'ok'; readonly value: T }
  | { readonly state: 'unavailable'; readonly reason: string };

function describe<T>(section: Section<T>, render: (value: T) => string): string {
  return section.state === 'ok' ? render(section.value) : `unavailable: ${section.reason}`;
}

/** Renders the parked-work packet as the three sections a person reads when resuming. */
export function renderResumePacket(packet: ResumePacket): string {
  const left: string[] = [];
  if (packet.breadcrumbNote !== null) {
    left.push(`Note: ${packet.breadcrumbNote}`);
  }
  left.push(
    `Worktrees: ${describe(packet.worktreeState, (trees) =>
      trees.length === 0
        ? 'none'
        : trees
            .map((tree) => `${tree.path} on ${tree.branch} (${tree.dirtyFiles.length} dirty)`)
            .join('; '),
    )}`,
    `Parked at: ${packet.parkedAt}`,
  );
  const changed = [
    `Open pull requests: ${describe(packet.openPrs, (prs) =>
      prs.length === 0
        ? 'none'
        : prs.map((pr) => `${pr.repoSlug}#${pr.number} ${pr.checks}`).join('; '),
    )}`,
    `Ticket operations: ${describe(
      packet.pendingTicketOps,
      (ops) => `${ops.pendingOps} pending, ${ops.unknownOps} unknown`,
    )}`,
    `Proposals waiting: ${describe(packet.pendingProposals, String)}`,
    `Contests waiting: ${describe(packet.pendingContests, String)}`,
  ];
  const next = describe(packet.nextStep, (step) =>
    step === null ? 'none recorded' : `${step.text} (${step.ref})`,
  );
  return [
    'Where you left off',
    ...left.map((line) => `  ${line}`),
    '',
    'What changed while away',
    ...changed.map((line) => `  ${line}`),
    '',
    'Exact next step',
    `  ${next}`,
  ].join('\n');
}

async function cmdProjectNew(
  ctx: CliContext,
  rawSlug: string,
  opts: { readonly template: ProjectTemplate; readonly title?: string },
): Promise<void> {
  const slug = projectSlug(rawSlug);
  const title = (opts.title ?? slug).trim();
  if (title.length === 0) {
    throw new CliExecutionError(appError('validation_failed', '--title must not be empty'));
  }
  const client = throwOnErr(await ctx.client());
  const created = throwOnErr(
    await client.request('POST', '/projects', {
      body: { slug, title, template: opts.template },
      schema: projectValidator,
    }),
  );
  ctx.output.success(created, () => projectLines(created));
}

async function cmdProjectList(ctx: CliContext, opts: { readonly cursor?: string }): Promise<void> {
  const client = throwOnErr(await ctx.client());
  const listed = throwOnErr(
    await client.request('GET', '/projects', {
      query: { cursor: opts.cursor },
      schema: projectListValidator,
    }),
  );
  ctx.output.success(listed, () => {
    const table = projectTable(ctx, listed.items);
    return listed.nextCursor === null
      ? table
      : `${table}\nnext page: --cursor ${listed.nextCursor}`;
  });
}

async function cmdProjectShow(ctx: CliContext, rawSlug: string): Promise<void> {
  const slug = projectSlug(rawSlug);
  const client = throwOnErr(await ctx.client());
  const found = throwOnErr(
    await client.request('GET', '/projects/{slug}', {
      params: { slug },
      schema: projectValidator,
    }),
  );
  ctx.output.success(found, () => projectLines(found));
}

async function cmdProjectArchive(ctx: CliContext, rawSlug: string): Promise<void> {
  const slug = projectSlug(rawSlug);
  const client = throwOnErr(await ctx.client());
  const archived = throwOnErr(
    await client.request('POST', '/projects/{slug}/archive', {
      params: { slug },
      body: {},
      schema: projectValidator,
    }),
  );
  ctx.output.success(archived, () => `archived ${archived.slug}`);
}

async function cmdProjectHandoff(
  ctx: CliContext,
  rawSlug: string,
  opts: { readonly note?: string },
): Promise<void> {
  const slug = projectSlug(rawSlug);
  const note = opts.note?.trim();
  if (note !== undefined && (note.length > HANDOFF_NOTE_MAX || /[\r\n]/.test(note))) {
    throw new CliExecutionError(
      appError(
        'validation_failed',
        `--note must be one line of at most ${HANDOFF_NOTE_MAX} characters`,
      ),
    );
  }
  const client = throwOnErr(await ctx.client());
  const packet = throwOnErr(
    await client.request('POST', '/projects/{slug}/handoff', {
      params: { slug },
      body: note === undefined || note.length === 0 ? {} : { breadcrumbNote: note },
      schema: resumePacketValidator,
    }),
  );
  ctx.output.success(packet, () => `saved the handoff for ${slug} (parked at ${packet.parkedAt})`);
}

async function cmdProjectResume(ctx: CliContext, rawSlug: string): Promise<void> {
  const slug = projectSlug(rawSlug);
  const client = throwOnErr(await ctx.client());
  const packet = throwOnErr(
    await client.request('GET', '/projects/{slug}/handoff', {
      params: { slug },
      schema: resumePacketValidator,
    }),
  );
  ctx.output.success(packet, () => renderResumePacket(packet));
}

export const projectCommands: CommandModule = {
  name: 'project',
  register(program: Command, ctx: CliContext): void {
    const project = program.command('project').description('Manage projects');

    project
      .command('new')
      .description('Create a project')
      .argument('<slug>', 'Project slug')
      .addOption(
        new Option('--template <template>', 'Project template')
          .choices(PROJECT_TEMPLATES)
          .makeOptionMandatory(),
      )
      .option('--title <text>', 'Project title; defaults to the slug')
      .action(async (slug: string, opts: { template: ProjectTemplate; title?: string }) => {
        await cmdProjectNew(ctx, slug, opts);
      });

    project
      .command('list')
      .description('List projects')
      .option('--cursor <cursor>', 'Continue from the cursor of a previous page')
      .action(async (opts: { cursor?: string }) => {
        await cmdProjectList(ctx, opts);
      });

    project
      .command('show')
      .description('Show one project')
      .argument('<slug>', 'Project slug')
      .action(async (slug: string) => {
        await cmdProjectShow(ctx, slug);
      });

    project
      .command('archive')
      .description('Archive a project')
      .argument('<slug>', 'Project slug')
      .action(async (slug: string) => {
        await cmdProjectArchive(ctx, slug);
      });

    project
      .command('handoff')
      .description('Save where you are so the project can be resumed later')
      .argument('<slug>', 'Project slug')
      .option('--note <text>', 'One-line note shown when you resume')
      .action(async (slug: string, opts: { note?: string }) => {
        await cmdProjectHandoff(ctx, slug, opts);
      });

    project
      .command('resume')
      .description('Show where you left off, what changed and the exact next step')
      .argument('<slug>', 'Project slug')
      .action(async (slug: string) => {
        await cmdProjectResume(ctx, slug);
      });
    registerProjectBrainsSubcommand(project, ctx);
  },
};
