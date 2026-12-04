// SPDX-License-Identifier: Apache-2.0
import { getEventListeners } from 'node:events';
import { mkdtempSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { PROCESS_SIGKILL_GRACE_MS, runProcess } from './process.js';

const ORIGINAL_ENV = { ...process.env };

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe('runProcess', () => {
  it('runs node with literal shell metacharacters in the argument array', async () => {
    const result = await runProcess({
      command: process.execPath,
      args: ['-e', 'console.log(process.argv[1])', 'a;echo hacked'],
      cwd: os.tmpdir(),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.exitCode).toBe(0);
    expect(result.value.stdout.trim()).toBe('a;echo hacked');
  }, 30_000);

  it('rejects invalid cwd and forbidden flags before spawn', async () => {
    const cwdResult = await runProcess({
      command: process.execPath,
      args: ['-e', 'process.exit(0)'],
      cwd: 'relative/path',
    });
    expect(cwdResult.ok).toBe(false);
    if (cwdResult.ok) {
      return;
    }
    expect(cwdResult.error.code).toBe('validation_failed');

    const forbiddenResult = await runProcess({
      command: process.execPath,
      args: ['--approve-mcps'],
      cwd: os.tmpdir(),
    });
    expect(forbiddenResult.ok).toBe(false);
    if (forbiddenResult.ok) {
      return;
    }
    expect(forbiddenResult.error.code).toBe('forbidden');
  });

  it('times out a sleeping child and caps combined output size', async () => {
    const timeoutResult = await runProcess({
      command: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 60_000)'],
      cwd: os.tmpdir(),
      timeoutMs: 50,
    });
    expect(timeoutResult.ok).toBe(false);
    if (timeoutResult.ok) {
      return;
    }
    expect(timeoutResult.error.code).toBe('timeout');

    const floodResult = await runProcess({
      command: process.execPath,
      args: ['-e', 'process.stdout.write("x".repeat(500))'],
      cwd: os.tmpdir(),
      maxOutputBytes: 32,
      timeoutMs: 5_000,
    });
    expect(floodResult.ok).toBe(false);
    if (floodResult.ok) {
      return;
    }
    expect(floodResult.error.code).toBe('external_failed');
    expect(floodResult.error.details?.['reason']).toBe('output_limit_exceeded');
  }, 30_000);

  it('excludes parent LLM keys from the child environment and redacts stderr tokens', async () => {
    process.env['OPENAI_API_KEY'] = 'sk-parent-value-should-not-leak';
    const script = [
      'if (process.env.OPENAI_API_KEY) process.exit(2);',
      'process.stderr.write("failed ghp_abcdefghijklmnopqrstuvwxyz1234567890\\n");',
      'process.exit(3);',
    ].join('');
    const result = await runProcess({
      command: process.execPath,
      args: ['-e', script],
      cwd: os.tmpdir(),
    });

    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('external_failed');
    expect(result.error.details?.['stderrExcerpt']).toContain('[REDACTED]');
    expect(result.error.details?.['stderrExcerpt']).not.toContain('ghp_');
    expect(result.error.message).not.toContain('sk-parent');
  }, 30_000);

  it('returns timeout when a child ignores SIGTERM until SIGKILL', async () => {
    vi.useFakeTimers();
    try {
      const script = ["process.on('SIGTERM', () => {});", 'setInterval(() => {}, 1_000);'].join('');
      const pending = runProcess({
        command: process.execPath,
        args: ['-e', script],
        cwd: os.tmpdir(),
        timeoutMs: 50,
      });
      await vi.advanceTimersByTimeAsync(50 + PROCESS_SIGKILL_GRACE_MS + 100);
      const result = await pending;
      expect(result.ok).toBe(false);
      if (result.ok) {
        return;
      }
      expect(result.error.code).toBe('timeout');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not throw when stdin write hits EPIPE on an immediate exit', async () => {
    const script = 'process.exit(0);';
    const result = await runProcess({
      command: process.execPath,
      args: ['-e', script],
      cwd: os.tmpdir(),
      stdin: 'x'.repeat(64_000),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.exitCode).toBe(0);
  }, 30_000);

  it('returns cancelled for abort signals and unavailable for missing executables', async () => {
    const controller = new AbortController();
    controller.abort();
    const cancelled = await runProcess({
      command: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 10_000)'],
      cwd: os.tmpdir(),
      signal: controller.signal,
    });
    expect(cancelled.ok).toBe(false);
    if (cancelled.ok) {
      return;
    }
    expect(cancelled.error.code).toBe('cancelled');

    const missing = await runProcess({
      command: path.join(os.tmpdir(), 'ambrosio-missing-binary'),
      args: [],
      cwd: os.tmpdir(),
    });
    expect(missing.ok).toBe(false);
    if (missing.ok) {
      return;
    }
    expect(missing.error.code).toBe('unavailable');
  });

  it('releases its abort listener on a shared signal once each run settles', async () => {
    const controller = new AbortController();
    for (let run = 0; run < 4; run += 1) {
      const result = await runProcess({
        command: process.execPath,
        args: ['-e', run % 2 === 0 ? 'process.exit(0)' : 'process.exit(4)'],
        cwd: os.tmpdir(),
        signal: controller.signal,
      });
      expect(result.ok).toBe(run % 2 === 0);
    }
    const timedOut = await runProcess({
      command: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 10_000)'],
      cwd: os.tmpdir(),
      timeoutMs: 50,
      signal: controller.signal,
    });
    expect(timedOut.ok).toBe(false);
    const overflow = await runProcess({
      command: process.execPath,
      args: ['-e', "process.stdout.write('x'.repeat(4096))"],
      cwd: os.tmpdir(),
      maxOutputBytes: 16,
      signal: controller.signal,
    });
    expect(overflow.ok).toBe(false);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  }, 30_000);

  it('does not start the executable when the signal is already aborted', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'ambrosio-abort-'));
    const marker = path.join(dir, 'started');
    const controller = new AbortController();
    controller.abort();
    const result = await runProcess({
      command: process.execPath,
      args: ['-e', 'require("node:fs").writeFileSync(process.argv[1], "1")', marker],
      cwd: dir,
      signal: controller.signal,
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('cancelled');
    await new Promise((settle) => setTimeout(settle, 200));
    expect(existsSync(marker)).toBe(false);
  });

  it('rejects non-positive or out-of-range timeout and output limits before spawn', async () => {
    for (const limits of [
      { timeoutMs: 0 },
      { timeoutMs: -1 },
      { timeoutMs: Number.NaN },
      { timeoutMs: 2 ** 31 },
      { maxOutputBytes: 0 },
      { maxOutputBytes: Number.POSITIVE_INFINITY },
    ]) {
      const result = await runProcess({
        command: process.execPath,
        args: ['-e', 'process.exit(0)'],
        cwd: os.tmpdir(),
        ...limits,
      });
      expect(result.ok).toBe(false);
      if (result.ok) {
        return;
      }
      expect(result.error.code).toBe('validation_failed');
    }
  });

  it('keeps multi-byte characters intact when they straddle output chunks', async () => {
    const script =
      "const b = Buffer.from('é'); process.stdout.write(b.subarray(0, 1)); setTimeout(() => process.stdout.write(b.subarray(1)), 50);";
    const result = await runProcess({
      command: process.execPath,
      args: ['-e', script],
      cwd: os.tmpdir(),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.stdout).toBe('é');
  }, 30_000);

  it('reports the terminating signal when a child is killed externally', async () => {
    const result = await runProcess({
      command: process.execPath,
      args: ['-e', "process.kill(process.pid, 'SIGKILL')"],
      cwd: os.tmpdir(),
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('external_failed');
    expect(result.error.details).toMatchObject({ exitCode: null, signal: 'SIGKILL' });
  }, 30_000);
});
