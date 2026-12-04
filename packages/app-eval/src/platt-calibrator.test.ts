// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';

import {
  assessCalibration,
  closurePrecision,
  effectiveQualityMode,
  expectedCalibrationError,
  fitPlatt,
  isCalibrated,
  plattProbability,
  type PlattSample,
} from './platt-calibrator';

function separable(positives: number, negatives: number): PlattSample[] {
  return [
    ...Array.from({ length: positives }, (_, index) => ({
      score: 0.75 + (index % 10) * 0.02,
      label: 1 as const,
    })),
    ...Array.from({ length: negatives }, (_, index) => ({
      score: 0.05 + (index % 10) * 0.02,
      label: 0 as const,
    })),
  ];
}

describe('Platt fit', () => {
  it('fits a separable set with a negative slope and a monotone calibrated probability', () => {
    const fit = fitPlatt(separable(60, 60));
    expect(fit.ok).toBe(true);
    if (!fit.ok) {
      return;
    }
    expect(fit.value.a).toBeLessThan(0);
    expect(fit.value.positives).toBe(60);
    expect(fit.value.negatives).toBe(60);
    expect(plattProbability(fit.value, 0.9)).toBeGreaterThan(0.95);
    expect(plattProbability(fit.value, 0.1)).toBeLessThan(0.05);
    expect(plattProbability(fit.value, 0.5)).toBeGreaterThan(plattProbability(fit.value, 0.4));
  });

  it('lands on a stationary point of the smoothed log loss', () => {
    const samples: PlattSample[] = [
      ...separable(30, 30),
      { score: 0.4, label: 1 },
      { score: 0.6, label: 0 },
      { score: 0.5, label: 1 },
      { score: 0.5, label: 0 },
    ];
    const fit = fitPlatt(samples);
    expect(fit.ok).toBe(true);
    if (!fit.ok) {
      return;
    }
    const high = (fit.value.positives + 1) / (fit.value.positives + 2);
    const low = 1 / (fit.value.negatives + 2);
    let g1 = 0;
    let g2 = 0;
    for (const sample of samples) {
      const residual =
        (sample.label === 1 ? high : low) - plattProbability(fit.value, sample.score);
      g1 += sample.score * residual;
      g2 += residual;
    }
    expect(Math.abs(g1)).toBeLessThan(1e-3);
    expect(Math.abs(g2)).toBeLessThan(1e-3);
  });

  it('returns the same fit for the same samples', () => {
    expect(fitPlatt(separable(40, 50))).toEqual(fitPlatt(separable(40, 50)));
  });

  it('refuses a set with one class and a score that is not finite', () => {
    expect(fitPlatt(separable(10, 0))).toMatchObject({
      ok: false,
      error: { code: 'validation_failed' },
    });
    expect(fitPlatt(separable(0, 10))).toMatchObject({
      ok: false,
      error: { code: 'validation_failed' },
    });
    expect(
      fitPlatt([
        { score: Number.NaN, label: 1 },
        { score: 0.1, label: 0 },
      ]),
    ).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
  });

  it('evaluates the sigmoid without overflow at extreme scores', () => {
    expect(plattProbability({ a: -1000, b: 0 }, 1)).toBe(1);
    expect(plattProbability({ a: -1000, b: 0 }, -1)).toBe(0);
    expect(plattProbability({ a: 0, b: 0 }, 0.3)).toBe(0.5);
  });
});

describe('expected calibration error', () => {
  it('is zero when the stated probability equals the observed rate in every bin', () => {
    const samples: PlattSample[] = [
      { score: 0, label: 1 },
      { score: 0, label: 0 },
    ];
    expect(expectedCalibrationError(samples, { a: 0, b: 0 })).toBe(0);
  });

  it('is the gap between the stated probability and the observed rate', () => {
    const samples: PlattSample[] = [
      { score: 0, label: 1 },
      { score: 0, label: 1 },
    ];
    expect(expectedCalibrationError(samples, { a: 0, b: 0 })).toBeCloseTo(0.5, 10);
  });

  it('is zero for no samples', () => {
    expect(expectedCalibrationError([], { a: 0, b: 0 })).toBe(0);
  });
});

describe('closure precision', () => {
  it('is the confirmed share of the claims whose probability reaches one half', () => {
    const samples: PlattSample[] = [
      { score: 1, label: 1 },
      { score: 1, label: 1 },
      { score: 1, label: 0 },
      { score: 0, label: 0 },
    ];
    expect(closurePrecision(samples, { a: -10, b: 5 })).toBeCloseTo(2 / 3, 10);
  });

  it('is zero when the profile would close nothing', () => {
    expect(closurePrecision([{ score: 0, label: 1 }], { a: -10, b: 5 })).toBe(0);
  });
});

describe('calibration verdict', () => {
  it('calls a separable set of 120 labels calibrated', () => {
    const assessment = assessCalibration(separable(60, 60));
    expect(assessment).toMatchObject({ ok: true, value: { labels: 120, calibrated: true } });
    if (assessment.ok) {
      expect(assessment.value.ece).toBeLessThanOrEqual(0.08);
      expect(assessment.value.closurePrecision).toBeGreaterThanOrEqual(0.97);
    }
  });

  it('calls the same set uncalibrated at 99 labels', () => {
    expect(assessCalibration(separable(50, 49))).toMatchObject({
      ok: true,
      value: { labels: 99, calibrated: false },
    });
  });

  it('calls a noisy set uncalibrated because too many closed claims were not confirmed', () => {
    const noisy: PlattSample[] = [
      ...Array.from({ length: 80 }, () => ({ score: 0.9, label: 1 as const })),
      ...Array.from({ length: 20 }, () => ({ score: 0.9, label: 0 as const })),
      ...Array.from({ length: 50 }, () => ({ score: 0.1, label: 0 as const })),
    ];
    const assessment = assessCalibration(noisy);
    expect(assessment).toMatchObject({ ok: true, value: { calibrated: false } });
    if (assessment.ok) {
      expect(assessment.value.closurePrecision).toBeLessThan(0.97);
    }
  });

  it('applies each of the three thresholds on its own', () => {
    expect(isCalibrated({ labels: 100, ece: 0.08, closurePrecision: 0.97 })).toBe(true);
    expect(isCalibrated({ labels: 99, ece: 0.01, closurePrecision: 1 })).toBe(false);
    expect(isCalibrated({ labels: 200, ece: 0.12, closurePrecision: 1 })).toBe(false);
    expect(isCalibrated({ labels: 200, ece: 0.01, closurePrecision: 0.96 })).toBe(false);
  });

  it('keeps an uncalibrated profile in shadow mode whatever was requested', () => {
    expect(effectiveQualityMode('enforce', false)).toBe('shadow');
    expect(effectiveQualityMode('enforce', true)).toBe('enforce');
    expect(effectiveQualityMode('shadow', true)).toBe('shadow');
  });
});
