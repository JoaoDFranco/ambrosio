// SPDX-License-Identifier: Apache-2.0
/** Parses `docker compose ps --format json` lines into structured service rows. */

export type ComposePsRow = {
  readonly service: string;
  readonly state: string;
  readonly exitCode?: number;
};

type ComposePsJson = {
  readonly Service?: string;
  readonly Name?: string;
  readonly State?: string;
  readonly ExitCode?: number;
};

function isComposePsJson(value: unknown): value is ComposePsJson {
  return typeof value === 'object' && value !== null;
}

function rowFromJson(parsed: ComposePsJson): ComposePsRow | undefined {
  const service =
    typeof parsed.Service === 'string'
      ? parsed.Service
      : typeof parsed.Name === 'string'
        ? parsed.Name
        : undefined;
  if (service === undefined) {
    return undefined;
  }
  const state = typeof parsed.State === 'string' ? parsed.State : 'unknown';
  const exitCode = typeof parsed.ExitCode === 'number' ? parsed.ExitCode : undefined;
  return { service, state, exitCode };
}

/**
 * Parses `docker compose ps --format json` output whether it is one JSON array or one object per line.
 */
export function parseComposePsStdout(stdout: string): readonly ComposePsRow[] {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    return [];
  }

  const objects: unknown[] = [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          objects.push(item);
        }
      } else if (parsed !== undefined) {
        objects.push(parsed);
      }
    } catch {
      return [];
    }
  } else {
    for (const line of trimmed.split('\n')) {
      const lineTrimmed = line.trim();
      if (lineTrimmed.length === 0) {
        continue;
      }
      try {
        objects.push(JSON.parse(lineTrimmed));
      } catch {
        // skip unparsable lines
      }
    }
  }

  const rows: ComposePsRow[] = [];
  for (const obj of objects) {
    if (!isComposePsJson(obj)) {
      continue;
    }
    const row = rowFromJson(obj);
    if (row !== undefined) {
      rows.push(row);
    }
  }
  return rows;
}
