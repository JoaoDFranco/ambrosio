// SPDX-License-Identifier: Apache-2.0
/**
 * The single ordered list of command modules the `ambrosio` binary registers, plus a walker that
 * lists the command paths and options of a built program. This file is hand-written and has no
 * side effects beyond checking, at load time, that every module and top-level name is unique.
 */

import { invariant } from '@ambrosio/kernel';
import type { Command } from 'commander';

import type { CommandModule } from '../context.js';

import { admissionCommand } from './admission-and-outbox.js';
import { agentCommand } from './agent.js';
import { brainCommands } from './brain.js';
import { changesetCommand } from './changeset.js';
import { decisionCommand } from './decision.js';
import { dlqCommand } from './dlq.js';
import { dreamCommand } from './dream-v2.js';
import { ecosystemCommand } from './ecosystem.js';
import { egmCommand } from './egm.js';
import { evalCommand } from './eval.js';
import { exportCommand } from './export.js';
import { harnessCommand } from './harness.js';
import { infraCommands } from './infra.js';
import { ingestCommands } from './ingest.js';
import { intakeCommands } from './intake.js';
import { judgeCommand } from './judge.js';
import { knowledgeInitCommand } from './knowledge-init.js';
import { libraryCommand } from './library.js';
import { modelsCommand } from './models.js';
import { outboxCommand } from './outbox.js';
import { packCommand } from './pack.js';
import { packageCommand } from './pkg.js';
import { planCommands } from './plan.js';
import { privacyCommand, sourceCommand } from './privacy-and-source-events.js';
import { projectCommands } from './project.js';
import { reviewCommand } from './review.js';
import { runCommands } from './run.js';
import { signalCommand } from './signal.js';
import { sqlCommand } from './sql.js';
import { studyCommands } from './study.js';
import { ticketCommands } from './ticket.js';
import { workCommands } from './work.js';
import { workspaceCommands } from './workspace.js';

/** Modules in registration order; the infrastructure verbs come first. */
export const COMMAND_MODULES: readonly CommandModule[] = [
  infraCommands,
  workspaceCommands,
  projectCommands,
  studyCommands,
  ticketCommands,
  ingestCommands,
  brainCommands,
  knowledgeInitCommand,
  workCommands,
  intakeCommands,
  planCommands,
  runCommands,
  reviewCommand,
  agentCommand,
  ecosystemCommand,
  modelsCommand,
  evalCommand,
  packCommand,
  sqlCommand,
  outboxCommand,
  exportCommand,
  changesetCommand,
  sourceCommand,
  privacyCommand,
  decisionCommand,
  judgeCommand,
  dreamCommand,
  libraryCommand,
  packageCommand,
  harnessCommand,
  egmCommand,
  signalCommand,
  dlqCommand,
  admissionCommand,
];

function assertUniqueModules(modules: readonly CommandModule[]): void {
  const seen = new Set<CommandModule>();
  const names = new Set<string>();
  for (const mod of modules) {
    invariant(!seen.has(mod), `Command module registered twice: ${mod.name}`);
    invariant(!names.has(mod.name), `Duplicate command module name: ${mod.name}`);
    seen.add(mod);
    names.add(mod.name);
  }
}

assertUniqueModules(COMMAND_MODULES);

function visit(
  command: Command,
  prefix: string,
  visitor: (path: string, command: Command) => void,
): void {
  for (const child of command.createHelp().visibleCommands(command)) {
    if (child.name() === 'help') {
      continue;
    }
    const path = prefix.length === 0 ? child.name() : `${prefix} ${child.name()}`;
    visitor(path, child);
    visit(child, path, visitor);
  }
}

/** Space-separated path of every visible command of a built program, in registration order. */
export function listCommandPaths(program: Command): readonly string[] {
  const paths: string[] = [];
  visit(program, '', (path) => {
    paths.push(path);
  });
  return paths;
}

/** Long flags declared by each command, keyed by path; the root program is keyed by the empty string. */
export function listCommandOptions(program: Command): Readonly<Record<string, readonly string[]>> {
  const flags = (command: Command): readonly string[] =>
    command.options.flatMap((option) => (option.long === undefined ? [] : [option.long]));
  const out: Record<string, readonly string[]> = { '': flags(program) };
  visit(program, '', (path, command) => {
    out[path] = flags(command);
  });
  return out;
}
