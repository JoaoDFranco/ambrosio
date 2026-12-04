// SPDX-License-Identifier: Apache-2.0
import { newRecordingLogger } from '@ambrosio/app-kit/testing';
import type { JevOption, JevQuestion } from '@ambrosio/app-eval';
import { appError, err, ok, type Clock, type Result } from '@ambrosio/kernel';
import { describe, expect, it, vi } from 'vitest';

import { OpenJevAdapter, type OnnxScorer, type OpenJevAdapterDeps } from './openjev-adapter.js';
import {
  createLocalRuntimeMonitor,
  createLoopbackGuard,
  type LoopbackEndpoint,
  type LoopbackRequest,
  type LoopbackResponse,
} from './loopback-and-runtime-monitor.js';

const clock: Clock = { now: () => new Date('2026-01-15T12:00:00.000Z') };

const QUESTION: JevQuestion = { id: 'q1', prompt: 'Is the sky blue?', weight: 1, kind: 'truth' };
const OPTIONS: readonly JevOption[] = [
  { label: 'A', isNone: false },
  { label: 'B', isNone: false },
  { label: 'None', isNone: true },
];

function build(
  overrides: Partial<OpenJevAdapterDeps>,
  reply: (req: LoopbackRequest) => Result<LoopbackResponse> = () =>
    ok({ status: 200, body: JSON.stringify({ pYes: 0.8 }), headers: {} }),
): { adapter: OpenJevAdapter; sent: { endpoint: LoopbackEndpoint; req: LoopbackRequest }[] } {
  const sent: { endpoint: LoopbackEndpoint; req: LoopbackRequest }[] = [];
  const adapter = new OpenJevAdapter({
    clock,
    guard: createLoopbackGuard({
      env: {},
      fsProbe: {
        lstat: () => Promise.resolve(err(appError('unavailable', 'none'))),
        currentUid: () => 1,
      },
    }),
    monitor: createLocalRuntimeMonitor({
      clock,
      probes: {
        probe: () =>
          Promise.resolve({
            totalMemoryBytes: 32e9,
            freeMemoryBytes: 24e9,
            gpuMemoryBytes: null,
            thermal: 'nominal',
            power: 'ac',
          }),
      },
      logger: newRecordingLogger(),
      minimumMemoryGbFor: () => 1,
    }),
    transport: (endpoint, req) => {
      sent.push({ endpoint, req });
      return Promise.resolve(reply(req));
    },
    hardwareTier: 'gb_16_32',
    mode: 'local_openjev',
    profileRuntime: 'onnx-jev',
    serverLocator: 'http://127.0.0.1:8099',
    ...overrides,
  });
  return { adapter, sent };
}

describe('OpenJevAdapter', () => {
  it('returns the raw yes probability from the loopback scoring server', async () => {
    const { adapter, sent } = build({});
    const result = await adapter.noul(QUESTION);
    expect(result).toEqual(ok({ pYes: 0.8 }));
    expect(sent[0]?.endpoint).toEqual({ kind: 'tcp', host: '127.0.0.1', port: 8099 });
    expect(JSON.parse(sent[0]?.req.body ?? '')).toEqual({ kind: 'noul', prompt: QUESTION.prompt });
  });

  it('returns score and choice distributions without calibration fields', async () => {
    const { adapter } = build({}, (req) =>
      ok({
        status: 200,
        body: JSON.stringify({
          probabilities:
            (JSON.parse(req.body ?? '{}') as { kind: string }).kind === 'score'
              ? [0.2, 0.8]
              : [0.5, 0.3, 0.2],
        }),
        headers: {},
      }),
    );
    const score = await adapter.score(QUESTION, ['low', 'high']);
    const choice = await adapter.choice(QUESTION, OPTIONS);
    expect(score).toEqual(ok({ probabilities: [0.2, 0.8] }));
    expect(choice).toEqual(ok({ probabilities: [0.5, 0.3, 0.2] }));
    for (const result of [score, choice]) {
      expect(result.ok && 'calibrated' in result.value).toBe(false);
    }
  });

  it('returns schema_mismatch for a distribution of the wrong length or range', async () => {
    const wrongLength = build({}, () =>
      ok({ status: 200, body: JSON.stringify({ probabilities: [1] }), headers: {} }),
    );
    const outOfRange = build({}, () =>
      ok({ status: 200, body: JSON.stringify({ probabilities: [2, -1] }), headers: {} }),
    );
    const a = await wrongLength.adapter.score(QUESTION, ['low', 'high']);
    const b = await outOfRange.adapter.score(QUESTION, ['low', 'high']);
    expect(!a.ok && a.error.code).toBe('schema_mismatch');
    expect(!b.ok && b.error.code).toBe('schema_mismatch');
  });

  it('refuses a profile whose runtime is not served and any non-local mode', async () => {
    const wrongRuntime = build({ profileRuntime: 'ollama' });
    const wrongMode = build({ mode: 'frontier' });
    const a = await wrongRuntime.adapter.noul(QUESTION);
    const b = await wrongMode.adapter.noul(QUESTION);
    expect(!a.ok && a.error.code).toBe('forbidden');
    expect(!b.ok && b.error.code).toBe('forbidden');
    expect(wrongRuntime.sent).toHaveLength(0);
    expect(wrongMode.sent).toHaveLength(0);
  });

  it('opens no socket in the in-process mode', async () => {
    const onnx: OnnxScorer = { run: vi.fn(() => Promise.resolve([0, Math.log(3)])) };
    const { adapter, sent } = build({ mode: 'system_one', onnx });
    const result = await adapter.noul(QUESTION);
    expect(result.ok && result.value.pYes).toBeCloseTo(0.75);
    expect(sent).toHaveLength(0);
  });

  it('normalises in-process scores into a distribution', async () => {
    const onnx: OnnxScorer = { run: () => Promise.resolve([0, 0, 0]) };
    const { adapter } = build({ mode: 'system_one', onnx });
    const result = await adapter.choice(QUESTION, OPTIONS);
    expect(result.ok && result.value.probabilities[0]).toBeCloseTo(1 / 3);
  });

  it('reports the in-process model as unavailable when it throws', async () => {
    const onnx: OnnxScorer = { run: () => Promise.reject(new Error('no runtime')) };
    const { adapter } = build({ mode: 'system_one', onnx });
    const result = await adapter.noul(QUESTION);
    expect(!result.ok && result.error.code).toBe('unavailable');
  });

  it('scores a batch sequentially and records the elapsed time against the budget', async () => {
    let ms = 0;
    const ticking: Clock = { now: () => new Date(ms) };
    const { adapter } = build({ clock: ticking }, () => {
      ms += 1_000;
      return ok({ status: 200, body: JSON.stringify({ pYes: 0.5 }), headers: {} });
    });
    const batch = await adapter.scoreBatch([
      { kind: 'noul', question: QUESTION },
      { kind: 'noul', question: QUESTION },
    ]);
    expect(batch.ok && batch.value.results).toHaveLength(2);
    expect(batch.ok && batch.value.elapsedMs).toBe(2_000);
    expect(batch.ok && batch.value.withinBudget).toBe(true);
  });

  it('refuses a scoring server that is not loopback', async () => {
    const { adapter, sent } = build({ serverLocator: 'http://localhost:8099' });
    const result = await adapter.noul(QUESTION);
    expect(!result.ok && result.error.code).toBe('forbidden');
    expect(sent).toHaveLength(0);
  });
});
