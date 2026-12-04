// SPDX-License-Identifier: Apache-2.0
import {
  CommanderError,
  Command,
  type CommandOptions,
  type ExecutableCommandOptions,
} from 'commander';

import {
  appError,
  assertNever,
  InvariantError,
  invariant,
  redactionMarker,
  SECRET_PATTERNS,
  type AppError,
  type ErrorCode,
} from '@ambrosio/kernel';

import type { CommandModule, CliContext } from './context.js';

export const EXIT_OK = 0 as const;
export const EXIT_FAILURE = 1 as const;
export const EXIT_USAGE = 2 as const;

/**
 * Maps domain error codes to process exit status. Every expected failure shares one non-zero
 * code so scripts can treat any CLI error uniformly; usage mistakes stay distinct from runtime errors.
 */
export function exitCodeFor(code: ErrorCode): number {
  switch (code) {
    case 'validation_failed':
    case 'not_found':
    case 'conflict':
    case 'approval_required':
    case 'approval_invalid':
    case 'approval_used':
    case 'forbidden':
    case 'stale':
    case 'precondition_failed':
    case 'external_failed':
    case 'timeout':
    case 'unavailable':
    case 'rate_limited':
    case 'invariant_violated':
    case 'unsupported':
    case 'cancelled':
    case 'budget_exceeded':
    case 'toggle_off':
    case 'schema_mismatch':
    case 'unknown_outcome':
    case 'base_revision_changed':
    case 'payload_hash_mismatch':
    case 'ground_truth_changed':
    case 'changeset_pending':
    case 'unsupported_in_none_mode':
    case 'workspace_mismatch':
      return EXIT_FAILURE;
    default:
      return assertNever(code);
  }
}

export class CliExecutionError extends Error {
  override readonly name = 'CliExecutionError';
  readonly error: AppError;

  constructor(error: AppError) {
    super(error.message);
    this.error = error;
  }
}

function redactUnexpected(message: string): string {
  let out = message;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern.regex, redactionMarker(pattern.label));
  }
  return out;
}

function readGlobalCliFlags(argv: readonly string[]): {
  json: boolean;
  server?: string;
  workspace?: string;
} {
  let json = false;
  let server: string | undefined;
  let workspace: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === undefined || a === '--') {
      break;
    }
    if (a === '--json') {
      json = true;
    }
    if (a === '--server') {
      const next = argv[i + 1];
      if (next !== undefined) {
        server = next;
        i++;
      }
    } else if (a.startsWith('--server=')) {
      server = a.slice('--server='.length);
    }
    if (a === '--workspace') {
      const next = argv[i + 1];
      if (next !== undefined) {
        workspace = next;
        i++;
      }
    } else if (a.startsWith('--workspace=')) {
      workspace = a.slice('--workspace='.length);
    }
  }
  return { json, server, workspace };
}

/**
 * Output mode shared by the framework writers. It starts from a pre-scan of argv so usage errors
 * raised before any action are reported in the right mode, and is replaced by Commander's own
 * parse of the global options as soon as an action is about to run.
 */
type OutputMode = {
  json: boolean;
  readonly out: string[];
  readonly err: string[];
};

function inheritRootSettings(cmd: Command, program: Command): void {
  cmd.copyInheritedSettings(program);
  for (const child of cmd.commands) {
    inheritRootSettings(child, program);
  }
}

function installDuplicateCommandGuards(program: Command): void {
  const seenNames = new Set<string>();

  const originalCommand = program.command.bind(program);

  function guardCommand(
    nameAndArgs: string,
    opts?: CommandOptions,
  ): ReturnType<Command['createCommand']>;
  function guardCommand(
    nameAndArgs: string,
    description: string,
    opts?: ExecutableCommandOptions,
  ): Command;
  function guardCommand(
    nameAndArgs: string,
    descriptionOrOpts?: string | CommandOptions,
    opts?: ExecutableCommandOptions,
  ): Command {
    const firstToken = nameAndArgs.trim().split(/\s+/)[0];
    if (firstToken !== undefined && firstToken.length > 0) {
      invariant(!seenNames.has(firstToken), `Duplicate command name: ${firstToken}`);
      seenNames.add(firstToken);
    }
    if (typeof descriptionOrOpts === 'string') {
      return originalCommand(nameAndArgs, descriptionOrOpts, opts);
    }
    return originalCommand(nameAndArgs, descriptionOrOpts);
  }

  program.command = guardCommand;

  const originalAddCommand = program.addCommand.bind(program);
  const wrappedAddCommand: typeof program.addCommand = (cmd, opts) => {
    const n = cmd.name();
    invariant(!seenNames.has(n), `Duplicate command name: ${n}`);
    seenNames.add(n);
    inheritRootSettings(cmd, program);
    return originalAddCommand(cmd, opts);
  };
  program.addCommand = wrappedAddCommand;
}

function createProgram(
  modules: readonly CommandModule[],
  ctx: CliContext,
  mode: OutputMode | undefined,
): Command {
  const program = new Command('ambrosio');
  program.exitOverride();

  program
    .option('--json', 'Emit machine-readable JSON', false)
    .option('--server <url>', 'Override the API base URL')
    .option(
      '--workspace <slug>',
      'Workspace to act on; defaults to AMBROSIO_WORKSPACE, then the home config',
    )
    .configureOutput({
      writeOut: (str) => {
        if (mode?.json === true) {
          mode.out.push(str);
          return;
        }
        ctx.output.writeOut(str);
      },
      writeErr: (str) => {
        if (mode?.json === true) {
          mode.err.push(str);
          return;
        }
        ctx.output.writeErr(str);
      },
    });

  program.hook('preAction', (thisCommand) => {
    const opts = thisCommand.optsWithGlobals<{
      json?: boolean;
      server?: string;
      workspace?: string;
    }>();
    const json = Boolean(opts.json);
    if (mode !== undefined) {
      mode.json = json;
    }
    ctx.configure({ json, server: opts.server, workspace: opts.workspace });
  });

  installDuplicateCommandGuards(program);

  const seenModuleNames = new Set<string>();

  for (const mod of modules) {
    invariant(!seenModuleNames.has(mod.name), `Duplicate module name: ${mod.name}`);
    seenModuleNames.add(mod.name);
    mod.register(program, ctx);
  }

  return program;
}

/**
 * Builds the root command with the global options and every module's commands registered in order.
 */
export function buildProgram(modules: readonly CommandModule[], ctx: CliContext): Command {
  return createProgram(modules, ctx, undefined);
}

export async function runCli(
  argv: readonly string[],
  modules: readonly CommandModule[],
  ctx: CliContext,
): Promise<number> {
  const flags = readGlobalCliFlags(argv);
  ctx.configure({ json: flags.json, server: flags.server, workspace: flags.workspace });
  const mode: OutputMode = { json: flags.json, out: [], err: [] };
  const flush = (): void => {
    for (const s of mode.out) {
      ctx.output.writeOut(s);
    }
    for (const s of mode.err) {
      ctx.output.writeErr(s);
    }
  };
  try {
    const program = createProgram(modules, ctx, mode);

    await program.parseAsync([...argv], { from: 'user' });
    flush();
    return EXIT_OK;
  } catch (caught: unknown) {
    if (caught instanceof CommanderError) {
      if (caught.exitCode === 0) {
        flush();
        return EXIT_OK;
      }
      if (mode.json) {
        ctx.output.failure(appError('validation_failed', redactUnexpected(caught.message)));
      } else {
        flush();
      }
      return EXIT_USAGE;
    }
    if (caught instanceof InvariantError) {
      ctx.output.failure(appError('invariant_violated', redactUnexpected(caught.message)));
      return EXIT_FAILURE;
    }
    if (caught instanceof CliExecutionError) {
      ctx.output.failure(caught.error);
      return exitCodeFor(caught.error.code);
    }
    if (caught instanceof Error) {
      ctx.output.failure(appError('external_failed', redactUnexpected(caught.message)));
      return EXIT_FAILURE;
    }
    ctx.output.failure(appError('external_failed', 'Unexpected failure'));
    return EXIT_FAILURE;
  }
}
