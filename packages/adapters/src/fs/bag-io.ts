// SPDX-License-Identifier: Apache-2.0
// Deterministic JSONL knowledge-bag layers: strict reads, sorted canonical writes.

import { readFile } from 'node:fs/promises';

import { appError, canonicalJson, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import { KnowledgeReference, validate, type BagLayer } from '@ambrosio/schemas';

import { writeFileAtomic } from './atomic.js';

export type BagWriteTarget = 'install' | 'export';

/** Largest bag file the reader accepts; larger files are refused before parsing. */
export const BAG_MAX_FILE_BYTES = 8_388_608;

type LineIssue = { readonly line: number; readonly message: string };

/** Validates bag layer text in memory (same rules as {@link readBagLayer}). */
export function parseBagLayerText(
  fileLabel: string,
  layer: BagLayer,
  text: string,
  options?: { readonly target?: BagWriteTarget },
): Result<readonly KnowledgeReference[]> {
  const references: KnowledgeReference[] = [];
  const issues: LineIssue[] = [];
  const lines = text.split('\n');
  lines.forEach((raw, index) => {
    const lineNumber = index + 1;
    if (raw.trim().length === 0) {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      issues.push({ line: lineNumber, message: 'Line is not valid JSON' });
      return;
    }
    const checked = validate(KnowledgeReference, parsed);
    if (!checked.ok) {
      issues.push({ line: lineNumber, message: checked.error.message });
      return;
    }
    if (checked.value.layer !== layer) {
      issues.push({
        line: lineNumber,
        message: `Reference layer ${checked.value.layer} does not match file layer ${layer}`,
      });
      return;
    }
    if (options?.target === 'export' && layer === 'personal') {
      issues.push({ line: lineNumber, message: 'The personal bag layer is never exported' });
      return;
    }
    if (layer === 'public' && checked.value.source.kind === 'merged_code') {
      issues.push({ line: lineNumber, message: 'Merged-code references never enter public bags' });
      return;
    }
    references.push(checked.value);
  });
  if (issues.length > 0) {
    const merged = issues.some((issue) => issue.message.includes('Merged-code'));
    const personal = issues.some((issue) => issue.message.includes('personal bag'));
    return err(
      merged || personal
        ? appError('forbidden', 'Bag layer holds references that may not be written', {
            file: fileLabel,
            issues,
          })
        : validationFailure(fileLabel, issues),
    );
  }
  return ok(references);
}

function validationFailure(file: string, issues: readonly LineIssue[]): AppError {
  return appError('validation_failed', 'Bag layer file is invalid', {
    file,
    lines: issues.map((issue) => issue.line),
    issues,
  });
}

/**
 * Reads one bag layer. Every non-empty line must be a valid knowledge reference of the expected
 * layer; any bad line rejects the whole file and the error lists every offending line number.
 */
export async function readBagLayer(
  file: string,
  layer: BagLayer,
): Promise<Result<readonly KnowledgeReference[]>> {
  let text: string;
  try {
    const buffer = await readFile(file);
    if (buffer.length > BAG_MAX_FILE_BYTES) {
      return err(appError('validation_failed', 'Bag layer file is too large', { file }));
    }
    text = buffer.toString('utf8');
  } catch (cause) {
    const code = (cause as { code?: unknown }).code;
    if (code === 'ENOENT') {
      return err(appError('not_found', 'Bag layer file does not exist', { file }, cause));
    }
    return err(appError('unavailable', 'Could not read bag layer file', { file }, cause));
  }
  return parseBagLayerText(file, layer, text);
}

/**
 * Writes one bag layer sorted by key, one canonical JSON object per line with a trailing newline.
 * Export targets never carry the personal layer, and merged-code references never enter the
 * public layer.
 */
export async function writeBagLayer(
  file: string,
  layer: BagLayer,
  references: readonly KnowledgeReference[],
  options: { readonly target: BagWriteTarget },
): Promise<Result<void>> {
  if (layer === 'personal' && options.target === 'export') {
    return err(appError('forbidden', 'The personal bag layer is never exported'));
  }
  const issues: LineIssue[] = [];
  const seen = new Set<string>();
  references.forEach((reference, index) => {
    const lineNumber = index + 1;
    if (layer === 'public' && reference.source.kind === 'merged_code') {
      issues.push({ line: lineNumber, message: 'Merged-code references never enter public bags' });
      return;
    }
    const checked = validate(KnowledgeReference, reference);
    if (!checked.ok) {
      issues.push({ line: lineNumber, message: checked.error.message });
      return;
    }
    if (reference.layer !== layer) {
      issues.push({ line: lineNumber, message: 'Reference layer does not match file layer' });
      return;
    }
    if (seen.has(reference.key)) {
      issues.push({ line: lineNumber, message: 'Duplicate reference key' });
      return;
    }
    seen.add(reference.key);
  });
  if (issues.length > 0) {
    const merged = issues.some((issue) => issue.message.startsWith('Merged-code'));
    return err(
      merged
        ? appError('forbidden', 'Bag layer holds references that may not be written', {
            file,
            issues,
          })
        : validationFailure(file, issues),
    );
  }
  const sorted = [...references].sort((left, right) =>
    left.key < right.key ? -1 : left.key > right.key ? 1 : 0,
  );
  const body = sorted.map((reference) => `${canonicalJson(reference)}\n`).join('');
  return writeFileAtomic(file, body);
}
