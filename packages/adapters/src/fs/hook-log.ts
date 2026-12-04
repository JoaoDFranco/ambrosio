// SPDX-License-Identifier: Apache-2.0
// Reads the hook decision log of a run. The log is written by code the harness child can reach, so
// every entry is untrusted data: reading it never grants anything and never overrides the parent's
// own checks.

import { open } from 'node:fs/promises';

import type { HookLogEntry, HookLogReader } from '@ambrosio/app-work';
import { appError, err, ok, type Result } from '@ambrosio/kernel';

import { resolveInside } from './safe-path.js';

/** Hook log path relative to the run directory. */
export const HOOK_LOG_PATH = 'logs/hook-log.jsonl' as const;

/** One read returns at most this many bytes of the log. */
export const HOOK_LOG_MAX_READ_BYTES = 1_048_576 as const;

export type HookLogUnparsable = { readonly line: number; readonly reason: string };

export type HookLogRead = {
  readonly entries: readonly HookLogEntry[];
  readonly nextOffset: number;
  readonly unparsable: readonly HookLogUnparsable[];
};

export type HookLogSummary = {
  readonly perHook: Readonly<
    Record<string, { readonly allow: number; readonly deny: number; readonly violation: number }>
  >;
  readonly violationSubjects: readonly string[];
  /** True when any entry carries a policy hash other than the expected one. */
  readonly policyMismatch: boolean;
};

const DECISIONS: ReadonlySet<string> = new Set(['allow', 'deny', 'violation']);

/** The file-edit hook records `recorded` for an edit inside the write roots. */
const DECISION_ALIASES: Readonly<Record<string, HookLogEntry['decision']>> = {
  recorded: 'allow',
  unparsable_payload: 'violation',
};

const NEWLINE = 0x0a;

function parseEntry(line: string): { entry: HookLogEntry } | { reason: string } {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return { reason: 'invalid_json' };
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { reason: 'not_an_object' };
  }
  const record = value as Record<string, unknown>;
  const { at, hook, decision, reason, subject, policyHash } = record;
  if (typeof at !== 'string' || typeof hook !== 'string') {
    return { reason: 'invalid_field' };
  }
  if (typeof reason !== 'string' || typeof subject !== 'string') {
    return { reason: 'invalid_field' };
  }
  if (typeof decision !== 'string') {
    return { reason: 'invalid_decision' };
  }
  const normalised = DECISIONS.has(decision)
    ? (decision as HookLogEntry['decision'])
    : DECISION_ALIASES[decision];
  if (normalised === undefined) {
    return { reason: 'invalid_decision' };
  }
  if (policyHash !== null && typeof policyHash !== 'string') {
    return { reason: 'invalid_policy_hash' };
  }
  return {
    entry: { at, hook, decision: normalised, reason, subject, policyHash: policyHash ?? '' },
  };
}

async function countNewlinesBefore(
  handle: Awaited<ReturnType<typeof open>>,
  limit: number,
): Promise<number> {
  const chunk = Buffer.alloc(65_536);
  let position = 0;
  let count = 0;
  while (position < limit) {
    const length = Math.min(chunk.length, limit - position);
    const { bytesRead } = await handle.read(chunk, 0, length, position);
    if (bytesRead === 0) {
      break;
    }
    for (let index = 0; index < bytesRead; index += 1) {
      if (chunk[index] === NEWLINE) {
        count += 1;
      }
    }
    position += bytesRead;
  }
  return count;
}

/**
 * Reads complete log lines from `fromOffset` (a byte offset). A trailing partial line is left for
 * the next read, malformed lines are counted in `unparsable` with their 1-based line number in the
 * file, and a single read never returns more than {@link HOOK_LOG_MAX_READ_BYTES} bytes.
 */
export async function readHookLog(
  runDir: string,
  fromOffset: number,
): Promise<Result<HookLogRead>> {
  if (!Number.isSafeInteger(fromOffset) || fromOffset < 0) {
    return err(appError('validation_failed', 'The hook log offset must be a non-negative integer'));
  }
  const located = await resolveInside(runDir, HOOK_LOG_PATH);
  if (!located.ok) {
    return located;
  }
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(located.value, 'r');
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return ok({ entries: [], nextOffset: fromOffset, unparsable: [] });
    }
    return err(appError('unavailable', 'Could not open the hook log', undefined, cause));
  }
  try {
    const size = (await handle.stat()).size;
    if (fromOffset >= size) {
      return ok({ entries: [], nextOffset: Math.min(fromOffset, size), unparsable: [] });
    }
    const buffer = Buffer.alloc(Math.min(HOOK_LOG_MAX_READ_BYTES, size - fromOffset));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, fromOffset);
    const chunk = buffer.subarray(0, bytesRead);
    const consumed = chunk.lastIndexOf(NEWLINE) + 1;
    const unparsable: HookLogUnparsable[] = [];
    let line = (await countNewlinesBefore(handle, fromOffset)) + 1;
    if (consumed === 0 && chunk.length === HOOK_LOG_MAX_READ_BYTES) {
      unparsable.push({ line, reason: 'line_too_long' });
      return ok({ entries: [], nextOffset: fromOffset + chunk.length, unparsable });
    }
    if (consumed === 0) {
      return ok({ entries: [], nextOffset: fromOffset, unparsable: [] });
    }
    const entries: HookLogEntry[] = [];
    const text = chunk.subarray(0, consumed).toString('utf8');
    for (const raw of text.split('\n').slice(0, -1)) {
      if (raw.trim().length > 0) {
        const parsed = parseEntry(raw);
        if ('entry' in parsed) {
          entries.push(parsed.entry);
        } else {
          unparsable.push({ line, reason: parsed.reason });
        }
      }
      line += 1;
    }
    return ok({ entries, nextOffset: fromOffset + consumed, unparsable });
  } catch (cause) {
    return err(appError('unavailable', 'Could not read the hook log', undefined, cause));
  } finally {
    await handle.close();
  }
}

/**
 * Per-hook decision counts, the subjects of violation entries and whether any entry names a
 * policy other than `expectedPolicyHash`. Read-only: an entry never grants anything.
 */
export function summariseHookLog(
  entries: readonly HookLogEntry[],
  expectedPolicyHash: string,
): HookLogSummary {
  const perHook: Record<string, { allow: number; deny: number; violation: number }> = {};
  const violationSubjects: string[] = [];
  let policyMismatch = false;
  for (const entry of entries) {
    const counts = (perHook[entry.hook] ??= { allow: 0, deny: 0, violation: 0 });
    counts[entry.decision] += 1;
    if (entry.decision === 'violation') {
      violationSubjects.push(entry.subject);
    }
    if (entry.policyHash !== expectedPolicyHash) {
      policyMismatch = true;
    }
  }
  return { perHook, violationSubjects, policyMismatch };
}

/** Port adapter over {@link readHookLog}. */
export class FsHookLogReader implements HookLogReader {
  read(input: {
    readonly runDir: string;
    readonly fromOffset: number;
  }): Promise<Result<HookLogRead>> {
    return readHookLog(input.runDir, input.fromOffset);
  }
}
