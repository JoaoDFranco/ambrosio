// SPDX-License-Identifier: Apache-2.0
// Read-only pull request access through gh: list, view, diff, head SHA, files and check runs.

import { Type, type Static } from '@sinclair/typebox';

import { appError, err, ok, type Result } from '@ambrosio/kernel';

import {
  GH_REPO_PATTERN,
  parseJsonWith,
  requirePositiveInteger,
  splitRepo,
  type GhCli,
} from './gh.js';

export const PR_LIST_FIELDS =
  'number,title,state,isDraft,headRefName,baseRefName,headRefOid,updatedAt,url' as const;
export const PR_VIEW_FIELDS =
  'number,title,body,state,isDraft,headRefName,baseRefName,headRefOid,baseRefOid,mergedAt,closedAt,url' as const;

/** Default chosen: one mebibyte of diff text reaches callers; the rest is flagged as truncated. */
export const PR_DIFF_CAP_BYTES = 1_048_576;

export const PrListEntrySchema = Type.Object({
  number: Type.Integer({ minimum: 1 }),
  title: Type.String(),
  state: Type.String(),
  isDraft: Type.Boolean(),
  headRefName: Type.String(),
  baseRefName: Type.String(),
  headRefOid: Type.String(),
  updatedAt: Type.String(),
  url: Type.String(),
});
export type PrListEntry = Static<typeof PrListEntrySchema>;

export const PrViewSchema = Type.Object({
  number: Type.Integer({ minimum: 1 }),
  title: Type.String(),
  body: Type.String(),
  state: Type.String(),
  isDraft: Type.Boolean(),
  headRefName: Type.String(),
  baseRefName: Type.String(),
  headRefOid: Type.String(),
  baseRefOid: Type.Optional(Type.String()),
  mergedAt: Type.Union([Type.String(), Type.Null()]),
  closedAt: Type.Union([Type.String(), Type.Null()]),
  url: Type.String(),
});
export type PrView = Static<typeof PrViewSchema>;

const HeadShaSchema = Type.Object({
  headRefOid: Type.String({ pattern: '^([0-9a-f]{40}|[0-9a-f]{64})$' }),
});

export const PrFileSchema = Type.Object({
  filename: Type.String(),
  status: Type.String(),
  additions: Type.Integer({ minimum: 0 }),
  deletions: Type.Integer({ minimum: 0 }),
  previous_filename: Type.Optional(Type.String()),
});
export type PrFile = Static<typeof PrFileSchema>;

export const CheckRunSchema = Type.Object({
  id: Type.Integer(),
  name: Type.String(),
  status: Type.String(),
  conclusion: Type.Union([Type.String(), Type.Null()]),
  html_url: Type.Union([Type.String(), Type.Null()]),
});
export type CheckRun = Static<typeof CheckRunSchema>;

const FilePagesSchema = Type.Array(Type.Array(PrFileSchema));
const CheckRunPagesSchema = Type.Array(Type.Object({ check_runs: Type.Array(CheckRunSchema) }));

export type PrListFilter = {
  readonly state?: 'open' | 'closed' | 'merged' | 'all';
  readonly limit?: number;
  readonly author?: string;
};

export type PrDiff = {
  readonly diff: string;
  readonly truncated: boolean;
};

const AUTHOR_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$|^@me$/;

export class GhPrReader {
  private readonly gh: GhCli;
  private readonly diffCapBytes: number;

  constructor(gh: GhCli, diffCapBytes: number = PR_DIFF_CAP_BYTES) {
    this.gh = gh;
    this.diffCapBytes = diffCapBytes;
  }

  async list(repo: string, filter: PrListFilter = {}): Promise<Result<readonly PrListEntry[]>> {
    const checked = splitRepo(repo);
    if (!checked.ok) {
      return checked;
    }
    const args = ['pr', 'list', '--repo', repo, '--json', PR_LIST_FIELDS];
    args.push('--state', filter.state ?? 'open');
    args.push('--limit', String(filter.limit ?? 200));
    if (filter.author !== undefined) {
      if (!AUTHOR_PATTERN.test(filter.author)) {
        return err(appError('validation_failed', 'Author is invalid'));
      }
      args.push('--author', filter.author);
    }
    const out = await this.gh.exec(args);
    if (!out.ok) {
      return out;
    }
    return parseJsonWith(Type.Array(PrListEntrySchema), out.value.stdout, 'gh pr list output');
  }

  async view(repo: string, number: number): Promise<Result<PrView>> {
    const args = this.prArgs('view', repo, number, ['--json', PR_VIEW_FIELDS]);
    if (!args.ok) {
      return args;
    }
    const out = await this.gh.exec(args.value);
    if (!out.ok) {
      return out;
    }
    return parseJsonWith(PrViewSchema, out.value.stdout, 'gh pr view output');
  }

  async diff(repo: string, number: number): Promise<Result<PrDiff>> {
    const args = this.prArgs('diff', repo, number, ['--patch']);
    if (!args.ok) {
      return args;
    }
    const out = await this.gh.exec(args.value);
    if (!out.ok) {
      return out;
    }
    const bytes = Buffer.from(out.value.stdout, 'utf8');
    if (bytes.byteLength <= this.diffCapBytes) {
      return ok({ diff: out.value.stdout, truncated: false });
    }
    return ok({
      diff: bytes.subarray(0, this.diffCapBytes).toString('utf8'),
      truncated: true,
    });
  }

  async headSha(repo: string, number: number): Promise<Result<string>> {
    const args = this.prArgs('view', repo, number, ['--json', 'headRefOid']);
    if (!args.ok) {
      return args;
    }
    const out = await this.gh.exec(args.value);
    if (!out.ok) {
      return out;
    }
    const parsed = parseJsonWith(HeadShaSchema, out.value.stdout, 'gh pr view output');
    return parsed.ok ? ok(parsed.value.headRefOid) : parsed;
  }

  async files(repo: string, number: number): Promise<Result<readonly PrFile[]>> {
    const endpoint = this.endpoint(repo, number, 'pulls', 'files');
    if (!endpoint.ok) {
      return endpoint;
    }
    const out = await this.gh.exec([
      'api',
      '--method',
      'GET',
      '--paginate',
      '--slurp',
      endpoint.value,
    ]);
    if (!out.ok) {
      return out;
    }
    const pages = parseJsonWith(FilePagesSchema, out.value.stdout, 'gh api files output');
    return pages.ok ? ok(pages.value.flat()) : pages;
  }

  async checkRuns(repo: string, sha: string): Promise<Result<readonly CheckRun[]>> {
    const checked = splitRepo(repo);
    if (!checked.ok) {
      return checked;
    }
    if (!/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) {
      return err(appError('validation_failed', 'Commit SHA is malformed'));
    }
    const out = await this.gh.exec([
      'api',
      '--method',
      'GET',
      '--paginate',
      '--slurp',
      `repos/${repo}/commits/${sha}/check-runs`,
    ]);
    if (!out.ok) {
      return out;
    }
    const pages = parseJsonWith(CheckRunPagesSchema, out.value.stdout, 'gh api check runs output');
    return pages.ok ? ok(pages.value.flatMap((page) => page.check_runs)) : pages;
  }

  private prArgs(
    subcommand: 'view' | 'diff',
    repo: string,
    number: number,
    rest: readonly string[],
  ): Result<readonly string[]> {
    if (!GH_REPO_PATTERN.test(repo)) {
      return err(appError('validation_failed', 'Repository must look like owner/name'));
    }
    const n = requirePositiveInteger(number, 'Pull request number');
    if (!n.ok) {
      return n;
    }
    return ok(['pr', subcommand, String(number), '--repo', repo, ...rest]);
  }

  private endpoint(
    repo: string,
    number: number,
    kind: 'pulls' | 'issues',
    tail: string,
  ): Result<string> {
    const checked = splitRepo(repo);
    if (!checked.ok) {
      return checked;
    }
    const n = requirePositiveInteger(number, 'Pull request number');
    if (!n.ok) {
      return n;
    }
    return ok(`repos/${repo}/${kind}/${number}/${tail}`);
  }
}
