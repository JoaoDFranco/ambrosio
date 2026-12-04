// SPDX-License-Identifier: Apache-2.0
// Retrieval-only qmd control arm. It runs inside one evaluation run's scratch directory and never
// writes proposals.

import { readFile } from 'node:fs/promises';
import path from 'node:path';

import type { ArmItem, QmdControlPort, QmdQueryScope, SandboxHandle } from '@ambrosio/app-eval';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

import { resolveInside } from '../fs/safe-path.js';
import { buildMinimalEnv } from '../system/env.js';
import { runProcess, type ProcessResult, type ProcessSpec } from '../system/process.js';

/** The number of passages one query returns. */
export const QMD_RESULT_LIMIT = 20;

/** Index and query calls stay well under this bound on a sandbox-sized corpus. */
export const QMD_TIMEOUT_MS = 120_000;

const RUN_HEX_PATTERN = /^[a-f0-9]{32}$/;

const QmdOutput = Type.Array(
  Type.Object({
    path: Type.String({ minLength: 1 }),
    snippet: Type.String(),
    score: Type.Number(),
  }),
);

const CorpusIndex = Type.Array(
  Type.Object({
    revisionId: Type.String({ minLength: 1 }),
    unitKey: Type.String(),
    visibleFrom: Type.String(),
    visibleUntil: Type.Union([Type.String(), Type.Null()]),
    workItemId: Type.Union([Type.String(), Type.Null()]),
  }),
);

type CorpusEntry = {
  readonly revisionId: string;
  readonly unitKey: string;
  readonly visibleFrom: string;
  readonly visibleUntil: string | null;
  readonly workItemId: string | null;
};

export type QmdControlDeps = {
  /** Directory that holds one `<runHex>` scratch directory per evaluation run. */
  readonly scratchRoot: string;
  readonly run?: (spec: ProcessSpec) => Promise<Result<ProcessResult>>;
  readonly readText?: (absolutePath: string) => Promise<Result<string>>;
};

async function readTextFile(absolutePath: string): Promise<Result<string>> {
  try {
    return ok(await readFile(absolutePath, 'utf8'));
  } catch {
    return err(appError('not_found', 'Corpus file was not found'));
  }
}

function outsideEval(): Result<never> {
  return err(
    appError('forbidden', 'qmd runs only inside an evaluation run', { reason: 'qmd_outside_eval' }),
  );
}

export class QmdControlAdapter implements QmdControlPort {
  private readonly deps: QmdControlDeps;

  constructor(deps: QmdControlDeps) {
    this.deps = deps;
  }

  async index(h: SandboxHandle): Promise<Result<{ documents: number }>> {
    const scratch = await this.checkHandle(h);
    if (!scratch.ok) {
      return scratch;
    }
    const corpus = path.join(scratch.value, 'corpus');
    const entries = await this.readIndex(corpus);
    if (!entries.ok) {
      return entries;
    }
    // SPIKE(POC-63): qmd CLI flags (collection add, query, search, --json, -c, -n) and the JSON item fields are unverified
    const added = await this.exec(scratch.value, [
      'collection',
      'add',
      corpus,
      '--name',
      `eval_${h.runHex}`,
    ]);
    if (!added.ok) {
      return added;
    }
    return ok({ documents: entries.value.length });
  }

  async query(
    mode: 'query' | 'search',
    q: string,
    h: SandboxHandle,
    scope: QmdQueryScope,
  ): Promise<Result<readonly ArmItem[]>> {
    const scratch = await this.checkHandle(h);
    if (!scratch.ok) {
      return scratch;
    }
    if (q.startsWith('-') || q.includes('\0')) {
      return err(appError('validation_failed', 'Query text must not look like a flag'));
    }
    const corpus = path.join(scratch.value, 'corpus');
    const entries = await this.readIndex(corpus);
    if (!entries.ok) {
      return entries;
    }
    const output = await this.exec(scratch.value, [
      mode,
      q,
      '-c',
      `eval_${h.runHex}`,
      '--json',
      '-n',
      String(QMD_RESULT_LIMIT),
    ]);
    if (!output.ok) {
      return output;
    }
    let json: unknown;
    try {
      json = JSON.parse(output.value);
    } catch {
      return err(appError('schema_mismatch', 'qmd output is not JSON'));
    }
    if (!Value.Check(QmdOutput, json)) {
      return err(appError('schema_mismatch', 'qmd output has an unexpected shape'));
    }
    const byRevision = new Map(entries.value.map((entry) => [entry.revisionId, entry]));
    const items: ArmItem[] = [];
    for (const hit of json as { path: string; snippet: string; score: number }[]) {
      const ref = this.relativeRef(hit.path, corpus, h.runHex);
      const revisionId = ref.endsWith('.md') ? ref.slice(0, -'.md'.length) : ref;
      const entry = byRevision.get(revisionId);
      if (entry === undefined || !this.visible(entry, scope)) {
        continue;
      }
      items.push({ ref, text: hit.snippet, unitKey: entry.unitKey, score: hit.score });
    }
    return ok(items);
  }

  private visible(entry: CorpusEntry, scope: QmdQueryScope): boolean {
    const asOf = Date.parse(scope.asOf);
    if (Date.parse(entry.visibleFrom) > asOf) {
      return false;
    }
    if (entry.visibleUntil !== null && Date.parse(entry.visibleUntil) <= asOf) {
      return false;
    }
    const hidden = scope.exclusion.workItemId;
    return hidden === null || entry.workItemId !== hidden;
  }

  private relativeRef(documentPath: string, corpus: string, runHex: string): string {
    const prefixes = [`${corpus}${path.sep}`, `qmd://eval_${runHex}/`];
    for (const prefix of prefixes) {
      if (documentPath.startsWith(prefix)) {
        return documentPath.slice(prefix.length);
      }
    }
    return documentPath;
  }

  private async checkHandle(h: SandboxHandle): Promise<Result<string>> {
    if (!RUN_HEX_PATTERN.test(h.runHex)) {
      return outsideEval();
    }
    const resolved = await resolveInside(this.deps.scratchRoot, h.runHex);
    if (!resolved.ok || path.resolve(h.scratchDir) !== resolved.value) {
      return outsideEval();
    }
    return ok(resolved.value);
  }

  private async readIndex(corpus: string): Promise<Result<readonly CorpusEntry[]>> {
    const text = await (this.deps.readText ?? readTextFile)(path.join(corpus, 'index.json'));
    if (!text.ok) {
      return text;
    }
    let json: unknown;
    try {
      json = JSON.parse(text.value);
    } catch {
      return err(appError('schema_mismatch', 'Corpus index is not JSON'));
    }
    if (!Value.Check(CorpusIndex, json)) {
      return err(appError('schema_mismatch', 'Corpus index has an unexpected shape'));
    }
    return ok(json as readonly CorpusEntry[]);
  }

  private async exec(scratchDir: string, args: readonly string[]): Promise<Result<string>> {
    const baseEnv = buildMinimalEnv();
    if (!baseEnv.ok) {
      return baseEnv;
    }
    const result = await (this.deps.run ?? runProcess)({
      command: 'qmd',
      args,
      cwd: scratchDir,
      timeoutMs: QMD_TIMEOUT_MS,
      env: {
        ...baseEnv.value,
        XDG_CACHE_HOME: path.join(scratchDir, 'qmd'),
      },
    });
    return result.ok ? ok(result.value.stdout) : result;
  }
}
