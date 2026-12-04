// SPDX-License-Identifier: Apache-2.0
// Signal consumers that read from the local machine: replay files under the workspace signals
// directory and git history plus CI check results of registered repositories. Both are read-only.

import { open, readdir, stat } from 'node:fs/promises';

import { appError, err, ok, type Result } from '@ambrosio/kernel';
import type { SignalLane } from '@ambrosio/schemas';

import { resolveInside } from '../fs/safe-path';
import type { Git } from '../git/git';
import type { GhPrReader } from '../github/pr-reads';

import {
  BufferedSignalConsumer,
  buildSignalEnvelope,
  type BufferedConsumerDeps,
  type FetchInput,
  type SourceRecord,
} from './slack-and-incident-consumers';

export const LOCAL_JSONL_READ_CHUNK_BYTES = 1_048_576;
export const LOCAL_JSONL_MAX_LINE_BYTES = 1_048_576;
export const GIT_CI_INITIAL_COMMITS = 10;
export const GIT_CI_WATCHED_COMMITS = 5;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function optionalText<K extends string>(
  key: K,
  value: string | undefined,
): { readonly [P in K]?: string } {
  return value === undefined ? {} : ({ [key]: value } as { readonly [P in K]?: string });
}

/* ------------------------------------------------------------------ local replay */

export type LocalJsonlConsumerDeps = BufferedConsumerDeps & {
  /** Absolute path of the workspace `signals/` directory; every file must resolve inside it. */
  readonly signalsDir: string;
  /** Relative file names to replay; omitted, every `*.jsonl` file in the directory is replayed. */
  readonly files?: readonly string[];
  readonly startedAt: Date;
};

/**
 * Replays JSON lines files. The partition is the file name and the offset is the byte position
 * after the line, so a restart resumes at the same offsets. A trailing line without a newline
 * waits until it is complete.
 */
export class LocalJsonlConsumer extends BufferedSignalConsumer {
  readonly kind = 'local-replay-jsonl' as const;
  private readonly deps: LocalJsonlConsumerDeps;
  private readonly positions = new Map<string, number>();

  constructor(deps: LocalJsonlConsumerDeps) {
    super(deps);
    this.deps = deps;
  }

  protected shutdown(): Promise<Result<void>> {
    return Promise.resolve(ok(undefined));
  }

  protected async fetchRecords(input: FetchInput): Promise<Result<readonly SourceRecord[]>> {
    const names = await this.listFiles();
    if (!names.ok) {
      return names;
    }
    const records: SourceRecord[] = [];
    for (const name of names.value) {
      if (records.length >= input.maxItems) {
        break;
      }
      const resolved = await resolveInside(this.deps.signalsDir, name);
      if (!resolved.ok) {
        return resolved;
      }
      const read = await this.readFile(name, resolved.value, input.maxItems - records.length);
      if (!read.ok) {
        return read;
      }
      records.push(...read.value);
    }
    return ok(records);
  }

  private async listFiles(): Promise<Result<readonly string[]>> {
    if (this.deps.files !== undefined) {
      return ok(this.deps.files);
    }
    try {
      const entries = await readdir(this.deps.signalsDir);
      return ok(entries.filter((entry) => entry.endsWith('.jsonl')).sort());
    } catch (cause) {
      return err(
        appError('unavailable', 'The signals directory could not be read', undefined, cause),
      );
    }
  }

  private async readFile(
    name: string,
    path: string,
    maxItems: number,
  ): Promise<Result<readonly SourceRecord[]>> {
    const start = this.positions.get(name) ?? 0;
    let chunk: Buffer;
    let lane: SignalLane;
    try {
      const info = await stat(path);
      if (!info.isFile()) {
        return err(appError('validation_failed', 'A replay entry is not a regular file'));
      }
      lane = info.mtime.getTime() < this.deps.startedAt.getTime() ? 'backfill' : 'live';
      if (info.size <= start) {
        return ok([]);
      }
      const handle = await open(path, 'r');
      try {
        const length = Math.min(LOCAL_JSONL_READ_CHUNK_BYTES, info.size - start);
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buffer, 0, length, start);
        chunk = buffer.subarray(0, bytesRead);
      } finally {
        await handle.close();
      }
    } catch (cause) {
      return err(appError('unavailable', 'A replay file could not be read', undefined, cause));
    }

    const records: SourceRecord[] = [];
    let consumed = 0;
    while (records.length < maxItems) {
      const newline = chunk.indexOf(0x0a, consumed);
      if (newline === -1) {
        if (chunk.length - consumed > LOCAL_JSONL_MAX_LINE_BYTES) {
          return err(appError('validation_failed', 'A replay line exceeds the size limit'));
        }
        break;
      }
      const line = chunk.subarray(consumed, newline).toString('utf8').replace(/\r$/, '');
      consumed = newline + 1;
      const offset = start + consumed;
      if (line.trim() !== '') {
        records.push(this.toRecord(name, offset, line, lane));
      }
      this.positions.set(name, offset);
    }
    return ok(records);
  }

  private toRecord(name: string, offset: number, line: string, lane: SignalLane): SourceRecord {
    const now = this.clock.now();
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = asRecord(JSON.parse(line));
    } catch {
      parsed = null;
    }
    const position = `${name}:${offset}`;
    if (parsed === null) {
      return {
        dedupKey: position,
        partition: name,
        offset: BigInt(offset),
        envelope: { malformedLine: line },
      };
    }
    const externalEventId = text(parsed['externalEventId']) ?? position;
    const occurredAt = text(parsed['occurredAt']);
    return {
      dedupKey: externalEventId,
      partition: name,
      offset: BigInt(offset),
      envelope: {
        ...buildSignalEnvelope({
          connectorId: this.connectorId,
          connectorKind: 'local-replay-jsonl',
          externalEventId,
          externalEntityId: text(parsed['externalEntityId']) ?? name,
          topicOrChannel: text(parsed['topicOrChannel']) ?? name,
          eventType: text(parsed['eventType']) ?? 'replay.event',
          ...optionalText('severity', text(parsed['severity'])),
          ...optionalText('serviceTag', text(parsed['serviceTag'])),
          ...optionalText('repoSlug', text(parsed['repoSlug'])),
          senderIsBot: parsed['senderIsBot'] === true,
          lane,
          occurredAt:
            occurredAt === undefined || Number.isNaN(Date.parse(occurredAt))
              ? now
              : new Date(occurredAt),
          receivedAt: now,
          payload: parsed['payload'] ?? null,
        }),
      },
    };
  }
}

/* ------------------------------------------------------------------ git and CI */

export type GitCiRepository = {
  /** `owner/name` slug used for CI lookups and as the partition. */
  readonly slug: string;
  /** Absolute path of the local checkout. */
  readonly path: string;
  readonly refs: readonly string[];
};

export type GitCiConsumerDeps = BufferedConsumerDeps & {
  readonly git: Pick<Git, 'exec' | 'validateRefName'>;
  readonly checks: Pick<GhPrReader, 'checkRuns'>;
  readonly repositories: readonly GitCiRepository[];
};

type CommitInfo = {
  readonly sha: string;
  readonly author: string;
  readonly authoredAt: string;
  readonly subject: string;
};

const FIELD_SEPARATOR = '\u001f';

function parseLog(stdout: string): CommitInfo[] {
  const commits: CommitInfo[] = [];
  for (const line of stdout.split('\n')) {
    const [sha, author, authoredAt, ...subject] = line.split(FIELD_SEPARATOR);
    if (sha !== undefined && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha)) {
      commits.push({
        sha,
        author: author ?? '',
        authoredAt: authoredAt ?? '',
        subject: subject.join(FIELD_SEPARATOR),
      });
    }
  }
  return commits;
}

/** Emits new commits on watched refs and finished CI checks of recent commits, each once. */
export class GitCiConsumer extends BufferedSignalConsumer {
  readonly kind = 'git-ci-events' as const;
  private readonly deps: GitCiConsumerDeps;
  private readonly lastSeen = new Map<string, string>();
  private readonly watched = new Map<string, string[]>();

  constructor(deps: GitCiConsumerDeps) {
    super(deps);
    this.deps = deps;
  }

  protected shutdown(): Promise<Result<void>> {
    return Promise.resolve(ok(undefined));
  }

  protected async fetchRecords(): Promise<Result<readonly SourceRecord[]>> {
    const records: SourceRecord[] = [];
    let firstFailure: Result<never> | null = null;
    for (const repository of this.deps.repositories) {
      for (const ref of repository.refs) {
        const commits = await this.newCommits(repository, ref);
        if (!commits.ok) {
          firstFailure ??= commits;
          continue;
        }
        for (const commit of commits.value) {
          records.push(this.commitRecord(repository, ref, commit));
          const watch = this.watched.get(repository.slug) ?? [];
          this.watched.set(
            repository.slug,
            [commit.sha, ...watch].slice(0, GIT_CI_WATCHED_COMMITS),
          );
        }
      }
      records.push(...(await this.checkRecords(repository)));
    }
    if (records.length === 0 && firstFailure !== null) {
      return firstFailure;
    }
    return ok(records);
  }

  private async newCommits(
    repository: GitCiRepository,
    ref: string,
  ): Promise<Result<readonly CommitInfo[]>> {
    const valid = await this.deps.git.validateRefName(repository.path, ref);
    if (!valid.ok) {
      return valid;
    }
    const key = `${repository.slug}:${ref}`;
    const format = `--format=%H${FIELD_SEPARATOR}%an${FIELD_SEPARATOR}%aI${FIELD_SEPARATOR}%s`;
    const previous = this.lastSeen.get(key);
    const attempts: (readonly string[])[] = [];
    if (previous !== undefined) {
      attempts.push(['log', format, '--reverse', `${previous}..${ref}`]);
    }
    attempts.push(['log', format, '--reverse', '-n', String(GIT_CI_INITIAL_COMMITS), ref]);
    let outcome: Result<readonly CommitInfo[]> | null = null;
    for (const args of attempts) {
      const run = await this.deps.git.exec(repository.path, args);
      if (run.ok) {
        outcome = ok(parseLog(run.value.stdout));
        break;
      }
      outcome = run;
    }
    if (outcome === null) {
      return err(appError('unavailable', 'git log was not attempted'));
    }
    if (outcome.ok) {
      const latest = outcome.value.at(-1);
      if (latest !== undefined) {
        this.lastSeen.set(key, latest.sha);
      } else if (previous === undefined) {
        this.lastSeen.set(key, ref);
      }
    }
    return outcome;
  }

  private commitRecord(repository: GitCiRepository, ref: string, commit: CommitInfo): SourceRecord {
    const now = this.clock.now();
    const externalEventId = `${repository.slug}:${commit.sha}`;
    return {
      dedupKey: externalEventId,
      partition: repository.slug,
      offset: this.nextOffset(repository.slug),
      envelope: buildSignalEnvelope({
        connectorId: this.connectorId,
        connectorKind: 'git-ci-events',
        externalEventId,
        externalEntityId: `${repository.slug}:${ref}`,
        topicOrChannel: ref,
        eventType: 'git.commit',
        repoSlug: repository.slug,
        occurredAt: Number.isNaN(Date.parse(commit.authoredAt)) ? now : new Date(commit.authoredAt),
        receivedAt: now,
        payload: { sha: commit.sha, author: commit.author, subject: commit.subject, ref },
      }),
    };
  }

  private async checkRecords(repository: GitCiRepository): Promise<SourceRecord[]> {
    const records: SourceRecord[] = [];
    const now = this.clock.now();
    for (const sha of this.watched.get(repository.slug) ?? []) {
      const runs = await this.deps.checks.checkRuns(repository.slug, sha);
      if (!runs.ok) {
        this.log('warn', 'ci status lookup failed', {
          repo: repository.slug,
          code: runs.error.code,
        });
        continue;
      }
      for (const run of runs.value) {
        if (run.status !== 'completed' || run.conclusion === null) {
          continue;
        }
        const externalEventId = `${repository.slug}:${sha}:${run.name}`;
        const failed = run.conclusion === 'failure' || run.conclusion === 'timed_out';
        records.push({
          dedupKey: externalEventId,
          partition: repository.slug,
          offset: this.nextOffset(repository.slug),
          envelope: buildSignalEnvelope({
            connectorId: this.connectorId,
            connectorKind: 'git-ci-events',
            externalEventId,
            externalEntityId: `${repository.slug}:${sha}`,
            topicOrChannel: run.name,
            eventType: `ci.check.${run.conclusion}`,
            ...(failed ? { severity: 'high' } : {}),
            repoSlug: repository.slug,
            occurredAt: now,
            receivedAt: now,
            payload: { sha, name: run.name, conclusion: run.conclusion, url: run.html_url },
          }),
        });
      }
    }
    return records;
  }
}
