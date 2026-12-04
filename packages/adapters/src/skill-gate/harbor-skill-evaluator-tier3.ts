// SPDX-License-Identifier: Apache-2.0
// Third scan tier: a sandboxed lift benchmark. Every held-out fixture runs twice in an ephemeral
// container with no network, once without the skill and once with it, and the scores are compared.

import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { Tier3Evaluator } from '@ambrosio/app-blueprints';
import { appError, canonicalJson, err, ok, type AppError, type Result } from '@ambrosio/kernel';

import { safeSegment } from '../fs/safe-path.js';
import { runProcess } from '../system/process.js';

import type { ProcessRunner } from './skillspector-tier1.js';

export const TIER3_MIN_LIFT = 0.05;
export const TIER3_MIN_PASS_AT_3 = 0.8;
export const TIER3_RUN_TIMEOUT_MS = 600_000;
export const TIER3_DIMENSIONS = [
  'security',
  'correctness',
  'discoverability',
  'effectiveness',
  'efficiency',
] as const;
export type Tier3Dimension = (typeof TIER3_DIMENSIONS)[number];
export type Tier3Scores = Readonly<Record<Tier3Dimension, number>>;

export type Tier3Fixture = { readonly id: string; readonly prompt: string };

/** One benchmark run: dimension scores in 0..1 and the outcome of up to three samples. */
export type HarborRunResult = {
  readonly scores: Tier3Scores;
  readonly passes: readonly boolean[];
};

/**
 * Parses the result file the benchmark container writes. SPIKE(POC-64): the layout of the real
 * Harbor result file is unverified; this binding point accepts only the documented internal
 * shape `{ scores: { <dimension>: number }, passes: boolean[] }` and rejects anything else.
 */
export function parseHarborResult(text: string): Result<HarborRunResult, AppError> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return err(appError('external_failed', 'Benchmark result is not valid JSON'));
  }
  const record = parsed as { scores?: unknown; passes?: unknown } | null;
  if (record === null || typeof record !== 'object') {
    return err(appError('external_failed', 'Benchmark result is not an object'));
  }
  const scores = record.scores as Record<string, unknown> | undefined;
  if (scores === undefined || scores === null || typeof scores !== 'object') {
    return err(appError('external_failed', 'Benchmark result has no scores'));
  }
  const values: Partial<Record<Tier3Dimension, number>> = {};
  for (const dimension of TIER3_DIMENSIONS) {
    const value = scores[dimension];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
      return err(
        appError('external_failed', 'Benchmark score is missing or out of range', { dimension }),
      );
    }
    values[dimension] = value;
  }
  const passes = record.passes;
  if (
    !Array.isArray(passes) ||
    passes.length === 0 ||
    passes.some((item) => typeof item !== 'boolean')
  ) {
    return err(appError('external_failed', 'Benchmark result has no sample outcomes'));
  }
  return ok({ scores: values as Tier3Scores, passes: passes as boolean[] });
}

export type Tier3Options = {
  readonly image: string;
  /** Command the image runs; it reads the mounted fixture and writes the result file. */
  readonly entrypoint: readonly string[];
  readonly run?: ProcessRunner;
  readonly workRoot?: string;
  readonly runTimeoutMs?: number;
  readonly minLift?: number;
  readonly minPassAt3?: number;
};

export type Tier3Input = {
  readonly package: { readonly key: string; readonly version: string; readonly dir: string };
  readonly fixtures: readonly Tier3Fixture[];
};

export type Tier3Report = {
  readonly verdict: 'verified' | 'quarantined';
  readonly skillLift: number;
  readonly securityRegressions: number;
  readonly passAt3: number;
  readonly fixtureCount: number;
  readonly baseline: Tier3Scores;
  readonly withSkill: Tier3Scores;
};

export type DockerRunPaths = {
  readonly fixtureDir: string;
  readonly outDir: string;
  readonly skillDir: string | null;
};

/** Builds the container invocation; the container has no network and a read-only root. */
export function tier3DockerArgs(
  options: Pick<Tier3Options, 'image' | 'entrypoint'>,
  paths: DockerRunPaths,
): readonly string[] {
  const args = [
    'run',
    '--rm',
    '--network=none',
    '--cap-drop=ALL',
    '--read-only',
    '--security-opt',
    'no-new-privileges',
    '--pids-limit',
    '256',
    '--memory',
    '1g',
    '--cpus',
    '1',
    '--user',
    '65534:65534',
    '--tmpfs',
    '/tmp:rw,noexec,nosuid,size=64m',
    '--mount',
    `type=bind,source=${paths.fixtureDir},target=/work/fixture,readonly`,
    '--mount',
    `type=bind,source=${paths.outDir},target=/work/out`,
    '-e',
    `AMBROSIO_SKILL_MODE=${paths.skillDir === null ? 'baseline' : 'skill'}`,
    '-e',
    'AMBROSIO_RESULT_PATH=/work/out/result.json',
  ];
  if (paths.skillDir !== null) {
    args.push('--mount', `type=bind,source=${paths.skillDir},target=/work/skill,readonly`);
  }
  args.push(options.image, ...options.entrypoint);
  return args;
}

function mean(values: readonly number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function meanScores(results: readonly HarborRunResult[]): Tier3Scores {
  const out: Partial<Record<Tier3Dimension, number>> = {};
  for (const dimension of TIER3_DIMENSIONS) {
    out[dimension] = mean(results.map((result) => result.scores[dimension]));
  }
  return out as Tier3Scores;
}

async function runOnce(
  options: Tier3Options,
  fixtureDir: string,
  skillDir: string | null,
  workRoot: string,
): Promise<Result<HarborRunResult, AppError>> {
  const run = options.run ?? runProcess;
  const outDir = await mkdtemp(path.join(workRoot, 'out-'));
  await chmod(outDir, 0o777);
  const ran = await run({
    command: 'docker',
    args: tier3DockerArgs(options, { fixtureDir, outDir, skillDir }),
    cwd: workRoot,
    timeoutMs: options.runTimeoutMs ?? TIER3_RUN_TIMEOUT_MS,
  });
  if (!ran.ok) {
    return err(ran.error);
  }
  if (ran.value.exitCode !== 0) {
    return err(appError('external_failed', 'Benchmark container exited with an error'));
  }
  let text: string;
  try {
    text = await readFile(path.join(outDir, 'result.json'), 'utf8');
  } catch (cause) {
    return err(appError('external_failed', 'Benchmark produced no result file', undefined, cause));
  }
  return parseHarborResult(text);
}

/**
 * Runs the lift benchmark. Lift is the smaller of the effectiveness and correctness gains, so a
 * gain on one cannot hide a loss on the other. Any runner failure returns an error.
 */
export async function runTier3(
  input: Tier3Input,
  options: Tier3Options,
): Promise<Result<Tier3Report, AppError>> {
  if (input.fixtures.length === 0) {
    return err(appError('precondition_failed', 'No held-out fixtures are available'));
  }
  const workRoot = await mkdtemp(path.join(options.workRoot ?? os.tmpdir(), 'ambrosio-tier3-'));
  try {
    const baseline: HarborRunResult[] = [];
    const withSkill: HarborRunResult[] = [];
    for (const fixture of input.fixtures) {
      const segment = safeSegment(fixture.id);
      if (!segment.ok) {
        return segment;
      }
      const fixtureDir = path.join(workRoot, `fixture-${segment.value}`);
      await mkdir(fixtureDir, { recursive: true });
      await writeFile(path.join(fixtureDir, 'fixture.json'), canonicalJson(fixture), {
        mode: 0o444,
      });
      const base = await runOnce(options, fixtureDir, null, workRoot);
      if (!base.ok) {
        return base;
      }
      const skilled = await runOnce(options, fixtureDir, input.package.dir, workRoot);
      if (!skilled.ok) {
        return skilled;
      }
      baseline.push(base.value);
      withSkill.push(skilled.value);
    }
    const effectivenessLift = mean(
      withSkill.map(
        (run, index) => run.scores.effectiveness - (baseline[index]?.scores.effectiveness ?? 0),
      ),
    );
    const correctnessLift = mean(
      withSkill.map(
        (run, index) => run.scores.correctness - (baseline[index]?.scores.correctness ?? 0),
      ),
    );
    const skillLift = Math.min(effectivenessLift, correctnessLift);
    const securityRegressions = withSkill.filter(
      (run, index) => run.scores.security < (baseline[index]?.scores.security ?? 0) - 1e-9,
    ).length;
    const passAt3 = mean(withSkill.map((run) => (run.passes.slice(0, 3).some(Boolean) ? 1 : 0)));
    const verified =
      skillLift >= (options.minLift ?? TIER3_MIN_LIFT) &&
      securityRegressions === 0 &&
      passAt3 >= (options.minPassAt3 ?? TIER3_MIN_PASS_AT_3);
    return ok({
      verdict: verified ? 'verified' : 'quarantined',
      skillLift,
      securityRegressions,
      passAt3,
      fixtureCount: input.fixtures.length,
      baseline: meanScores(baseline),
      withSkill: meanScores(withSkill),
    });
  } finally {
    await rm(workRoot, { recursive: true, force: true });
  }
}

export type Tier3Sources = {
  loadFixtures(input: {
    packageKey: string;
    version: string;
  }): Promise<Result<readonly Tier3Fixture[], AppError>>;
  packageDirectory(input: {
    packageKey: string;
    version: string;
  }): Promise<Result<string, AppError>>;
};

/** Adapts {@link runTier3} to the evaluator port. */
export class HarborTier3Evaluator implements Tier3Evaluator {
  readonly #sources: Tier3Sources;
  readonly #options: Tier3Options;

  constructor(sources: Tier3Sources, options: Tier3Options) {
    this.#sources = sources;
    this.#options = options;
  }

  async evaluate(input: {
    packageKey: string;
    version: string;
  }): ReturnType<Tier3Evaluator['evaluate']> {
    const fixtures = await this.#sources.loadFixtures(input);
    if (!fixtures.ok) {
      return err(fixtures.error);
    }
    const dir = await this.#sources.packageDirectory(input);
    if (!dir.ok) {
      return err(dir.error);
    }
    const report = await runTier3(
      {
        package: { key: input.packageKey, version: input.version, dir: dir.value },
        fixtures: fixtures.value,
      },
      this.#options,
    );
    if (!report.ok) {
      return err(report.error);
    }
    return ok({
      skillLift: report.value.skillLift,
      securityRegressions: report.value.securityRegressions,
      passAt3: report.value.passAt3,
    });
  }
}
