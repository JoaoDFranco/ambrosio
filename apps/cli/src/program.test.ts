// SPDX-License-Identifier: Apache-2.0
import { Command } from 'commander';
import { describe, expect, it, vi } from 'vitest';

import { appError, ERROR_CODES, InvariantError } from '@ambrosio/kernel';

import type { CliContext, CommandModule } from './context.js';
import { createCliContext } from './context.js';
import {
  buildProgram,
  CliExecutionError,
  EXIT_FAILURE,
  EXIT_OK,
  EXIT_USAGE,
  exitCodeFor,
  runCli,
} from './program.js';

type TestCliContext = CliContext & {
  getStdoutText(): string;
  getStderrText(): string;
};

function fakeContext(overrides?: Partial<CliContext>): TestCliContext {
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const ctx = createCliContext({
    env: {},
    osHomeDir: '/tmp/home',
    stdout: {
      write: (s: string): boolean => {
        stdoutChunks.push(s);
        return true;
      },
    },
    stderr: {
      write: (s: string): boolean => {
        stderrChunks.push(s);
        return true;
      },
    },
    isTty: true,
    fetch: vi.fn() as typeof fetch,
    exec: () => Promise.reject(new Error('exec not stubbed')),
    now: { now: () => new Date('2026-01-01T00:00:00.000Z') },
  }) as TestCliContext;

  ctx.getStdoutText = (): string => stdoutChunks.join('');
  ctx.getStderrText = (): string => stderrChunks.join('');

  if (overrides !== undefined) {
    Object.assign(ctx, overrides);
  }
  return ctx;
}

describe('buildProgram', () => {
  it('registers global --json and --server and applies module commands in order', () => {
    const ctx = fakeContext();
    const order: string[] = [];
    const modules: CommandModule[] = [
      {
        name: 'first',
        register(program: Command): void {
          program
            .command('alpha')
            .description('a')
            .action(() => {
              order.push('alpha');
            });
        },
      },
      {
        name: 'second',
        register(program: Command): void {
          program
            .command('beta')
            .description('b')
            .action(() => {
              order.push('beta');
            });
        },
      },
    ];
    const program = buildProgram(modules, ctx);
    const flags = program.options.filter((o) => o.long).map((o) => o.long);
    expect(flags).toContain('--json');
    expect(flags).toContain('--server');
    expect(flags).toContain('--workspace');

    const names = program.commands.map((c) => c.name());
    expect(names).toEqual(['alpha', 'beta']);
  });

  it('throws InvariantError when two modules register the same subcommand', () => {
    const ctx = fakeContext();
    const dupCmd: CommandModule = {
      name: 'a',
      register(program: Command): void {
        program.command('same').action(() => {});
      },
    };
    const dupCmd2: CommandModule = {
      name: 'b',
      register(program: Command): void {
        program.command('same').action(() => {});
      },
    };
    expect(() => buildProgram([dupCmd, dupCmd2], ctx)).toThrow(InvariantError);
  });

  it('throws InvariantError when two modules add the same command with addCommand', () => {
    const ctx = fakeContext();
    const dupAdd: CommandModule = {
      name: 'ac1',
      register(program: Command): void {
        program.addCommand(new Command('same').action(() => {}));
      },
    };
    const dupAdd2: CommandModule = {
      name: 'ac2',
      register(program: Command): void {
        program.addCommand(new Command('same').action(() => {}));
      },
    };
    expect(() => buildProgram([dupAdd, dupAdd2], ctx)).toThrow(InvariantError);
  });

  it('throws InvariantError when two modules share the same name', () => {
    const ctx = fakeContext();
    const a: CommandModule = {
      name: 'dup',
      register(program: Command): void {
        program.command('x').action(() => {});
      },
    };
    const b: CommandModule = {
      name: 'dup',
      register(program: Command): void {
        program.command('y').action(() => {});
      },
    };
    expect(() => buildProgram([a, b], ctx)).toThrow(InvariantError);
  });
});

describe('exitCodeFor', () => {
  it('maps every error code, including the appended ones, to the shared failure status', () => {
    for (const code of ERROR_CODES) {
      expect(exitCodeFor(code)).toBe(EXIT_FAILURE);
    }
    expect(exitCodeFor('workspace_mismatch')).toBe(EXIT_FAILURE);
    expect(exitCodeFor('unsupported_in_none_mode')).toBe(EXIT_FAILURE);
  });
});

describe('global --workspace option', () => {
  function probeModule(seen: string[]): CommandModule {
    return {
      name: 'probe',
      register(program: Command, ctx: CliContext): void {
        program
          .command('probe')
          .description('records the selected workspace')
          .action(async () => {
            const slug = await ctx.workspace();
            seen.push(slug.ok ? slug.value : `error:${slug.error.code}`);
          });
      },
    };
  }

  it.each([
    [['--workspace', 'team-a', 'probe']],
    [['probe', '--workspace', 'team-a']],
    [['--workspace=team-a', 'probe']],
  ])('selects the workspace for %j', async (argv) => {
    const ctx = fakeContext();
    const seen: string[] = [];
    const code = await runCli(argv, [probeModule(seen)], ctx);
    expect(code).toBe(EXIT_OK);
    expect(seen).toEqual(['team-a']);
  });

  it('falls back to the default workspace when no option is given', async () => {
    const ctx = fakeContext();
    const seen: string[] = [];
    const code = await runCli(['probe'], [probeModule(seen)], ctx);
    expect(code).toBe(EXIT_OK);
    expect(seen).toEqual(['default']);
  });

  it('reports an invalid slug as validation_failed instead of using it', async () => {
    const ctx = fakeContext();
    const seen: string[] = [];
    await runCli(['--workspace', '../evil', 'probe'], [probeModule(seen)], ctx);
    expect(seen).toEqual(['error:validation_failed']);
  });
});

describe('runCli', () => {
  it('returns EXIT_USAGE for an unknown global option', async () => {
    const ctx = fakeContext();
    const code = await runCli(['--not-a-real-option'], [], ctx);
    expect(code).toBe(EXIT_USAGE);
  });

  it('returns EXIT_USAGE when a registered subcommand misses a required argument', async () => {
    const ctx = fakeContext();
    const mods: CommandModule[] = [
      {
        name: 'need-arg',
        register(program: Command): void {
          program.command('need <id>').action(() => {
            // no-op
          });
        },
      },
    ];
    const code = await runCli(['need'], mods, ctx);
    expect(code).toBe(EXIT_USAGE);
  });

  it('returns EXIT_USAGE for an unknown option on a subcommand', async () => {
    const ctx = fakeContext();
    const mods: CommandModule[] = [
      {
        name: 'sub',
        register(program: Command): void {
          program.command('ping').action(() => {});
        },
      },
    ];
    const code = await runCli(['ping', '--not-real'], mods, ctx);
    expect(code).toBe(EXIT_USAGE);
  });

  it('returns EXIT_OK for subcommand help in json mode and prints help to stdout', async () => {
    const ctx = fakeContext();
    const mods: CommandModule[] = [
      {
        name: 'h',
        register(program: Command): void {
          program
            .command('fine')
            .description('ok')
            .action(() => {});
        },
      },
    ];
    const code = await runCli(['--json', 'fine', '--help'], mods, ctx);
    expect(code).toBe(EXIT_OK);
    expect(ctx.getStdoutText()).toContain('Usage:');
  });

  it('writes a single ProblemDetails line to stderr for --json with a usage error', async () => {
    const ctx = fakeContext();
    const code = await runCli(['--json', 'nosuch'], [], ctx);
    expect(code).toBe(EXIT_USAGE);
    const errText = ctx.getStderrText().trim();
    const lines = errText.split('\n').filter((line: string) => line.length > 0);
    expect(lines.length).toBe(1);
    const doc = JSON.parse(lines[0] ?? '{}') as { code?: string };
    expect(doc.code).toBe('validation_failed');
    expect(ctx.getStdoutText()).toBe('');
  });

  it('writes a JSON failure to stderr when --json is set and a module name is duplicated', async () => {
    const ctx = fakeContext();
    const mk = (): CommandModule => ({
      name: 'dup',
      register(program: Command): void {
        program.command(`c${Math.random().toString(36).slice(2)}`).action(() => {});
      },
    });
    const code = await runCli(['--json', 'x'], [mk(), mk()], ctx);
    expect(code).toBe(exitCodeFor('invariant_violated'));
    const doc = JSON.parse(ctx.getStderrText().trim()) as { code?: string };
    expect(doc.code).toBe('invariant_violated');
    expect(ctx.getStdoutText()).toBe('');
  });

  it('does not switch to json mode for a --json token after the -- terminator', async () => {
    const ctx = fakeContext();
    const mods: CommandModule[] = [
      {
        name: 'pos',
        register(program: Command): void {
          program
            .command('echo [words...]')
            .description('echo')
            .action(() => {
              throw new CliExecutionError(appError('not_found', 'gone'));
            });
        },
      },
    ];
    const code = await runCli(['echo', '--', '--json'], mods, ctx);
    expect(code).toBe(exitCodeFor('not_found'));
    expect(ctx.getStderrText()).toContain('error[not_found]: gone');
  });

  it('returns EXIT_USAGE without exiting when an addCommand subcommand misses an argument', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((): never => {
      throw new Error('process.exit called');
    });
    try {
      const ctx = fakeContext();
      const mods: CommandModule[] = [
        {
          name: 'added',
          register(program: Command): void {
            program.addCommand(
              new Command('x').argument('<id>').action(() => {
                // no-op
              }),
            );
          },
        },
      ];
      const code = await runCli(['x'], mods, ctx);
      expect(code).toBe(EXIT_USAGE);
      expect(exitSpy).not.toHaveBeenCalled();
      expect(ctx.getStderrText()).toContain('missing required argument');
    } finally {
      exitSpy.mockRestore();
    }
  });

  it('writes one ProblemDetails line for a usage error in an addCommand subcommand with --json', async () => {
    const ctx = fakeContext();
    const mods: CommandModule[] = [
      {
        name: 'added',
        register(program: Command): void {
          const parent = new Command('grp');
          parent.addCommand(new Command('x').argument('<id>').action(() => {}));
          program.addCommand(new Command('x').argument('<id>').action(() => {}));
          program.addCommand(parent);
        },
      },
    ];
    for (const argv of [
      ['--json', 'x'],
      ['--json', 'grp', 'x'],
    ]) {
      const code = await runCli(argv, mods, ctx);
      expect(code).toBe(EXIT_USAGE);
    }
    const lines = ctx
      .getStderrText()
      .split('\n')
      .filter((line: string) => line.length > 0);
    expect(lines.length).toBe(2);
    for (const line of lines) {
      const doc = JSON.parse(line) as { code?: string };
      expect(doc.code).toBe('validation_failed');
    }
    expect(ctx.getStdoutText()).toBe('');
  });

  it('takes the output mode from the parsed global options when a --json token is passed through to a subcommand', async () => {
    const ctx = fakeContext();
    const mods: CommandModule[] = [
      {
        name: 'pass',
        register(program: Command): void {
          program.enablePositionalOptions();
          program
            .command('wrap [args...]')
            .passThroughOptions()
            .action(() => {
              throw new CliExecutionError(appError('not_found', 'gone'));
            });
        },
      },
    ];
    const code = await runCli(['wrap', 'tool', '--json'], mods, ctx);
    expect(code).toBe(exitCodeFor('not_found'));
    expect(ctx.getStderrText()).toContain('error[not_found]: gone');
  });

  it('returns a non-zero code when a command throws CliExecutionError', async () => {
    const ctx = fakeContext();
    const mods: CommandModule[] = [
      {
        name: 'fail',
        register(program: Command): void {
          program.command('boom').action(() => {
            throw new CliExecutionError(appError('not_found', 'missing'));
          });
        },
      },
    ];
    const code = await runCli(['boom'], mods, ctx);
    expect(code).toBe(exitCodeFor('not_found'));
  });

  it('returns EXIT_OK when a command succeeds', async () => {
    const ctx = fakeContext();
    const mods: CommandModule[] = [
      {
        name: 'ok',
        register(program: Command): void {
          program.command('fine').action(() => {
            // no-op
          });
        },
      },
    ];
    const code = await runCli(['fine'], mods, ctx);
    expect(code).toBe(EXIT_OK);
  });

  it('writes JSON failure to stderr when --json is used with a failing command', async () => {
    const ctx = fakeContext();
    const mods: CommandModule[] = [
      {
        name: 'failmod',
        register(program: Command): void {
          program.command('fail').action(() => {
            throw new CliExecutionError(appError('not_found', 'gone'));
          });
        },
      },
    ];
    const code = await runCli(['fail', '--json'], mods, ctx);
    expect(code).toBe(exitCodeFor('not_found'));
    const errText = ctx.getStderrText().trim();
    const lines = errText.split('\n').filter((line: string) => line.length > 0);
    expect(lines.length).toBe(1);
    const doc = JSON.parse(lines[0] ?? '{}') as { code?: string };
    expect(doc.code).toBe('not_found');
    expect(ctx.getStdoutText()).toBe('');
  });
});
