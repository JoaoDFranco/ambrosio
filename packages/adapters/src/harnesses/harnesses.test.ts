// SPDX-License-Identifier: Apache-2.0
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { HarnessSpawnContext } from '@ambrosio/app-work';
import { ok, type Clock, type Result } from '@ambrosio/kernel';
import {
  type HarnessArtifactBundle,
  type HarnessKind,
  type HarnessProbeResult,
  type HarnessTurnRequest,
  type RunEvent,
  type RunStepSpec,
  type ToolPolicy,
} from '@ambrosio/schemas';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { git, makeTempDir, removeDir } from '../git/testing/temp-repo.js';
import { SecretValue, type SecretStore } from '../secrets/keychain.js';
import { buildMinimalEnv } from '../system/env.js';
import {
  spawnStreaming,
  type StreamingExit,
  type StreamingProcess,
  type StreamingProcessSpec,
} from '../system/process.js';

import {
  HarnessArtifactService,
  RendererHarnessMountCompiler,
  compileHarnessMount,
  importHarnessArtifacts,
  type SkippedArtifact,
} from './artifact-ir-compiler.js';
import { CLI_KILL_GRACE_MS } from './cli-turn.js';
import { CursorAskTurns } from './cursor/ask-turns.js';
import { CURSOR_CLI_BINDINGS, CursorHarnessAdapter, buildAgentArgs } from './cursor/cli-runner.js';
import { CursorMcpToolDiscovery } from './cursor/mcp-tools.js';
import { createCursorSdkRunner } from './cursor/sdk-runner.js';
import { parseStreamJsonLine, toAgentEvents, toRunEvents } from './cursor/stream-json.js';
import {
  CliHarnessAdapter,
  HARNESS_CLI_BINDINGS,
  HARNESS_KINDS,
  createHarnessProbe,
  createHarnessRouter,
} from './discovery-and-adapters.js';
import { HarnessRouterAdapter } from './router.js';

const HASH = `sha256:${'a'.repeat(64)}`;
const SECRET = 'cursor-secret-value-1234';
const RUN_TOKEN = 'run-token-value-5678';

const clock: Clock = { now: () => new Date('2026-01-01T00:00:00.000Z') };

function must<T>(result: Result<T>): T {
  if (!result.ok) {
    throw new Error(`expected ok, got ${result.error.code}: ${result.error.message}`);
  }
  return result.value;
}

function errorCode<T>(result: Result<T>): string {
  if (result.ok) {
    throw new Error('expected an error result');
  }
  return result.error.code;
}

type FakeProcess = {
  readonly proc: StreamingProcess;
  readonly signals: NodeJS.Signals[];
  push(line: string): void;
  finish(code: number | null, signal?: string | null, limit?: boolean): void;
};

function createFakeProcess(
  options: { readonly stderr?: string; readonly dieOn?: readonly NodeJS.Signals[] } = {},
): FakeProcess {
  const queue: string[] = [];
  const signals: NodeJS.Signals[] = [];
  let ended = false;
  let wake: (() => void) | undefined;
  let resolveExit: (exit: StreamingExit) => void = () => undefined;
  const exit = new Promise<StreamingExit>((resolve) => {
    resolveExit = resolve;
  });
  const notify = (): void => {
    const waiter = wake;
    wake = undefined;
    waiter?.();
  };
  const finish = (code: number | null, signal: string | null = null, limit = false): void => {
    if (ended) {
      return;
    }
    ended = true;
    notify();
    resolveExit({ code, signal, outputLimitExceeded: limit });
  };
  async function* iterate(): AsyncGenerator<string, void, undefined> {
    for (;;) {
      const next = queue.shift();
      if (next !== undefined) {
        yield next;
        continue;
      }
      if (ended) {
        return;
      }
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  }
  return {
    proc: {
      lines: { [Symbol.asyncIterator]: iterate },
      stderr: () => options.stderr ?? '',
      kill: (signal) => {
        signals.push(signal);
        if (options.dieOn?.includes(signal) === true) {
          finish(null, signal);
        }
      },
      exit,
    },
    signals,
    push: (line) => {
      queue.push(line);
      notify();
    },
    finish,
  };
}

function scripted(lines: readonly string[], code: number, stderr = ''): FakeProcess {
  const fake = createFakeProcess({ stderr });
  for (const line of lines) {
    fake.push(line);
  }
  fake.finish(code);
  return fake;
}

type SpawnRecorder = {
  readonly specs: StreamingProcessSpec[];
  readonly spawn: (spec: StreamingProcessSpec) => Promise<Result<StreamingProcess>>;
};

function recorder(next: () => Result<StreamingProcess>): SpawnRecorder {
  const specs: StreamingProcessSpec[] = [];
  return {
    specs,
    spawn: (spec) => {
      specs.push(spec);
      return Promise.resolve(next());
    },
  };
}

const GOOD_LINES = [
  JSON.stringify({ type: 'system', subtype: 'init', session_id: 'chat-1' }),
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'hello' }] } }),
  JSON.stringify({ type: 'result', is_error: false, total_cost_usd: 0.25 }),
];

const policy: ToolPolicy = {
  version: 1,
  runId: 'run-1',
  stepId: 'step-1',
  shell: { allow: [], deny: [] },
  mcp: { allow: [] },
  network: false,
  writeRoots: [],
  forbiddenFlags: [],
};

type RunFixture = {
  readonly root: string;
  readonly runDir: string;
  readonly worktree: string;
  request(harness?: HarnessKind): HarnessTurnRequest;
  spec(overrides?: Partial<RunStepSpec>): RunStepSpec;
  spawn(overrides?: Partial<HarnessSpawnContext>): HarnessSpawnContext;
};

async function makeRun(harness: HarnessKind = 'cursor'): Promise<RunFixture> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ambrosio-harness-'));
  const runDir = path.join(root, 'run');
  const worktree = path.join(root, 'work');
  await mkdir(path.join(runDir, 'steps', 'step-1'), { recursive: true });
  await mkdir(path.join(runDir, 'harness-mount', harness), { recursive: true });
  await mkdir(worktree, { recursive: true });
  await writeFile(path.join(runDir, 'steps', 'step-1', 'tool-policy.json'), JSON.stringify(policy));
  await writeFile(path.join(runDir, 'hooks.json'), JSON.stringify({ version: 1, hooks: {} }));
  const authEnvName = HARNESS_CLI_BINDINGS[harness].authEnvName ?? 'UNUSED_KEY';
  return {
    root,
    runDir,
    worktree,
    request: (kind = harness) => ({
      runId: 'run-1',
      stepId: 'step-1',
      harness: kind,
      modelRole: 'carbon_max',
      modelFamily: { familyId: 'family-a', kind: 'frontier_cloud' },
      reasoningTier: 'max',
      planHash: HASH,
      policyBundleHash: HASH,
      brainWatermark: 0,
      mount: {
        runId: 'run-1',
        stepId: 'step-1',
        mountRelativeDir: `harness-mount/${kind}`,
        readOnlyMounts: [],
      },
      toolPolicy: policy,
      airgapped: false,
    }),
    spec: (overrides = {}) => ({
      worktreePath: worktree,
      blueprint: { key: 'blueprint', version: '1.0.0', compiledHash: HASH },
      model: { id: 'model-x' },
      prompt: 'do the work',
      contextPackPath: path.join(runDir, 'context.json'),
      outputs: [{ path: 'steps/step-1/result.json', schema: 'step-result' }],
      budgets: { timeoutSec: 60 },
      toolPolicy: policy,
      ...overrides,
    }),
    spawn: (overrides = {}) => ({
      runDir,
      mountRoot: path.join(runDir, 'harness-mount', harness),
      toolPolicyPath: path.join(runDir, 'steps', 'step-1', 'tool-policy.json'),
      hooksPath: path.join(runDir, 'hooks.json'),
      env: {
        PATH: '/usr/bin',
        HOME: '/tmp/home',
        [authEnvName]: SECRET,
        AMBROSIO_RUN_TOKEN: RUN_TOKEN,
      },
      allowedSecretKeys: [authEnvName, 'AMBROSIO_RUN_TOKEN'],
      ...overrides,
    }),
  };
}

function stubProbe(kind: HarnessKind): Promise<HarnessProbeResult> {
  return Promise.resolve({
    kind,
    binaryFound: true,
    versionCompatible: true,
    authReady: true,
    checkedAt: clock.now().toISOString(),
  });
}

function makeAdapter(
  kind: HarnessKind,
  spawn: SpawnRecorder,
): CliHarnessAdapter | CursorHarnessAdapter {
  let turn = 0;
  const shared = {
    spawn: spawn.spawn,
    clock,
    nextTurnId: () => {
      turn += 1;
      return `turn-${String(turn)}`;
    },
    probeKind: stubProbe,
    artifacts: new HarnessArtifactService(),
  };
  return kind === 'cursor'
    ? new CursorHarnessAdapter(shared)
    : new CliHarnessAdapter({ ...shared, kind, binding: HARNESS_CLI_BINDINGS[kind] });
}

async function collect(events: AsyncIterable<RunEvent>): Promise<RunEvent[]> {
  const out: RunEvent[] = [];
  for await (const event of events) {
    out.push(event);
  }
  return out;
}

const cleanups: string[] = [];
async function tracked(fixture: Promise<RunFixture>): Promise<RunFixture> {
  const run = await fixture;
  cleanups.push(run.root);
  return run;
}

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const dir of cleanups.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe('stream-json parsing', () => {
  it('maps valid lines to run events with sequential seq from zero', () => {
    const lines = [
      ...GOOD_LINES.slice(0, 2),
      JSON.stringify({
        type: 'tool_call',
        subtype: 'started',
        tool_call: { name: 'read', args: { a: 1 } },
      }),
      JSON.stringify({
        type: 'tool_call',
        subtype: 'completed',
        tool_call: { name: 'read', result: 'ok' },
      }),
      JSON.stringify({ type: 'file_edit', path: 'src/a.ts' }),
      JSON.stringify({ type: 'usage', input_tokens: 3, output_tokens: 4 }),
      GOOD_LINES[2] ?? '',
    ];
    const events = toRunEvents(lines, clock);
    expect(events.map((event) => event.type)).toEqual([
      'started',
      'assistant_delta',
      'tool_call',
      'tool_result',
      'file_edit',
      'usage',
      'completed',
    ]);
    expect(events.map((event) => event.seq)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(events[0]?.at).toBe('2026-01-01T00:00:00.000Z');
  });

  it('reports schema_mismatch for non-json and for invalid known shapes', () => {
    expect(errorCode(parseStreamJsonLine('not json'))).toBe('schema_mismatch');
    expect(
      errorCode(parseStreamJsonLine(JSON.stringify({ type: 'tool_call', tool_call: {} }))),
    ).toBe('schema_mismatch');
  });

  it('drops an unknown type and never maps it to a tool call', () => {
    const parsed = must(parseStreamJsonLine(JSON.stringify({ type: 'tool_use', name: 'rm' })));
    expect(parsed.kind).toBe('ignored');
    expect(toRunEvents([JSON.stringify({ type: 'tool_use', name: 'rm' })], clock)).toEqual([]);
  });

  it('maps gateway events without ever producing a final block', () => {
    const events = toAgentEvents([
      ...GOOD_LINES,
      JSON.stringify({ type: 'tool_call', subtype: 'started', tool_call: { name: 'read' } }),
      JSON.stringify({ type: 'error', message: 'bad' }),
    ]);
    expect(events.map((event) => event.type)).toEqual(['started', 'delta', 'tool', 'error']);
    expect(events[0]).toEqual({ type: 'started', cursorChatId: 'chat-1' });
    expect(events.some((event) => event.type === 'final')).toBe(false);
  });
});

describe('cursor harness adapter', () => {
  it('builds the exact argument vector', async () => {
    const run = await tracked(makeRun());
    expect(buildAgentArgs(run.spec())).toEqual([
      '-p',
      'do the work',
      '--output-format',
      'stream-json',
      '--model',
      'model-x',
    ]);
  });

  it('refuses a forbidden approval flag without spawning', async () => {
    const run = await tracked(makeRun());
    const rec = recorder(() => ok(scripted(GOOD_LINES, 0).proc));
    const adapter = makeAdapter('cursor', rec);
    for (const prompt of ['--approve-mcps', '--approve-mcps=x']) {
      const result = await adapter.startTurn(run.request(), run.spec({ prompt }), run.spawn());
      expect(errorCode(result)).toBe('forbidden');
    }
    expect(rec.specs).toHaveLength(0);
  });

  it('passes the keychain credential and the run token and no ambient provider key', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'fake-ambient-should-never-leak-0000');
    const run = await tracked(makeRun());
    const rec = recorder(() => ok(scripted(GOOD_LINES, 0).proc));
    const adapter = makeAdapter('cursor', rec);
    const handle = must(await adapter.startTurn(run.request(), run.spec(), run.spawn()));
    await handle.result();
    const env = rec.specs[0]?.env ?? {};
    expect(env['CURSOR_API_KEY']).toBe(SECRET);
    expect(env['OPENAI_API_KEY']).toBeUndefined();
    expect(env['CURSOR_CONFIG_DIR']).toBe(path.join(run.runDir, 'harness-mount', 'cursor'));
    expect(rec.specs[0]?.cwd).toBe(run.worktree);
  });

  it('refuses an unlisted denied key and an allowed list that names another secret', async () => {
    const run = await tracked(makeRun());
    const rec = recorder(() => ok(scripted(GOOD_LINES, 0).proc));
    const adapter = makeAdapter('cursor', rec);
    const base = run.spawn();
    const injected = await adapter.startTurn(
      run.request(),
      run.spec(),
      run.spawn({ env: { ...base.env, ANTHROPIC_API_KEY: 'fake-other-provider-key-0000' } }),
    );
    expect(errorCode(injected)).toBe('forbidden');
    const widened = await adapter.startTurn(
      run.request(),
      run.spec(),
      run.spawn({ allowedSecretKeys: [...base.allowedSecretKeys, 'OPENAI_API_KEY'] }),
    );
    expect(errorCode(widened)).toBe('forbidden');
    expect(rec.specs).toHaveLength(0);
  });

  it('reports harness_not_ready when the credential variable is absent', async () => {
    const run = await tracked(makeRun());
    const rec = recorder(() => ok(scripted(GOOD_LINES, 0).proc));
    const adapter = makeAdapter('cursor', rec);
    const result = await adapter.startTurn(
      run.request(),
      run.spec(),
      run.spawn({ env: { PATH: '/usr/bin' }, allowedSecretKeys: [] }),
    );
    expect(errorCode(result)).toBe('precondition_failed');
    expect(!result.ok && result.error.details?.['reason']).toBe('harness_not_ready');
  });

  it('fails closed on missing policy, hooks inside the worktree and missing hashes', async () => {
    const run = await tracked(makeRun());
    const rec = recorder(() => ok(scripted(GOOD_LINES, 0).proc));
    const adapter = makeAdapter('cursor', rec);
    await writeFile(path.join(run.worktree, 'hooks.json'), '{}');

    const missingPolicy = await adapter.startTurn(
      run.request(),
      run.spec(),
      run.spawn({ toolPolicyPath: path.join(run.runDir, 'steps', 'step-1', 'absent.json') }),
    );
    const invalidPolicyPath = path.join(run.runDir, 'steps', 'step-1', 'bad.json');
    await writeFile(invalidPolicyPath, JSON.stringify({ version: 2 }));
    const invalidPolicy = await adapter.startTurn(
      run.request(),
      run.spec(),
      run.spawn({ toolPolicyPath: invalidPolicyPath }),
    );
    const hooksInWorktree = await adapter.startTurn(
      run.request(),
      run.spec(),
      run.spawn({ hooksPath: path.join(run.worktree, 'hooks.json') }),
    );
    const noBlueprintHash = await adapter.startTurn(
      run.request(),
      run.spec({ blueprint: { key: 'b', version: '1.0.0', compiledHash: '' } }),
      run.spawn(),
    );
    const noPolicyHash = await adapter.startTurn(
      { ...run.request(), policyBundleHash: '' },
      run.spec(),
      run.spawn(),
    );
    for (const result of [
      missingPolicy,
      invalidPolicy,
      hooksInWorktree,
      noBlueprintHash,
      noPolicyHash,
    ]) {
      expect(errorCode(result)).toBe('precondition_failed');
    }
    expect(rec.specs).toHaveLength(0);
  });

  it('streams events and succeeds when the harness reports completion', async () => {
    const run = await tracked(makeRun());
    await writeFile(path.join(run.runDir, 'steps', 'step-1', 'result.json'), '{"ok":true}');
    const rec = recorder(() => ok(scripted(GOOD_LINES, 0).proc));
    const adapter = makeAdapter('cursor', rec);
    const handle = must(await adapter.startTurn(run.request(), run.spec(), run.spawn()));
    const outcome = must(await handle.result());
    const events = await collect(handle.events());
    expect(outcome.status).toBe('succeeded');
    expect(outcome.artifacts.map((artifact) => artifact.path)).toEqual([
      'steps/step-1/result.json',
    ]);
    expect(events.map((event) => event.type)).toEqual([
      'started',
      'assistant_delta',
      'usage',
      'completed',
    ]);
    expect(events.find((event) => event.type === 'usage')?.turns).toBe(1);
  });

  it('fails when the child exits zero without a completion line', async () => {
    const run = await tracked(makeRun());
    const rec = recorder(() => ok(scripted(GOOD_LINES.slice(0, 2), 0).proc));
    const adapter = makeAdapter('cursor', rec);
    const handle = must(await adapter.startTurn(run.request(), run.spec(), run.spawn()));
    const outcome = must(await handle.result());
    expect(outcome.status).toBe('failed');
    const events = await collect(handle.events());
    const last = events.at(-1);
    expect(last?.type).toBe('error');
    if (last?.type === 'error') {
      expect(last.code).toBe('external_failed');
      expect(last.message).toContain('without reporting completion');
    }
  });

  it('times out with SIGTERM then SIGKILL after the grace period', async () => {
    const run = await tracked(makeRun());
    const fake = createFakeProcess({ dieOn: ['SIGKILL'] });
    const rec = recorder(() => ok(fake.proc));
    const adapter = makeAdapter('cursor', rec);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const handle = must(
      await adapter.startTurn(
        run.request(),
        run.spec({ budgets: { timeoutSec: 10 } }),
        run.spawn(),
      ),
    );
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fake.signals).toEqual(['SIGTERM']);
    await vi.advanceTimersByTimeAsync(CLI_KILL_GRACE_MS);
    expect(fake.signals).toEqual(['SIGTERM', 'SIGKILL']);
    const outcome = must(await handle.result());
    const events = await collect(handle.events());
    expect(outcome.status).toBe('failed');
    const last = events.at(-1);
    expect(last?.type === 'error' && last.code).toBe('timeout');
  });

  it('ends with budget_exceeded when assistant turns pass the limit', async () => {
    const run = await tracked(makeRun());
    const fake = createFakeProcess({ dieOn: ['SIGTERM'] });
    const delta = JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'x' }] },
    });
    fake.push(delta);
    fake.push(delta);
    const adapter = makeAdapter(
      'cursor',
      recorder(() => ok(fake.proc)),
    );
    const handle = must(
      await adapter.startTurn(
        run.request(),
        run.spec({ budgets: { timeoutSec: 60, maxTurns: 1 } }),
        run.spawn(),
      ),
    );
    const outcome = must(await handle.result());
    const events = await collect(handle.events());
    expect(outcome.status).toBe('failed');
    const last = events.at(-1);
    expect(last?.type === 'error' && last.code).toBe('budget_exceeded');
    expect(events.filter((event) => event.type === 'assistant_delta')).toHaveLength(1);
  });

  it('maps a non-zero exit without completion to external_failed and redacts stderr', async () => {
    const run = await tracked(makeRun());
    const rec = recorder(() => ok(scripted(GOOD_LINES.slice(0, 2), 2, `boom ${SECRET}`).proc));
    const handle = must(
      await makeAdapter('cursor', rec).startTurn(run.request(), run.spec(), run.spawn()),
    );
    const outcome = must(await handle.result());
    const events = await collect(handle.events());
    expect(outcome.status).toBe('failed');
    expect(outcome.exitCode).toBe(2);
    const last = events.at(-1);
    expect(last?.type === 'error' && last.code).toBe('external_failed');
    expect(JSON.stringify(events)).not.toContain(SECRET);
  });

  it('cancels idempotently and emits nothing after the terminal event', async () => {
    const run = await tracked(makeRun());
    const fake = createFakeProcess({ dieOn: ['SIGTERM'] });
    const adapter = makeAdapter(
      'cursor',
      recorder(() => ok(fake.proc)),
    );
    const handle = must(await adapter.startTurn(run.request(), run.spec(), run.spawn()));
    expect((await handle.cancel('user asked')).ok).toBe(true);
    expect((await handle.cancel('again')).ok).toBe(true);
    const outcome = must(await handle.result());
    const events = await collect(handle.events());
    expect(outcome.status).toBe('cancelled');
    expect(events.at(-1)).toMatchObject({
      type: 'error',
      code: 'cancelled',
      message: 'user asked',
    });
    expect(events.filter((event) => event.type === 'error')).toHaveLength(1);
  });

  it('reports unavailable when the binary is missing without trying another provider', async () => {
    const run = await tracked(makeRun());
    const rec = recorder(() => ({ ok: false, error: { code: 'unavailable', message: 'missing' } }));
    const result = await makeAdapter('cursor', rec).startTurn(
      run.request(),
      run.spec(),
      run.spawn(),
    );
    expect(errorCode(result)).toBe('unavailable');
    expect(rec.specs).toHaveLength(1);
  });

  it('reports unavailable for a not-logged-in fixture', async () => {
    const run = await tracked(makeRun());
    const rec = recorder(() => ok(scripted([], 1, 'Error: not logged in').proc));
    const handle = must(
      await makeAdapter('cursor', rec).startTurn(run.request(), run.spec(), run.spawn()),
    );
    expect(errorCode(await handle.result())).toBe('unavailable');
  });
});

describe('cursor ask and plan turns', () => {
  beforeEach(() => {
  // SPIKE(POC-11): tests enable ask modes while the binding stays fail-closed in production
    (CURSOR_CLI_BINDINGS as { askModesReadOnly: boolean }).askModesReadOnly = true;
  });
  afterEach(() => {
    (CURSOR_CLI_BINDINGS as { askModesReadOnly: boolean }).askModesReadOnly = false;
  });
  function secretsWith(value: string | null): SecretStore {
    return {
      get: (name) =>
        Promise.resolve(
          ok(
            name === CURSOR_CLI_BINDINGS.credentialKey && value !== null
              ? new SecretValue(value)
              : null,
          ),
        ),
      has: () => Promise.resolve(ok(value !== null)),
      set: () => Promise.resolve(ok(undefined)),
      delete: () => Promise.resolve(ok(undefined)),
    };
  }
  const okProcess = (): Promise<
    Result<{ exitCode: number; stdout: string; stderr: string; durationMs: number }>
  > =>
    Promise.resolve(ok({ exitCode: 0, stdout: 'cursor-agent 1.2.3', stderr: '', durationMs: 1 }));
  const request = (mode: 'ask' | 'plan' | 'agent') => ({
    sessionId: '00000000-0000-4000-8000-000000000001',
    chatKind: 'ticket' as const,
    skill: 'answer',
    mode,
    workspacePath: os.tmpdir(),
    prompt: 'what is this',
    cursorChatId: 'chat-9',
  });

  async function turns(rec: SpawnRecorder, value: string | null = SECRET): Promise<CursorAskTurns> {
    const instance = new CursorAskTurns({
      spawn: rec.spawn,
      runProcess: okProcess,
      secrets: secretsWith(value),
    });
    await instance.refresh();
    return instance;
  }
  async function drain(iterable: AsyncIterable<unknown>): Promise<unknown[]> {
    const out: unknown[] = [];
    for await (const item of iterable) {
      out.push(item);
    }
    return out;
  }

  it('is unavailable until the ask modes are proven read-only', async () => {
    (CURSOR_CLI_BINDINGS as { askModesReadOnly: boolean }).askModesReadOnly = false;
    const instance = new CursorAskTurns({
      spawn: recorder(() => ok(scripted([], 0).proc)).spawn,
      runProcess: okProcess,
      secrets: secretsWith(SECRET),
    });
    await instance.refresh();
    expect(instance.available()).toBe(false);
  });

  it('runs with the minimal environment, one credential variable and a throwaway home', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'fake-ambient-should-never-leak-0000');
    const rec = recorder(() => ok(scripted(GOOD_LINES, 0).proc));
    const events = await drain(
      (await turns(rec)).turn(request('ask'), new AbortController().signal),
    );
    expect(events).toEqual([
      { type: 'started', cursorChatId: 'chat-1' },
      { type: 'delta', text: 'hello' },
    ]);
    const spec = rec.specs[0];
    const env = spec?.env ?? {};
    const base = must(buildMinimalEnv());
    expect(env).toEqual({ ...base, HOME: env['HOME'], CURSOR_API_KEY: SECRET });
    expect(env['HOME']).not.toBe(base['HOME']);
    expect(spec?.args).toContain('--mode');
    expect(spec?.args).toContain('chat-9');
  });

  it('rejects agent mode and reports a missing credential as unavailable', async () => {
    const rec = recorder(() => ok(scripted(GOOD_LINES, 0).proc));
    const signal = new AbortController().signal;
    expect(await drain((await turns(rec)).turn(request('agent'), signal))).toEqual([
      { type: 'error', code: 'validation_failed', message: 'Only ask and plan turns run here' },
    ]);
    expect(await drain((await turns(rec, null)).turn(request('plan'), signal))).toEqual([
      { type: 'unavailable', reason: 'credential_missing' },
    ]);
    expect(rec.specs).toHaveLength(0);
  });

  it('kills the child when the turn is aborted', async () => {
    const fake = createFakeProcess({ dieOn: ['SIGKILL'] });
    const controller = new AbortController();
    const instance = await turns(recorder(() => ok(fake.proc)));
    const pending = drain(instance.turn(request('ask'), controller.signal));
    await vi.waitFor(() => {
      expect(fake.signals).toEqual([]);
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    const events = await pending;
    expect(fake.signals).toContain('SIGKILL');
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'cancelled' });
  });
});

describe('cursor mcp tool discovery', () => {
  it('returns server names only and unknown capability by default', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ambrosio-mcp-'));
    cleanups.push(dir);
    const config = path.join(dir, 'mcp.json');
    await writeFile(
      config,
      JSON.stringify({
        mcpServers: { docs: { env: { TOKEN: 'x' }, args: ['--key', 'y'] }, 'bad name!': {} },
      }),
    );
    const discovery = new CursorMcpToolDiscovery({
      runProcess: () =>
        Promise.resolve(
          ok({
            exitCode: 0,
            stdout: JSON.stringify({
              tools: [{ name: 'search' }, { name: 'peek', readOnly: true }],
            }),
            stderr: '',
            durationMs: 1,
          }),
        ),
    });
    expect(
      must(await discovery.readMcpServerNames([config, path.join(dir, 'missing.json')])),
    ).toEqual(['docs']);
    expect(must(await discovery.listMcpTools('docs'))).toEqual([
      { name: 'search', capability: 'unknown' },
      { name: 'peek', capability: 'read' },
    ]);
    expect(errorCode(await discovery.listMcpTools('bad name!'))).toBe('validation_failed');
  });

  it('reports schema_mismatch and no tools for an invalid listing', async () => {
    const discovery = new CursorMcpToolDiscovery({
      runProcess: () =>
        Promise.resolve(
          ok({
            exitCode: 0,
            stdout: JSON.stringify({ tools: [{ name: 'a b' }] }),
            stderr: '',
            durationMs: 1,
          }),
        ),
    });
    expect(errorCode(await discovery.listMcpTools('docs'))).toBe('schema_mismatch');
  });
});

describe('cursor sdk runner', () => {
  it('is unsupported without a facade', async () => {
    const runner = createCursorSdkRunner();
    const result = await runner.run(
      { prompt: 'p', model: 'm', cwd: os.tmpdir(), timeoutSec: 5 },
      new AbortController().signal,
    );
    expect(errorCode(result)).toBe('unsupported');
  });
});

describe('harness probe', () => {
  const runProcess = (): Promise<
    Result<{ exitCode: number; stdout: string; stderr: string; durationMs: number }>
  > =>
    Promise.resolve(ok({ exitCode: 0, stdout: 'tool version 1.4.2', stderr: '', durationMs: 1 }));

  function secretSpy(present: readonly string[]): {
    store: SecretStore;
    get: ReturnType<typeof vi.fn>;
  } {
    const get = vi.fn(() => Promise.resolve(ok(null)));
    return {
      get,
      store: {
        get,
        has: (name) => Promise.resolve(ok(present.includes(name))),
        set: () => Promise.resolve(ok(undefined)),
        delete: () => Promise.resolve(ok(undefined)),
      },
    };
  }

  it('reports binary, version and auth readiness per kind without reading a credential', async () => {
    const spy = secretSpy(['harness.claudecode.credential', 'harness.opencode.credential']);
    const probe = createHarnessProbe({
      runProcess,
      which: (binary) => Promise.resolve(binary === 'cursor-agent' ? null : `/usr/bin/${binary}`),
      secrets: spy.store,
      clock,
      bindings: {
        ...HARNESS_CLI_BINDINGS,
        opencode: { ...HARNESS_CLI_BINDINGS.opencode, authEnvName: null, credentialKey: null },
      },
    });
    const results = must(await probe.probe());
    expect(results.map((result) => result.kind)).toEqual([...HARNESS_KINDS]);
    const byKind = new Map(results.map((result) => [result.kind, result]));
    expect(byKind.get('cursor')).toMatchObject({
      binaryFound: false,
      versionCompatible: false,
      authReady: false,
    });
    expect(byKind.get('claude-code')).toMatchObject({
      binaryFound: true,
      version: '1.4.2',
      versionCompatible: true,
      authReady: true,
    });
    expect(byKind.get('codex')?.authReady).toBe(false);
    expect(byKind.get('opencode')?.authReady).toBe(false);
    expect(spy.get).not.toHaveBeenCalled();
    expect((await probe.probeDetailed('cursor')).hookLayer).toBe('native');
    expect((await probe.probeDetailed('codex')).hookLayer).toBe('shims_only');
  });
});

describe('harness router', () => {
  it('sends each kind to its own adapter and refuses an unknown kind', async () => {
    const recs = new Map<HarnessKind, SpawnRecorder>();
    for (const kind of HARNESS_KINDS) {
      recs.set(
        kind,
        recorder(() => ok(scripted(GOOD_LINES, 0).proc)),
      );
    }
    const router = new HarnessRouterAdapter(
      Object.fromEntries(
        HARNESS_KINDS.map((kind) => [kind, makeAdapter(kind, recs.get(kind) as SpawnRecorder)]),
      ),
    );
    for (const kind of HARNESS_KINDS) {
      const run = await tracked(makeRun(kind));
      const handle = must(await router.startTurn(run.request(kind), run.spec(), run.spawn()));
      await handle.result();
      expect(recs.get(kind)?.specs).toHaveLength(1);
      expect(recs.get(kind)?.specs[0]?.command).toBe(HARNESS_CLI_BINDINGS[kind].binary);
    }
    expect(must(await router.probe()).map((result) => result.kind)).toEqual([...HARNESS_KINDS]);
    const run = await tracked(makeRun());
    const unknown = await router.startTurn(
      { ...run.request(), harness: 'unknown' as HarnessKind },
      run.spec(),
      run.spawn(),
    );
    expect(errorCode(unknown)).toBe('validation_failed');
    const partial = new HarnessRouterAdapter({});
    expect(errorCode(await partial.importArtifacts({ from: 'codex', path: run.root }))).toBe(
      'validation_failed',
    );
  });

  it('builds a router with one adapter per kind', async () => {
    const router = createHarnessRouter({
      probe: createHarnessProbe({
        runProcess: () =>
          Promise.resolve(ok({ exitCode: 0, stdout: '1.0.0', stderr: '', durationMs: 1 })),
        which: () => Promise.resolve(null),
        secrets: {
          get: () => Promise.resolve(ok(null)),
          has: () => Promise.resolve(ok(false)),
          set: () => Promise.resolve(ok(undefined)),
          delete: () => Promise.resolve(ok(undefined)),
        },
        clock,
      }),
      clock,
      nextTurnId: () => 'turn',
    });
    expect(must(await router.probe())).toHaveLength(HARNESS_KINDS.length);
  });
});

describe('spawnStreaming', () => {
  const node = (script: string): StreamingProcessSpec => ({
    command: process.execPath,
    args: ['-e', script],
    cwd: os.tmpdir(),
    env: { PATH: process.env['PATH'] ?? '' },
  });

  it('delivers lines before the child exits', async () => {
    const proc = must(
      await spawnStreaming(
        node(
          "process.stdout.write('first\\n'); setTimeout(() => process.stdout.write('second\\n'), 600);",
        ),
      ),
    );
    let exited = false;
    void proc.exit.then(() => {
      exited = true;
    });
    const iterator = proc.lines[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.value).toBe('first');
    expect(exited).toBe(false);
    const second = await iterator.next();
    expect(second.value).toBe('second');
    expect((await proc.exit).code).toBe(0);
  }, 30_000);

  it('keeps lines already read when the child is killed mid-stream', async () => {
    const proc = must(
      await spawnStreaming(
        node("process.stdout.write('kept\\n'); setInterval(() => undefined, 1000);"),
      ),
    );
    const iterator = proc.lines[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toBe('kept');
    proc.kill('SIGKILL');
    const exit = await proc.exit;
    expect(exit.signal).toBe('SIGKILL');
    expect((await iterator.next()).done).toBe(true);
  }, 30_000);

  it('keeps stdout and redacted stderr on a non-zero exit', async () => {
    const proc = must(
      await spawnStreaming(
        node(
          "process.stdout.write('out\\n'); process.stderr.write('Bearer abcdefghijklmnopqrstuvwxyz'); process.exit(3);",
        ),
      ),
    );
    const lines: string[] = [];
    for await (const line of proc.lines) {
      lines.push(line);
    }
    expect((await proc.exit).code).toBe(3);
    expect(lines).toEqual(['out']);
    expect(proc.stderr()).not.toContain('Bearer abcdefghijklmnopqrstuvwxyz');
  }, 30_000);

  it('refuses forbidden flags and reports a missing executable as unavailable', async () => {
    expect(errorCode(await spawnStreaming({ ...node(''), args: ['--approve-mcps'] }))).toBe(
      'forbidden',
    );
    expect(
      errorCode(
        await spawnStreaming({
          command: 'definitely-not-a-real-binary',
          args: [],
          cwd: os.tmpdir(),
        }),
      ),
    ).toBe('unavailable');
  });

  it('kills the child and flags the exit when output passes the cap', async () => {
    const proc = must(
      await spawnStreaming({
        ...node("setInterval(() => process.stdout.write('0123456789\\n'), 5);"),
        maxOutputBytes: 64,
      }),
    );
    for await (const line of proc.lines) {
      expect(line.length).toBeGreaterThan(0);
    }
    expect((await proc.exit).outputLimitExceeded).toBe(true);
  }, 30_000);
});

describe('artifact import and mount compilation', () => {
  let project: string;

  async function put(file: string, content: string): Promise<void> {
    const target = path.join(project, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
  }

  beforeEach(async () => {
    project = await makeTempDir('ambrosio-artifacts-');
    cleanups.push(project);
    await put('AGENTS.md', 'Shared instructions.\n');
    await put('CLAUDE.md', '---\ntitle: Claude\n---\nClaude notes.\n');
    await put('GEMINI.md', 'Gemini notes.\n');
    await put(
      '.cursor/rules/style.mdc',
      '---\ndescription: Style\nglobs: src/**/*.ts, test/**/*.ts\nalwaysApply: false\n---\nUse named exports.\n',
    );
    await put('.cursor/rules/Bad_Name.mdc', 'ignored');
    await put('.cursor/rules/notes.txt', 'ignored');
    await put(
      '.cursor/agents/helper.md',
      '---\nname: helper\ndescription: Helps\n---\nHelp out.\n',
    );
    await put(
      '.claude/agents/reviewer.md',
      '---\nname: reviewer\ndescription: Reviews\n---\nReview carefully.\n',
    );
    await put('.claude/rules/tone.md', 'Be concise.\n');
    await put('.codex/rules/safety.md', 'Stay safe.\n');
    await put('.gemini/rules/safety.md', 'Stay safe.\n');
    await put('.opencode/agent/builder.md', '---\ndescription: Builds\n---\nBuild it.\n');
  });

  const SOURCES: readonly { from: HarnessKind; names: readonly string[] }[] = [
    { from: 'cursor', names: ['agents-md', 'helper', 'style'] },
    { from: 'claude-code', names: ['agents-md', 'claude-md', 'reviewer', 'tone'] },
    { from: 'codex', names: ['agents-md', 'safety'] },
    { from: 'gemini', names: ['agents-md', 'gemini-md', 'safety'] },
    { from: 'opencode', names: ['agents-md', 'builder'] },
  ];

  it.each(SOURCES)(
    'imports the $from artifacts and reports skipped files',
    async ({ from, names }) => {
      const skipped: SkippedArtifact[] = [];
      const bundle = must(
        await importHarnessArtifacts(
          { from, path: project },
          { onSkipped: (entry) => skipped.push(entry) },
        ),
      );
      expect(bundle.artifacts.map((artifact) => artifact.name).sort()).toEqual([...names].sort());
      expect(bundle.bundleSha256).toMatch(/^sha256:[0-9a-f]{64}$/);
      for (const artifact of bundle.artifacts) {
        expect(artifact.sourceHarness).toBe(from);
        expect(artifact.contentSha256).toMatch(/^sha256:[0-9a-f]{64}$/);
      }
      if (from === 'cursor') {
        expect(skipped.map((entry) => entry.path).sort()).toEqual([
          '.cursor/rules/Bad_Name.mdc',
          '.cursor/rules/notes.txt',
        ]);
        const style = bundle.artifacts.find((artifact) => artifact.name === 'style');
        expect(style?.kind).toBe('rule');
        expect(style?.appliesTo).toEqual(['src/**/*.ts', 'test/**/*.ts']);
        expect(style?.frontmatter['description']).toBe('Style');
        expect(style?.body).toBe('Use named exports.\n');
      }
    },
  );

  function comparable(bundle: HarnessArtifactBundle): unknown[] {
    return bundle.artifacts
      .map(({ kind, name, frontmatter, body, appliesTo }) => ({
        kind,
        name,
        frontmatter,
        body,
        appliesTo,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  it('is lossless when compiled output is imported again', async () => {
    const bundle = must(await importHarnessArtifacts({ from: 'cursor', path: project }));
    for (const target of ['cursor', 'claude-code', 'codex', 'gemini', 'opencode'] as const) {
      const files = must(compileHarnessMount(bundle, target));
      const out = await makeTempDir('ambrosio-roundtrip-');
      cleanups.push(out);
      for (const file of files) {
        const relative = file.path.replace(`harness-mount/${target}/`, '');
        await mkdir(path.dirname(path.join(out, relative)), { recursive: true });
        await writeFile(path.join(out, relative), file.content);
      }
      const again = must(await importHarnessArtifacts({ from: target, path: out }));
      expect(comparable(again)).toEqual(comparable(bundle));
    }
  });

  it('compiles the mounts of two harnesses side by side without writing', () => {
    const compiler = new RendererHarnessMountCompiler();
    const bundle: HarnessArtifactBundle = {
      artifacts: [
        {
          kind: 'rule',
          name: 'style',
          sourceHarness: 'cursor',
          sourcePath: '.cursor/rules/style.mdc',
          frontmatter: {},
          body: 'Use named exports.\n',
          appliesTo: [],
          contentSha256: HASH,
        },
      ],
      bundleSha256: HASH,
    };
    const files = must(
      compiler.compile({ bundle, harnesses: ['cursor', 'claude-code', 'cursor'] }),
    );
    expect(files.map((file) => file.path)).toEqual([
      'harness-mount/cursor/.cursor/rules/style.mdc',
      'harness-mount/claude-code/.claude/rules/style.md',
    ]);
    for (const file of files) {
      expect(file.sha256).toMatch(/^sha256:[0-9a-f]{64}$/);
    }
  });

  describe('mount', () => {
    async function sealedRun(
      parent: string,
    ): Promise<{ runDir: string; bundle: HarnessArtifactBundle }> {
      const bundle = must(await importHarnessArtifacts({ from: 'cursor', path: project }));
      const runDir = path.join(parent, 'run');
      for (const file of must(compileHarnessMount(bundle, 'cursor'))) {
        await mkdir(path.dirname(path.join(runDir, file.path)), { recursive: true });
        await writeFile(path.join(runDir, file.path), file.content);
      }
      return { runDir, bundle };
    }
    const service = new HarnessArtifactService();
    const input = (
      runDir: string,
      bundle: HarnessArtifactBundle,
    ): Parameters<HarnessArtifactService['mount']>[0] => ({
      runId: 'run-1',
      stepId: 'step-1',
      harness: 'cursor',
      runDir,
      bundle,
      contextPackPath: path.join(runDir, 'steps', 'step-1', 'context.json'),
      readOnlyShadowPaths: ['shadow/repo'],
    });

    it('verifies the sealed files and returns run-relative paths', async () => {
      const parent = await makeTempDir('ambrosio-mount-');
      cleanups.push(parent);
      const { runDir, bundle } = await sealedRun(parent);
      const mount = must(await service.mount(input(runDir, bundle)));
      expect(mount.mountRelativeDir).toBe('harness-mount/cursor');
      expect(mount.readOnlyMounts).toEqual([
        { label: 'tool_policy', relativePath: 'steps/step-1/tool-policy.json' },
        { label: 'hooks', relativePath: 'hooks.json' },
        { label: 'context_pack', relativePath: 'steps/step-1/context.json' },
        { label: 'repo_shadow', relativePath: 'shadow/repo' },
      ]);
    });

    it('refuses a missing or altered file as an invariant violation', async () => {
      const parent = await makeTempDir('ambrosio-mount-');
      cleanups.push(parent);
      const { runDir, bundle } = await sealedRun(parent);
      const style = path.join(runDir, 'harness-mount', 'cursor', '.cursor', 'rules', 'style.mdc');
      await writeFile(style, `${await readFile(style, 'utf8')}extra`);
      expect(errorCode(await service.mount(input(runDir, bundle)))).toBe('invariant_violated');
      await rm(style);
      expect(errorCode(await service.mount(input(runDir, bundle)))).toBe('invariant_violated');
    });

    it('refuses a mount root inside a git worktree', async () => {
      const repo = await makeTempDir('ambrosio-mount-repo-');
      cleanups.push(repo);
      await git(repo, ['init', '-q']);
      const { runDir, bundle } = await sealedRun(repo);
      expect(errorCode(await service.mount(input(runDir, bundle)))).toBe('precondition_failed');
      await removeDir(repo);
    });
  });

  it('refuses a symlink that escapes the import root', async () => {
    const outside = await makeTempDir('ambrosio-outside-');
    cleanups.push(outside);
    await writeFile(path.join(outside, 'secret.md'), 'outside');
    await symlink(
      path.join(outside, 'secret.md'),
      path.join(project, '.cursor', 'rules', 'escape.mdc'),
    );
    expect(errorCode(await importHarnessArtifacts({ from: 'cursor', path: project }))).toBe(
      'forbidden',
    );
  });
});
