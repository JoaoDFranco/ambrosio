// SPDX-License-Identifier: Apache-2.0
/**
 * `project bind-brains`: choose which brains a project routes to. The command sends the routing
 * mode and the team scopes only; the service compiles the routing envelope itself.
 */

import {
  ProjectBrainsResponse,
  ProjectSlugSchema,
  TEAM_ROUTING_MODES,
  compileValidator,
  validate,
} from '@ambrosio/schemas';
import type { Command } from 'commander';

import type { CliContext } from '../context.js';

import { throwOnErr } from './infra-shared.js';
import { invalid, pickChoice, requireBrainScope } from './platform-support.js';

const brainsValidator = compileValidator(ProjectBrainsResponse);

type BindOptions = { readonly mode?: string; readonly team?: readonly string[] };

function collect(value: string, previous: readonly string[] | undefined): string[] {
  return [...(previous ?? []), value];
}

function bindingsFor(mode: (typeof TEAM_ROUTING_MODES)[number], teams: readonly string[]) {
  for (const team of teams) {
    if (team === 'personal') {
      invalid('The personal brain is implicit and cannot be bound');
    }
  }
  if (new Set(teams).size !== teams.length) {
    invalid('A brain can be bound only once');
  }
  switch (mode) {
    case 'personal_only':
      if (teams.length > 0) {
        invalid('--mode personal_only takes no --team');
      }
      return [];
    case 'single_team':
      if (teams.length !== 1) {
        invalid('--mode single_team needs exactly one --team');
      }
      return teams.map((brainId) => ({ brainId, bindingRole: 'write_team' as const }));
    case 'multi_team':
      if (teams.length < 2) {
        invalid('--mode multi_team needs at least two --team values');
      }
      return teams.map((brainId) => ({ brainId, bindingRole: 'write_team' as const }));
    case 'sidecar_isolated':
      return teams.map((brainId) => ({ brainId, bindingRole: 'read_only' as const }));
  }
}

async function cmdBind(ctx: CliContext, rawSlug: string, opts: BindOptions): Promise<void> {
  const slug = rawSlug.trim();
  if (!validate(ProjectSlugSchema, slug).ok) {
    invalid('The project must be given as a slug', { slug: rawSlug });
  }
  const mode = pickChoice(TEAM_ROUTING_MODES, opts.mode, '--mode');
  const teams = (opts.team ?? []).map((team) => requireBrainScope(team, '--team'));
  const body = { mode, bindings: bindingsFor(mode, teams) };
  const client = throwOnErr(await ctx.client());
  const bound = throwOnErr(
    await client.request('PUT', '/projects/{slug}/brains', {
      params: { slug },
      body,
      schema: brainsValidator,
    }),
  );
  ctx.output.success(bound, () =>
    [
      `${bound.projectSlug}: ${bound.mode}`,
      ...bound.bindings.map((binding) => `  ${binding.brainId} (${binding.bindingRole})`),
    ].join('\n'),
  );
}

export function registerProjectBrainsSubcommand(project: Command, ctx: CliContext): void {
  project
    .command('bind-brains')
    .description('Choose the brains a project routes to')
    .argument('<slug>', 'Project slug')
    .requiredOption('--mode <mode>', `Routing mode: ${TEAM_ROUTING_MODES.join(', ')}`)
    .option('--team <scope>', 'Team brain scope; repeat for several', collect)
    .action(async (slug: string, opts: BindOptions) => {
      await cmdBind(ctx, slug, opts);
    });
}
