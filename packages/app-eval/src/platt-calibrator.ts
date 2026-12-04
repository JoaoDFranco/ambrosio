// SPDX-License-Identifier: Apache-2.0
// Platt scaling of judge scores into probabilities, expected calibration error, and the
// calibration verdict that decides whether a profile may close claims or block a quality gate.

import type { GateQualityMode } from '@ambrosio/domain-knowledge';
import { appError, err, ok, type Result } from '@ambrosio/kernel';

/** Owner labels needed before a profile counts as calibrated. */
export const CALIBRATION_MIN_LABELS = 100;
/** Largest expected calibration error of a calibrated profile. */
export const CALIBRATION_MAX_ECE = 0.08;
/** Smallest closure precision of a calibrated profile. */
export const CALIBRATION_MIN_CLOSURE_PRECISION = 0.97;
/** Equal-width probability bins of the calibration error. */
export const ECE_BINS = 10;
/** The Newton fit never runs more steps than this. */
export const PLATT_MAX_ITERATIONS = 100;
/** Probability from which a calibrated score counts as a predicted positive. */
export const CLOSURE_DECISION_THRESHOLD = 0.5;

const GRADIENT_TOLERANCE = 1e-5;
const MIN_STEP = 1e-10;
const HESSIAN_RIDGE = 1e-12;
const ARMIJO = 1e-4;

/** One owner-labelled judge score: `label` is 1 when the owner agreed the claim holds. */
export type PlattSample = { score: number; label: 0 | 1 };

export type PlattFit = {
  /** Slope: `p = 1 / (1 + exp(a * score + b))`, so a useful score has a negative slope. */
  a: number;
  b: number;
  positives: number;
  negatives: number;
};

/** Calibrated probability of a positive label for a raw score. */
export function plattProbability(fit: { a: number; b: number }, score: number): number {
  const exponent = fit.a * score + fit.b;
  if (exponent >= 0) {
    const e = Math.exp(-exponent);
    return e / (1 + e);
  }
  return 1 / (1 + Math.exp(exponent));
}

function objective(
  samples: readonly PlattSample[],
  targets: readonly number[],
  a: number,
  b: number,
): number {
  let total = 0;
  samples.forEach((sample, index) => {
    const target = targets[index] ?? 0;
    const exponent = sample.score * a + b;
    total +=
      exponent >= 0
        ? target * exponent + Math.log(1 + Math.exp(-exponent))
        : (target - 1) * exponent + Math.log(1 + Math.exp(exponent));
  });
  return total;
}

/**
 * Fits the sigmoid by Newton's method with backtracking from `A = 0` and
 * `B = log((N- + 1) / (N+ + 1))`, using the smoothed targets `t+ = (N+ + 1) / (N+ + 2)` and
 * `t- = 1 / (N- + 2)`. The iteration count is bounded, so the fit is deterministic.
 */
export function fitPlatt(samples: readonly PlattSample[]): Result<PlattFit> {
  if (samples.some((sample) => !Number.isFinite(sample.score))) {
    return err(appError('validation_failed', 'every score must be a finite number'));
  }
  const positives = samples.filter((sample) => sample.label === 1).length;
  const negatives = samples.length - positives;
  if (positives === 0 || negatives === 0) {
    return err(
      appError('validation_failed', 'a fit needs at least one positive and one negative label', {
        positives,
        negatives,
      }),
    );
  }
  const high = (positives + 1) / (positives + 2);
  const low = 1 / (negatives + 2);
  const targets = samples.map((sample) => (sample.label === 1 ? high : low));
  let a = 0;
  let b = Math.log((negatives + 1) / (positives + 1));
  let value = objective(samples, targets, a, b);

  for (let iteration = 0; iteration < PLATT_MAX_ITERATIONS; iteration += 1) {
    let h11 = HESSIAN_RIDGE;
    let h22 = HESSIAN_RIDGE;
    let h21 = 0;
    let g1 = 0;
    let g2 = 0;
    samples.forEach((sample, index) => {
      const p = plattProbability({ a, b }, sample.score);
      const weight = p * (1 - p);
      h11 += sample.score * sample.score * weight;
      h22 += weight;
      h21 += sample.score * weight;
      const residual = (targets[index] ?? 0) - p;
      g1 += sample.score * residual;
      g2 += residual;
    });
    if (Math.abs(g1) < GRADIENT_TOLERANCE && Math.abs(g2) < GRADIENT_TOLERANCE) {
      break;
    }
    const determinant = h11 * h22 - h21 * h21;
    const stepA = -(h22 * g1 - h21 * g2) / determinant;
    const stepB = -(-h21 * g1 + h11 * g2) / determinant;
    const slope = g1 * stepA + g2 * stepB;
    let stepSize = 1;
    let moved = false;
    while (stepSize >= MIN_STEP) {
      const nextA = a + stepSize * stepA;
      const nextB = b + stepSize * stepB;
      const next = objective(samples, targets, nextA, nextB);
      if (next < value + ARMIJO * stepSize * slope) {
        a = nextA;
        b = nextB;
        value = next;
        moved = true;
        break;
      }
      stepSize /= 2;
    }
    if (!moved) {
      break;
    }
  }
  return ok({ a, b, positives, negatives });
}

/**
 * Expected calibration error over ten equal-width bins of the calibrated probability: the
 * sample-weighted gap between each bin's mean probability and its observed positive rate.
 */
export function expectedCalibrationError(
  samples: readonly PlattSample[],
  fit: { a: number; b: number },
): number {
  if (samples.length === 0) {
    return 0;
  }
  const sums = Array.from({ length: ECE_BINS }, () => ({ count: 0, probability: 0, positives: 0 }));
  for (const sample of samples) {
    const probability = plattProbability(fit, sample.score);
    const index = Math.min(ECE_BINS - 1, Math.floor(probability * ECE_BINS));
    const bin = sums[index];
    if (bin !== undefined) {
      bin.count += 1;
      bin.probability += probability;
      bin.positives += sample.label;
    }
  }
  let error = 0;
  for (const bin of sums) {
    if (bin.count > 0) {
      error +=
        (bin.count / samples.length) *
        Math.abs(bin.positives / bin.count - bin.probability / bin.count);
    }
  }
  return error;
}

/**
 * Precision of the claims the profile would close: of the samples whose calibrated probability
 * reaches 0.5, the share the owner confirmed. Zero when it would close none.
 */
export function closurePrecision(
  samples: readonly PlattSample[],
  fit: { a: number; b: number },
): number {
  const closed = samples.filter(
    (sample) => plattProbability(fit, sample.score) >= CLOSURE_DECISION_THRESHOLD,
  );
  if (closed.length === 0) {
    return 0;
  }
  return closed.filter((sample) => sample.label === 1).length / closed.length;
}

export type CalibrationAssessment = {
  fit: PlattFit;
  labels: number;
  ece: number;
  closurePrecision: number;
  calibrated: boolean;
};

/** A profile is calibrated with 100 labels or more, an ECE of at most 0.08 and a closure precision of 0.97 or more. */
export function isCalibrated(figures: {
  labels: number;
  ece: number;
  closurePrecision: number;
}): boolean {
  return (
    figures.labels >= CALIBRATION_MIN_LABELS &&
    figures.ece <= CALIBRATION_MAX_ECE &&
    figures.closurePrecision >= CALIBRATION_MIN_CLOSURE_PRECISION
  );
}

/** Fits the samples and states whether the profile is calibrated. */
export function assessCalibration(samples: readonly PlattSample[]): Result<CalibrationAssessment> {
  const fit = fitPlatt(samples);
  if (!fit.ok) {
    return fit;
  }
  const ece = expectedCalibrationError(samples, fit.value);
  const precision = closurePrecision(samples, fit.value);
  return ok({
    fit: fit.value,
    labels: samples.length,
    ece,
    closurePrecision: precision,
    calibrated: isCalibrated({ labels: samples.length, ece, closurePrecision: precision }),
  });
}

/** An uncalibrated profile never blocks a quality gate: its mode stays `shadow`. */
export function effectiveQualityMode(
  requested: GateQualityMode,
  calibrated: boolean,
): GateQualityMode {
  return calibrated ? requested : 'shadow';
}
