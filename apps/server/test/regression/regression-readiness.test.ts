// SPDX-License-Identifier: Apache-2.0
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { APPROVAL_ACTIONS } from '@ambrosio/schemas';

import {
  SEED_SCENARIOS,
  defaultSweepDeps,
  loadScenarioPacks,
  mergeScenarios,
  runSweep,
  scenarioDirsFromEnv,
  type SweepReport,
} from './bug-bash-matrix';
import {
  COST_LEVERS,
  SAVINGS_THRESHOLD,
  computeSavings,
  runLeverChecks,
  type LeverResult,
} from './cost-levers';

let workDir = '';
let sweep: SweepReport;
let levers: readonly LeverResult[];

const FIXTURE_PACK = {
  name: 'fixture-pack',
  version: '1.0.0',
  scenarios: [
    {
      id: 'BB-070',
      subsystem: 'knowledge',
      title: 'Replacement for the ingest journey',
      rule: 'A pack scenario with a seed id replaces the seed scenario',
      check: { kind: 'probe', probe: 'usage-adds-no-evidence' },
    },
    {
      id: 'BB-901',
      subsystem: 'platform',
      title: 'An added health route scenario',
      rule: 'Health is reachable on loopback without a failure',
      check: { kind: 'http', method: 'GET', path: '/health', expectStatus: 200 },
    },
  ],
};

async function writePack(name: string, body: unknown): Promise<string> {
  const dir = path.join(workDir, name);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'pack.json'), JSON.stringify(body), 'utf8');
  return dir;
}

beforeAll(async () => {
  workDir = await mkdtemp(path.join(os.tmpdir(), 'ambrosio-readiness-'));
  const packs = loadScenarioPacks(scenarioDirsFromEnv());
  if (!packs.ok) {
    throw new Error(packs.error.message);
  }
  sweep = await runSweep(mergeScenarios(SEED_SCENARIOS, packs.value), defaultSweepDeps());
  levers = await runLeverChecks();
}, 600_000);

afterAll(async () => {
  await rm(workDir, { recursive: true, force: true });
});

describe('regression sweep', () => {
  it('holds seventy-five seed scenarios in rule order followed by the journeys', () => {
    expect(SEED_SCENARIOS).toHaveLength(75);
    expect(SEED_SCENARIOS.map((scenario) => scenario.id)).toEqual(
      Array.from({ length: 75 }, (_, index) => `BB-${String(index + 1).padStart(3, '0')}`),
    );
    expect(SEED_SCENARIOS.slice(0, 60).every((scenario) => scenario.check.kind === 'probe')).toBe(
      true,
    );
    expect(SEED_SCENARIOS.slice(60).every((scenario) => scenario.check.kind === 'journey')).toBe(
      true,
    );
  });

  it('passes every scenario', () => {
    const failing = sweep.results.filter((result) => result.outcome === 'fail');
    expect(failing.map((result) => `${result.id}: ${result.reason ?? ''}`)).toEqual([]);
    expect(sweep.failed).toBe(0);
    expect(sweep.passed).toBe(sweep.total);
    expect(sweep.total).toBeGreaterThanOrEqual(SEED_SCENARIOS.length);
  });

  it('gives every scenario a plain statement and a known subsystem', () => {
    for (const scenario of SEED_SCENARIOS) {
      expect(scenario.rule.length).toBeGreaterThan(10);
      expect(scenario.title.length).toBeGreaterThan(5);
      expect(scenario.source).toBe('seed');
    }
  });
});

describe('scenario packs', () => {
  it('fails closed on a pack that names an unknown probe', async () => {
    const dir = await writePack('invalid-probe', {
      ...FIXTURE_PACK,
      scenarios: [
        {
          id: 'BB-902',
          subsystem: 'platform',
          title: 'Unknown probe',
          rule: 'A pack with an unknown probe is refused',
          check: { kind: 'probe', probe: 'not-a-probe' },
        },
      ],
    });
    const loaded = loadScenarioPacks([dir]);
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) {
      expect(loaded.error.message).toContain('pack.json');
      expect(loaded.error.message).toContain('BB-902');
    }
  });

  it('fails closed on a pack with an unknown check kind', async () => {
    const dir = await writePack('invalid-kind', {
      ...FIXTURE_PACK,
      scenarios: [
        {
          id: 'BB-903',
          subsystem: 'platform',
          title: 'Unknown kind',
          rule: 'A pack with an unknown check kind is refused',
          check: { kind: 'teleport' },
        },
      ],
    });
    expect(loadScenarioPacks([dir]).ok).toBe(false);
  });

  it('fails closed on a pack that repeats an id and on two packs that claim one id', async () => {
    const entry = FIXTURE_PACK.scenarios[1];
    const repeated = await writePack('repeated', { ...FIXTURE_PACK, scenarios: [entry, entry] });
    expect(loadScenarioPacks([repeated]).ok).toBe(false);

    const first = await writePack('claim-first', { ...FIXTURE_PACK, scenarios: [entry] });
    const second = await writePack('claim-second', {
      ...FIXTURE_PACK,
      name: 'second-pack',
      scenarios: [entry],
    });
    expect(loadScenarioPacks([first, second]).ok).toBe(false);
  });

  it('fails closed on a file that is not valid JSON', async () => {
    const dir = path.join(workDir, 'broken');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'pack.json'), '{ not json', 'utf8');
    expect(loadScenarioPacks([dir]).ok).toBe(false);
  });

  it('treats a missing directory and an unset variable as seed only', () => {
    const missing = loadScenarioPacks([path.join(workDir, 'does-not-exist')]);
    expect(missing).toEqual({ ok: true, value: [] });
    expect(scenarioDirsFromEnv({})).toEqual([]);
    expect(mergeScenarios(SEED_SCENARIOS, [])).toEqual(SEED_SCENARIOS);
  });

  it('replaces a seed scenario by id, records the pack as source and appends a new id', async () => {
    const dir = await writePack('valid', FIXTURE_PACK);
    const loaded = loadScenarioPacks([dir]);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) {
      return;
    }
    const merged = mergeScenarios(SEED_SCENARIOS, loaded.value);
    expect(merged).toHaveLength(SEED_SCENARIOS.length + 1);
    const replaced = merged.find((scenario) => scenario.id === 'BB-070');
    expect(replaced?.source).toEqual({ pack: 'fixture-pack' });
    expect(replaced?.check).toEqual({ kind: 'probe', probe: 'usage-adds-no-evidence' });
    expect(merged.findIndex((scenario) => scenario.id === 'BB-070')).toBe(69);
    expect(merged.at(-1)?.id).toBe('BB-901');

    const report = await runSweep(
      merged.filter((scenario) => ['BB-070', 'BB-901'].includes(scenario.id)),
      defaultSweepDeps(),
    );
    expect(report.results.map((result) => [result.id, result.outcome])).toEqual([
      ['BB-070', 'pass'],
      ['BB-901', 'pass'],
    ]);
    expect(report.results[0]?.source).toEqual({ pack: 'fixture-pack' });
  });

  it('reports a failing check with its reason instead of throwing', async () => {
    const report = await runSweep(
      [
        {
          id: 'BB-904',
          subsystem: 'platform',
          title: 'A route that answers with another status',
          rule: 'A failing check is reported',
          check: { kind: 'http', method: 'GET', path: '/health', expectStatus: 404 },
          source: 'seed',
        },
      ],
      defaultSweepDeps(),
    );
    expect(report.failed).toBe(1);
    expect(report.results[0]?.reason).toContain('expected status 404');
  });
});

describe('cost levers', () => {
  it('defines twenty levers with stable ids', () => {
    expect(COST_LEVERS.map((lever) => lever.id)).toEqual(
      Array.from({ length: 20 }, (_, index) => `CO-${String(index + 1).padStart(2, '0')}`),
    );
  });

  it('passes every lever check against the real enforcing code', () => {
    expect(levers.filter((lever) => lever.outcome === 'fail')).toEqual([]);
  });

  it('models a saving at or above the readiness threshold', () => {
    const savings = computeSavings(COST_LEVERS);
    expect(savings.baseline).toBeGreaterThan(0);
    expect(savings.optimised).toBeLessThan(savings.baseline);
    expect(savings.saved).toBeGreaterThanOrEqual(SAVINGS_THRESHOLD);
  });

  it('computes savings as one minus optimised over baseline', () => {
    const savings = computeSavings([
      {
        id: 'CO-X1',
        name: 'a',
        check: () => undefined,
        workload: () => ({ baseline: 100, optimised: 40 }),
      },
      {
        id: 'CO-X2',
        name: 'b',
        check: () => undefined,
        workload: () => ({ baseline: 300, optimised: 60 }),
      },
    ]);
    expect(savings.saved).toBeCloseTo(0.75, 10);
  });
});

describe('restore approval', () => {
  it('has no approval action for restoring a backup', () => {
    expect(APPROVAL_ACTIONS.filter((action) => /restore/i.test(action))).toEqual([]);
  });
});

describe('readiness reports', () => {
  it('writes JSON and Markdown reports with the sweep and lever outcomes', async () => {
    const savings = computeSavings(COST_LEVERS);
    const json = {
      scenarios: sweep,
      levers,
      savings: {
        ...savings,
        threshold: SAVINGS_THRESHOLD,
        met: savings.saved >= SAVINGS_THRESHOLD,
      },
    };
    const jsonPath = path.join(workDir, 'readiness.json');
    const markdownPath = path.join(workDir, 'readiness.md');
    await writeFile(jsonPath, `${JSON.stringify(json, null, 2)}\n`, 'utf8');
    const lines = [
      '# Regression readiness',
      '',
      `Scenarios: ${String(sweep.passed)} of ${String(sweep.total)} pass.`,
      `Cost levers: ${String(levers.filter((lever) => lever.outcome === 'pass').length)} of ${String(levers.length)} pass.`,
      `Modelled token saving: ${savings.saved.toFixed(3)} (threshold ${String(SAVINGS_THRESHOLD)}).`,
      '',
      '| Id | Subsystem | Outcome |',
      '| --- | --- | --- |',
      ...sweep.results.map(
        (result) => `| ${result.id} | ${result.subsystem} | ${result.outcome} |`,
      ),
      '',
    ];
    await writeFile(markdownPath, lines.join('\n'), 'utf8');

    const parsed = JSON.parse(await readFile(jsonPath, 'utf8')) as typeof json;
    expect(parsed.scenarios.total).toBe(sweep.total);
    expect(parsed.scenarios.results.every((result) => typeof result.id === 'string')).toBe(true);
    expect(parsed.levers).toHaveLength(20);
    expect(parsed.savings.met).toBe(true);
    const markdown = await readFile(markdownPath, 'utf8');
    expect(markdown).toContain('# Regression readiness');
    expect(markdown.match(/^\| BB-/gm)).toHaveLength(sweep.total);
  });
});
