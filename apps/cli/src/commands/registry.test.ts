// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { buildProgram } from '../program.js';
import { createCliHarness, type CliHarness } from '../testing/cli-harness.js';

import { COMMAND_MODULES, listCommandOptions, listCommandPaths } from './index.js';
import { infraCommands } from './infra.js';

const EXPECTED_PATHS = [
  'up',
  'down',
  'status',
  'open',
  'backup',
  'restore',
  'workspace',
  'workspace init',
  'workspace list',
  'workspace switch',
  'workspace admin',
  'project',
  'project new',
  'project list',
  'project show',
  'project archive',
  'project handoff',
  'project resume',
  'project bind-brains',
  'study',
  'study task',
  'study task add',
  'study task list',
  'study compile',
  'ticket',
  'ticket new',
  'ticket search',
  'ticket publish',
  'ingest',
  'brain',
  'brain search',
  'brain mount',
  'brain mount list',
  'brain mount add',
  'brain mount remove',
  'brain sync',
  'brain outbox',
  'brain promote',
  'brain transfer',
  'brain transfer new',
  'brain transfer verify',
  'brain transfer inject',
  'brain indexes',
  'brain reindex',
  'brain reindex rollback',
  'knowledge',
  'knowledge init',
  'work',
  'work import',
  'intake',
  'plan',
  'plan approve',
  'run',
  'run start',
  'run cancel',
  'review',
  'review note',
  'agent',
  'agent list',
  'agent import',
  'agent export',
  'agent propose',
  'agent trust',
  'ecosystem',
  'ecosystem scan',
  'ecosystem restore',
  'models',
  'models bakeoff',
  'models list',
  'models probe-local',
  'models cascade-preview',
  'models lora',
  'models lora list',
  'models lora register',
  'models lora bakeoff',
  'eval',
  'eval blueprint',
  'eval baseline',
  'eval run',
  'eval readout-v2',
  'pack',
  'pack lint',
  'sql',
  'outbox',
  'outbox list',
  'export',
  'export prov-o',
  'changeset',
  'changeset list',
  'changeset show',
  'changeset gate',
  'changeset publish',
  'changeset revert',
  'source',
  'source event',
  'privacy',
  'privacy purge',
  'decision',
  'decision trace',
  'decision precedents',
  'judge',
  'judge measure',
  'dream',
  'dream run',
  'dream catch-up',
  'dream status',
  'dream pause',
  'dream resume',
  'dream timers',
  'dream timers status',
  'dream timers install',
  'dream timers uninstall',
  'library',
  'library list',
  'library import',
  'library export',
  'library place',
  'package',
  'package list',
  'package import',
  'package scan',
  'package activate',
  'package export',
  'package flavour',
  'harness',
  'harness list',
  'harness probe',
  'harness import',
  'egm',
  'egm bootstrap',
  'egm brainstorm',
  'egm draft',
  'egm review',
  'egm resolve',
  'egm drift-report',
  'signal',
  'signal list',
  'signal proceed',
  'signal ignore',
  'signal rules',
  'signal rules show',
  'signal rules set',
  'dlq',
  'dlq list',
  'dlq replay',
  'admission',
  'admission list',
  'admission show',
  'admission outbox',
  'admission withdraw',
];

const tempDirs: string[] = [];

async function harness(): Promise<CliHarness> {
  const home = await mkdtemp(path.join(os.tmpdir(), 'amb-registry-'));
  tempDirs.push(home);
  return createCliHarness({ home });
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe('command registry', () => {
  it('lists every contract command path in registration order', async () => {
    const { ctx } = await harness();
    expect(listCommandPaths(buildProgram(COMMAND_MODULES, ctx))).toEqual(EXPECTED_PATHS);
  });

  it('registers the infrastructure verbs before every other module', () => {
    expect(COMMAND_MODULES[0]).toBe(infraCommands);
  });

  it('gives every module a distinct name', () => {
    const names = COMMAND_MODULES.map((mod) => mod.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it('exposes the skip flag on run start and the global flags on the root', async () => {
    const { ctx } = await harness();
    const options = listCommandOptions(buildProgram(COMMAND_MODULES, ctx));
    expect(options['run start']).toContain('--skip');
    expect(options['']).toEqual(expect.arrayContaining(['--json', '--server', '--workspace']));
  });

  it('adds the oss demo flag to up', async () => {
    const { ctx } = await harness();
    const options = listCommandOptions(buildProgram(COMMAND_MODULES, ctx));
    expect(options['up']).toEqual(expect.arrayContaining(['--dev', '--oss-demo']));
  });

  it('accepts pkg as an alias of package', async () => {
    const { ctx } = await harness();
    const program = buildProgram(COMMAND_MODULES, ctx);
    expect(program.commands.find((command) => command.name() === 'package')?.aliases()).toEqual([
      'pkg',
    ]);
  });

  it('throws when a module is registered twice', async () => {
    const { ctx } = await harness();
    expect(() => buildProgram([infraCommands, infraCommands], ctx)).toThrow(/Duplicate/);
  });
});
