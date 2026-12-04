// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  callJson,
  createCliHarness,
  jsonResponse,
  type CliHarness,
  type FetchCall,
} from '../testing/cli-harness.js';

import { evalCommand } from './eval.js';
import { renderReadoutMarkdown } from './readout-v2.js';

const ROUTE = 'POST /api/v2/ws/default/eval/readout-v2';
const ISO = '2026-03-01T09:00:00.000Z';

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

function report(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    mode: 'seed_demo',
    generatedAt: ISO,
    summary: { verdict: 'pass', pass: 1, fail: 0, insufficientData: 0 },
    hardware: { platform: 'linux', arch: 'x64', cpuModel: 'Test CPU', cpuCores: 4, memoryGb: 16 },
    hypotheses: [
      {
        id: 'H14',
        title: 'Retrieval answers more questions correctly than the control arm',
        unit: 'accuracy difference',
        numerator: 168,
        denominator: 200,
        estimate: 0.2,
        interval: { lower: 0.12, upper: 0.28, level: 0.95 },
        threshold: 0.1,
        comparison: 'at_least',
        verdict: 'pass',
        note: 'Treatment minus control.',
      },
    ],
    targets: [
      {
        id: 'retrieval-p95',
        title: 'Retrieval, 95th percentile',
        unit: 'milliseconds',
        target: 40,
        observed: 30,
        samples: 200,
        verdict: 'pass',
      },
    ],
    deferredTriggers: [
      {
        id: 'data-asset-count',
        title: 'Data assets tracked',
        unit: 'assets',
        threshold: 200,
        observed: null,
        state: 'unknown',
      },
    ],
    rolloutPhases: [
      {
        id: 'rollout-phase-0',
        title: 'Foundations: schema, settings and approvals',
        checked: false,
      },
    ],
    ...overrides,
  };
}

async function harnessFor(body: Record<string, unknown>): Promise<{
  harness: CliHarness;
  dir: string;
}> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'amb-readout-'));
  tempDirs.push(dir);
  const harness = await createCliHarness({
    home: dir,
    handler: (call: FetchCall) =>
      `${call.method} ${call.pathname}` === ROUTE ? jsonResponse(200, body) : undefined,
  });
  return { harness, dir };
}

describe('eval readout-v2', () => {
  it('asks for the seed demo and writes private Markdown and JSON reports', async () => {
    const { harness, dir } = await harnessFor(report());
    const out = path.join(dir, 'out', 'readout.md');
    const json = path.join(dir, 'out', 'readout.json');
    const code = await harness.run(
      ['eval', 'readout-v2', '--seed-demo', '--out', out, '--report-json', json],
      [evalCommand],
    );
    expect(code).toBe(0);
    expect(callJson(harness.calls[0] as FetchCall)).toEqual({ mode: 'seed_demo' });
    expect(await readFile(out, 'utf8')).toContain('| H14 |');
    expect(JSON.parse(await readFile(json, 'utf8'))).toMatchObject({ mode: 'seed_demo' });
    expect((await stat(out)).mode & 0o777).toBe(0o600);
  });

  it('asks for live data without the seed flag', async () => {
    const { harness } = await harnessFor(report({ mode: 'live' }));
    expect(await harness.run(['eval', 'readout-v2'], [evalCommand])).toBe(0);
    expect(callJson(harness.calls[0] as FetchCall)).toEqual({ mode: 'live' });
    expect(harness.stdout()).toContain('# Ambrosio v2.0 readout');
  });

  it('exits non-zero when a check fails', async () => {
    const { harness } = await harnessFor(
      report({ summary: { verdict: 'fail', pass: 0, fail: 1, insufficientData: 0 } }),
    );
    expect(await harness.run(['eval', 'readout-v2', '--seed-demo'], [evalCommand])).not.toBe(0);
  });

  it('exits zero when checks only lack data', async () => {
    const { harness } = await harnessFor(
      report({ summary: { verdict: 'insufficient_data', pass: 0, fail: 0, insufficientData: 1 } }),
    );
    expect(await harness.run(['eval', 'readout-v2'], [evalCommand])).toBe(0);
  });

  it('prints the report as JSON with the global option', async () => {
    const { harness } = await harnessFor(report());
    expect(await harness.run(['--json', 'eval', 'readout-v2', '--seed-demo'], [evalCommand])).toBe(
      0,
    );
    expect(JSON.parse(harness.stdout())).toMatchObject({ summary: { verdict: 'pass' } });
  });
});

describe('readout markdown', () => {
  it('lists the hypotheses, targets, triggers and rollout checklist', () => {
    const markdown = renderReadoutMarkdown(report() as never);
    expect(markdown).toContain('Verdict: **pass**');
    expect(markdown).toContain(
      '| Retrieval, 95th percentile | at most 40 milliseconds | 30 | 200 | pass |',
    );
    expect(markdown).toContain('| Data assets tracked | 200 assets | none | unknown |');
    expect(markdown).toContain(
      '- [ ] rollout-phase-0: Foundations: schema, settings and approvals',
    );
  });
});
