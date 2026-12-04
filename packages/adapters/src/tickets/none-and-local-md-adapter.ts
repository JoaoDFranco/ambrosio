// SPDX-License-Identifier: Apache-2.0
// Ticket providers without a tracker: `none` answers every read empty and refuses writes, and
// `local_md` keeps Markdown tasks with YAML frontmatter inside the workspace home.

import {
  chmod,
  link,
  mkdir,
  readdir,
  readFile,
  realpath,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

import type {
  TicketCommentPage,
  TicketProviderPort,
  TicketSearchPage,
  TicketWriteContext,
} from '@ambrosio/app-tickets';
import {
  appError,
  err,
  hashPayload,
  isPayloadHash,
  ok,
  toIso,
  type AppError,
  type Clock,
  type IdGenerator,
  type Result,
} from '@ambrosio/kernel';
import {
  TicketIssueSchema,
  TicketStatusCategorySchema,
  type CanonicalTicketQuery,
  type TicketComment,
  type TicketDraft,
  type TicketIssue,
  type TicketPatch,
  type TicketTransition,
} from '@ambrosio/schemas';
import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

import { writeFileAtomic } from '../fs/atomic';
import { isInside, resolveInside, safeSegment } from '../fs/safe-path';

const NONE_PROVIDER = 'none';
const LOCAL_MD_PROVIDER = 'local_md';

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const IDEMPOTENCY_KEYS_KEPT = 50;
const IDEMPOTENCY_RESULTS_KEPT = 5;
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;
const MAX_NUMBER_ATTEMPTS = 50;
const KEY_PREFIX = 'LOCAL-';
const KEY_PATTERN = /^LOCAL-(\d+)$/;
const TASK_FILE_PATTERN = /^(LOCAL-\d+)\.md$/;
const COUNTER_FILE = '.counter.json';
const BASE_REV_FIELD = 'baseRev';

function noneEmptyPage(): TicketSearchPage {
  return { issues: [], nextCursor: null, truncated: false };
}

/** Provider for projects that work without a tracker. */
export class NoneTicketProvider implements TicketProviderPort {
  readonly provider = NONE_PROVIDER;

  getIssue(key: string): Promise<Result<TicketIssue | null>> {
    void key;
    return Promise.resolve(ok(null));
  }

  searchIssues(query: CanonicalTicketQuery): Promise<Result<TicketSearchPage>> {
    void query;
    return Promise.resolve(ok(noneEmptyPage()));
  }

  listChildren(parentKey: string, cursor: string | null): Promise<Result<TicketSearchPage>> {
    void parentKey;
    void cursor;
    return Promise.resolve(ok(noneEmptyPage()));
  }

  listComments(key: string, cursor: string | null): Promise<Result<TicketCommentPage>> {
    void key;
    void cursor;
    return Promise.resolve(ok({ comments: [], nextCursor: null }));
  }

  createIssue(draft: TicketDraft, write: TicketWriteContext): Promise<Result<TicketIssue>> {
    void draft;
    void write;
    return Promise.resolve(this.refuse('createIssue'));
  }

  updateIssue(
    key: string,
    patch: TicketPatch,
    write: TicketWriteContext,
  ): Promise<Result<TicketIssue>> {
    void key;
    void patch;
    void write;
    return Promise.resolve(this.refuse('updateIssue'));
  }

  transitionIssue(
    key: string,
    transition: TicketTransition,
    write: TicketWriteContext,
  ): Promise<Result<TicketIssue>> {
    void key;
    void transition;
    void write;
    return Promise.resolve(this.refuse('transitionIssue'));
  }

  postComment(
    key: string,
    bodyMd: string,
    write: TicketWriteContext,
  ): Promise<Result<TicketComment>> {
    void key;
    void bodyMd;
    void write;
    return Promise.resolve(this.refuse('postComment'));
  }

  private refuse(method: string): Result<never> {
    return err(
      appError('unsupported_in_none_mode', 'this project has no ticket tracker', {
        provider: NONE_PROVIDER,
        method,
      }),
    );
  }
}

const FrontmatterSchema = Type.Object(
  {
    key: Type.String({ pattern: '^LOCAL-\\d+$' }),
    kind: Type.String({ minLength: 1 }),
    status_category: TicketStatusCategorySchema,
    parent_key: Type.Union([Type.String({ pattern: '^LOCAL-\\d+$' }), Type.Null()]),
    labels: Type.Array(Type.String()),
    rev: Type.Integer({ minimum: 1 }),
    created_at: Type.String({ minLength: 1 }),
    updated_at: Type.String({ minLength: 1 }),
    idempotency_keys: Type.Array(
      Type.Object(
        {
          key: Type.String({ minLength: 1 }),
          target: Type.String({ minLength: 1 }),
          result: Type.Optional(Type.String()),
        },
        {
          additionalProperties: false,
        },
      ),
    ),
  },
  { additionalProperties: false },
);
type Frontmatter = Static<typeof FrontmatterSchema>;

const CounterSchema = Type.Object(
  { next: Type.Integer({ minimum: 1 }) },
  { additionalProperties: false },
);

type TaskFile = {
  readonly frontmatter: Frontmatter;
  readonly title: string;
  readonly body: string;
};

type CommentEntry = {
  readonly id: string;
  readonly createdAt: string;
  readonly idempotencyKey: string;
  readonly body: string;
};

export type LocalMdTicketProviderDeps = {
  /** Real path of the workspace root that holds `projects/<projectSlug>/tasks`. */
  readonly workspaceRoot: string;
  readonly projectSlug: string;
  /** Real paths of every registered repository working tree; tasks never live inside one. */
  readonly repoRoots: readonly string[];
  readonly clock: Clock;
  readonly ids: IdGenerator;
};

function errorCode(cause: unknown): string | undefined {
  if (typeof cause === 'object' && cause !== null && 'code' in cause) {
    const code = (cause as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function keyNumber(key: string): number {
  const match = KEY_PATTERN.exec(key);
  return match === null ? Number.NaN : Number(match[1]);
}

function escapeCommentBody(body: string): string {
  return body
    .split('\n')
    .map((line) => (/^\\*---\s*$/.test(line) ? `\\${line}` : line))
    .join('\n');
}

function unescapeCommentBody(body: string): string {
  return body
    .split('\n')
    .map((line) => (/^\\+---\s*$/.test(line) ? line.slice(1) : line))
    .join('\n');
}

function serialiseComments(entries: readonly CommentEntry[]): string {
  return entries
    .map(
      (entry) =>
        `---\nid: ${entry.id}\ncreated_at: ${entry.createdAt}\nidempotency_key: ${entry.idempotencyKey}\n\n${escapeCommentBody(entry.body)}\n`,
    )
    .join('');
}

function parseComments(text: string, file: string): Result<CommentEntry[]> {
  const entries: CommentEntry[] = [];
  const lines = (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n');
  let current: string[] | null = null;
  const chunks: string[][] = [];
  for (const line of lines) {
    if (line === '---') {
      current = [];
      chunks.push(current);
    } else if (current !== null) {
      current.push(line);
    }
  }
  for (const chunk of chunks) {
    const blank = chunk.indexOf('');
    const header = blank === -1 ? chunk : chunk.slice(0, blank);
    const bodyLines = blank === -1 ? [] : chunk.slice(blank + 1);
    const fields = new Map<string, string>();
    for (const line of header) {
      const split = line.indexOf(': ');
      if (split > 0) {
        fields.set(line.slice(0, split), line.slice(split + 2));
      }
    }
    const id = fields.get('id');
    const createdAt = fields.get('created_at');
    if (id === undefined || createdAt === undefined) {
      return err(
        appError('schema_mismatch', `comment entry in ${file} lacks an id or creation time`, {
          file,
        }),
      );
    }
    entries.push({
      id,
      createdAt,
      idempotencyKey: fields.get('idempotency_key') ?? '',
      body: unescapeCommentBody(bodyLines.join('\n')),
    });
  }
  return ok(entries);
}

/** Markdown task store under the workspace home, one file per task. */
export class LocalMdTicketProvider implements TicketProviderPort {
  readonly provider = LOCAL_MD_PROVIDER;
  private readonly root: string;
  private readonly clock: Clock;
  private readonly ids: IdGenerator;
  private queue: Promise<unknown> = Promise.resolve();

  private constructor(root: string, deps: LocalMdTicketProviderDeps) {
    this.root = root;
    this.clock = deps.clock;
    this.ids = deps.ids;
  }

  /**
   * Resolves and prepares `<workspaceRoot>/projects/<projectSlug>/tasks` with owner-only access.
   * A root that lies inside any registered repository working tree fails with
   * `precondition_failed`.
   */
  static async create(deps: LocalMdTicketProviderDeps): Promise<Result<LocalMdTicketProvider>> {
    const slug = safeSegment(deps.projectSlug);
    if (!slug.ok) {
      return slug;
    }
    const resolved = await resolveInside(
      deps.workspaceRoot,
      path.join('projects', slug.value, 'tasks'),
    );
    if (!resolved.ok) {
      return resolved;
    }
    for (const repo of deps.repoRoots) {
      if (isInside(repo, resolved.value)) {
        return err(
          appError('precondition_failed', 'the task directory must not live inside a repository', {
            repository: repo,
          }),
        );
      }
    }
    try {
      const projectsDir = path.join(deps.workspaceRoot, 'projects');
      const projectDir = path.join(projectsDir, slug.value);
      for (const dir of [projectsDir, projectDir, resolved.value]) {
        await mkdir(dir, { recursive: true, mode: DIR_MODE });
        await chmod(dir, DIR_MODE);
      }
      const real = await realpath(resolved.value);
      for (const repo of deps.repoRoots) {
        if (isInside(repo, real)) {
          return err(
            appError(
              'precondition_failed',
              'the task directory must not live inside a repository',
              { repository: repo },
            ),
          );
        }
      }
      return ok(new LocalMdTicketProvider(real, deps));
    } catch (cause) {
      return err(appError('unavailable', 'Could not prepare the task directory', undefined, cause));
    }
  }

  async getIssue(key: string): Promise<Result<TicketIssue | null>> {
    const valid = this.validKey(key);
    if (!valid.ok) {
      return valid;
    }
    const task = await this.readTask(key);
    if (!task.ok) {
      return task;
    }
    return ok(task.value === null ? null : this.toIssue(task.value));
  }

  async searchIssues(query: CanonicalTicketQuery): Promise<Result<TicketSearchPage>> {
    const all = await this.readAllTasks();
    if (!all.ok) {
      return all;
    }
    const text = query.text?.toLowerCase();
    const matches = all.value.filter((task) => {
      const fm = task.frontmatter;
      if (query.keys !== undefined && !query.keys.includes(fm.key)) {
        return false;
      }
      if (
        query.statusCategories !== undefined &&
        query.statusCategories.length > 0 &&
        !query.statusCategories.includes(fm.status_category)
      ) {
        return false;
      }
      if (query.labels !== undefined && !query.labels.every((label) => fm.labels.includes(label))) {
        return false;
      }
      if (query.parentKey !== undefined && fm.parent_key !== query.parentKey) {
        return false;
      }
      if (query.updatedSince !== undefined && fm.updated_at < query.updatedSince) {
        return false;
      }
      if (query.iterationId !== undefined) {
        return false;
      }
      if (text !== undefined && !`${task.title}\n${task.body}`.toLowerCase().includes(text)) {
        return false;
      }
      return true;
    });
    return this.page(matches, query.limit ?? DEFAULT_PAGE_SIZE, query.cursor ?? null);
  }

  async listChildren(parentKey: string, cursor: string | null): Promise<Result<TicketSearchPage>> {
    const valid = this.validKey(parentKey);
    if (!valid.ok) {
      return valid;
    }
    const all = await this.readAllTasks();
    if (!all.ok) {
      return all;
    }
    return this.page(
      all.value.filter((task) => task.frontmatter.parent_key === parentKey),
      DEFAULT_PAGE_SIZE,
      cursor,
    );
  }

  async listComments(key: string, cursor: string | null): Promise<Result<TicketCommentPage>> {
    void cursor;
    const valid = this.validKey(key);
    if (!valid.ok) {
      return valid;
    }
    const task = await this.readTask(key);
    if (!task.ok) {
      return task;
    }
    if (task.value === null) {
      return err(appError('not_found', 'ticket not found', { key }));
    }
    const entries = await this.readComments(key);
    if (!entries.ok) {
      return entries;
    }
    return ok({
      comments: entries.value.map((entry) => this.toComment(key, entry)),
      nextCursor: null,
    });
  }

  createIssue(draft: TicketDraft, write: TicketWriteContext): Promise<Result<TicketIssue>> {
    return this.serialise(async () => {
      const receipt = this.requireReceipt(write, hashPayload(draft));
      if (!receipt.ok) {
        return receipt;
      }
      const all = await this.readAllTasks();
      if (!all.ok) {
        return all;
      }
      const prior = all.value.find((task) =>
        task.frontmatter.idempotency_keys.some((entry) => entry.key === write.idempotencyKey),
      );
      if (prior !== undefined) {
        return ok(this.replayOf(prior, write.idempotencyKey));
      }
      if (draft.parentKey !== undefined) {
        const parent = this.validKey(draft.parentKey);
        if (!parent.ok) {
          return parent;
        }
        if (!all.value.some((task) => task.frontmatter.key === draft.parentKey)) {
          return err(appError('not_found', 'parent ticket not found', { key: draft.parentKey }));
        }
      }
      if (draft.iterationId !== undefined) {
        return err(appError('unsupported', 'local tasks have no iterations'));
      }
      const now = toIso(this.clock.now());
      for (let attempt = 0; attempt < MAX_NUMBER_ATTEMPTS; attempt += 1) {
        const number = await this.nextNumber();
        if (!number.ok) {
          return number;
        }
        const key = `${KEY_PREFIX}${number.value}`;
        const base: TaskFile = {
          frontmatter: {
            key,
            kind: draft.kind,
            status_category: 'todo',
            parent_key: draft.parentKey ?? null,
            labels: [...draft.labels],
            rev: 1,
            created_at: now,
            updated_at: now,
            idempotency_keys: [],
          },
          title: singleLine(draft.title),
          body: draft.bodyMd,
        };
        const task = this.withKey(base, write.idempotencyKey, key);
        const written = await this.createTaskFile(task);
        if (!written.ok) {
          return written;
        }
        if (written.value) {
          return ok(this.toIssue(task));
        }
      }
      return err(appError('conflict', 'could not reserve a free task key'));
    });
  }

  updateIssue(
    key: string,
    patch: TicketPatch,
    write: TicketWriteContext,
  ): Promise<Result<TicketIssue>> {
    return this.serialise(async () => {
      const { [BASE_REV_FIELD]: baseRev, ...planned } = patch.fields ?? {};
      const receipt = this.requireReceipt(write, updatePayloadHash(key, patch, planned));
      if (!receipt.ok) {
        return receipt;
      }
      const loaded = await this.requireTask(key);
      if (!loaded.ok) {
        return loaded;
      }
      const task = loaded.value;
      if (this.hasKey(task, write.idempotencyKey)) {
        return ok(this.replayOf(task, write.idempotencyKey));
      }
      if (revisionText(baseRev) === '') {
        return err(
          appError(
            'validation_failed',
            'an update needs the base revision it was planned against',
            {
              key,
            },
          ),
        );
      }
      if (patch.placement !== undefined) {
        return err(appError('unsupported', 'local tasks have no iterations'));
      }
      const extraFields = Object.keys(planned);
      if (extraFields.length > 0) {
        return err(
          appError('unsupported', 'local tasks have no custom fields', { fields: extraFields }),
        );
      }
      const moved = this.checkBaseRevision(key, baseRev, task);
      if (!moved.ok) {
        return moved;
      }
      const next = this.bump(task, write.idempotencyKey, key, {
        ...(patch.title === undefined ? {} : { title: singleLine(patch.title) }),
        ...(patch.bodyMd === undefined ? {} : { body: patch.bodyMd }),
        ...(patch.labels === undefined ? {} : { labels: [...patch.labels] }),
      });
      const written = await this.writeTask(next);
      return written.ok ? ok(this.toIssue(next)) : written;
    });
  }

  transitionIssue(
    key: string,
    transition: TicketTransition,
    write: TicketWriteContext,
  ): Promise<Result<TicketIssue>> {
    return this.serialise(async () => {
      const receipt = this.requireReceipt(
        write,
        hashPayload({
          kind: 'transition',
          provider: LOCAL_MD_PROVIDER,
          externalKey: key,
          toCategory: transition.toCategory,
          providerTransitionId: transition.providerTransitionId ?? null,
        }),
      );
      if (!receipt.ok) {
        return receipt;
      }
      const loaded = await this.requireTask(key);
      if (!loaded.ok) {
        return loaded;
      }
      const task = loaded.value;
      if (this.hasKey(task, write.idempotencyKey)) {
        return ok(this.replayOf(task, write.idempotencyKey));
      }
      if (revisionText(transition.baseRev) === '') {
        return err(
          appError(
            'validation_failed',
            'a transition needs the base revision it was planned against',
            { key },
          ),
        );
      }
      const moved = this.checkBaseRevision(key, transition.baseRev, task);
      if (!moved.ok) {
        return moved;
      }
      const next = this.bump(task, write.idempotencyKey, key, {
        statusCategory: transition.toCategory,
      });
      const written = await this.writeTask(next);
      return written.ok ? ok(this.toIssue(next)) : written;
    });
  }

  postComment(
    key: string,
    bodyMd: string,
    write: TicketWriteContext,
  ): Promise<Result<TicketComment>> {
    return this.serialise(async () => {
      const receipt = this.requireReceipt(
        write,
        hashPayload({ kind: 'comment', provider: LOCAL_MD_PROVIDER, externalKey: key, bodyMd }),
      );
      if (!receipt.ok) {
        return receipt;
      }
      const loaded = await this.requireTask(key);
      if (!loaded.ok) {
        return loaded;
      }
      const existing = await this.readComments(key);
      if (!existing.ok) {
        return existing;
      }
      const prior = existing.value.find((entry) => entry.idempotencyKey === write.idempotencyKey);
      if (prior !== undefined) {
        return ok(this.toComment(key, prior));
      }
      const entry: CommentEntry = {
        id: this.ids.next(),
        createdAt: toIso(this.clock.now()),
        idempotencyKey: write.idempotencyKey,
        body: bodyMd,
      };
      const written = await writeFileAtomic(
        this.commentsPath(key),
        serialiseComments([...existing.value, entry]),
        { mode: FILE_MODE },
      );
      if (!written.ok) {
        return written;
      }
      return ok(this.toComment(key, entry));
    });
  }

  private serialise<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private requireReceipt(write: TicketWriteContext, payloadHash: string): Result<void> {
    if (write.receipt.approvalId === '' || !isPayloadHash(write.receipt.payloadHash)) {
      return err(appError('approval_invalid', 'a consumed approval receipt is required'));
    }
    if (write.idempotencyKey === '') {
      return err(appError('validation_failed', 'a write needs an idempotency key'));
    }
    if (write.receipt.payloadHash !== payloadHash) {
      return err(
        appError('approval_invalid', 'the approval does not cover this payload', {
          expected: payloadHash,
        }),
      );
    }
    return ok(undefined);
  }

  private checkBaseRevision(key: string, baseRev: unknown, task: TaskFile): Result<void> {
    if (revisionText(baseRev) === String(task.frontmatter.rev)) {
      return ok(undefined);
    }
    return err(
      appError('conflict', 'the task changed since it was read', {
        reason: 'base_revision_changed',
        key,
        rev: task.frontmatter.rev,
      }),
    );
  }

  /** The answer recorded when the key was first used, or the current state for an old key. */
  private replayOf(task: TaskFile, idempotencyKey: string): TicketIssue {
    const entry = task.frontmatter.idempotency_keys.find(
      (candidate) => candidate.key === idempotencyKey,
    );
    if (entry?.result !== undefined) {
      try {
        const recorded: unknown = JSON.parse(entry.result);
        if (Value.Check(TicketIssueSchema, recorded)) {
          return recorded;
        }
      } catch {
        return this.toIssue(task);
      }
    }
    return this.toIssue(task);
  }

  private withKey(task: TaskFile, idempotencyKey: string, target: string): TaskFile {
    const result = JSON.stringify(this.toIssue(task));
    const keys = [...task.frontmatter.idempotency_keys, { key: idempotencyKey, target, result }]
      .slice(-IDEMPOTENCY_KEYS_KEPT)
      .map((entry, index, all) =>
        index < all.length - IDEMPOTENCY_RESULTS_KEPT
          ? { key: entry.key, target: entry.target }
          : entry,
      );
    return { ...task, frontmatter: { ...task.frontmatter, idempotency_keys: keys } };
  }

  private validKey(key: string): Result<string> {
    if (!KEY_PATTERN.test(key)) {
      return err(appError('validation_failed', 'not a local ticket key', { key }));
    }
    return ok(key);
  }

  private taskPath(key: string): string {
    return path.join(this.root, `${key}.md`);
  }

  private commentsPath(key: string): string {
    return path.join(this.root, `${key}.comments.md`);
  }

  private hasKey(task: TaskFile, idempotencyKey: string): boolean {
    return task.frontmatter.idempotency_keys.some((entry) => entry.key === idempotencyKey);
  }

  private bump(
    task: TaskFile,
    idempotencyKey: string,
    target: string,
    change: {
      readonly title?: string;
      readonly body?: string;
      readonly labels?: string[];
      readonly statusCategory?: Frontmatter['status_category'];
    },
  ): TaskFile {
    const fm = task.frontmatter;
    return this.withKey(
      {
        title: change.title ?? task.title,
        body: change.body ?? task.body,
        frontmatter: {
          ...fm,
          labels: change.labels ?? fm.labels,
          status_category: change.statusCategory ?? fm.status_category,
          rev: fm.rev + 1,
          updated_at: toIso(this.clock.now()),
        },
      },
      idempotencyKey,
      target,
    );
  }

  private async requireTask(key: string): Promise<Result<TaskFile>> {
    const valid = this.validKey(key);
    if (!valid.ok) {
      return valid;
    }
    const task = await this.readTask(key);
    if (!task.ok) {
      return task;
    }
    if (task.value === null) {
      return err(appError('not_found', 'ticket not found', { key }));
    }
    return ok(task.value);
  }

  private page(
    tasks: readonly TaskFile[],
    requestedLimit: number,
    cursor: string | null,
  ): Result<TicketSearchPage> {
    let after = 0;
    if (cursor !== null) {
      after = keyNumber(cursor);
      if (Number.isNaN(after)) {
        return err(appError('validation_failed', 'the cursor is not a local ticket key'));
      }
    }
    const limit = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.trunc(requestedLimit) || 1));
    const sorted = [...tasks].sort(
      (a, b) => keyNumber(a.frontmatter.key) - keyNumber(b.frontmatter.key),
    );
    const remaining = sorted.filter((task) => keyNumber(task.frontmatter.key) > after);
    const slice = remaining.slice(0, limit);
    const last = slice[slice.length - 1];
    const more = remaining.length > slice.length && last !== undefined;
    return ok({
      issues: slice.map((task) => this.toIssue(task)),
      nextCursor: more ? last.frontmatter.key : null,
      truncated: false,
    });
  }

  private toIssue(task: TaskFile): TicketIssue {
    const fm = task.frontmatter;
    return {
      provider: LOCAL_MD_PROVIDER,
      externalId: fm.key,
      externalKey: fm.key,
      url: null,
      kind: fm.kind,
      title: task.title,
      statusCategory: fm.status_category,
      providerStatus: fm.status_category,
      parentKey: fm.parent_key,
      labels: [...fm.labels],
      assignee: null,
      iteration: null,
      renderedBodyMd: task.body,
      updatedAt: fm.updated_at,
      providerMeta: { rev: fm.rev },
    };
  }

  private toComment(key: string, entry: CommentEntry): TicketComment {
    return {
      provider: LOCAL_MD_PROVIDER,
      externalId: entry.id,
      issueKey: key,
      author: null,
      createdAt: entry.createdAt,
      bodyMd: entry.body,
    };
  }

  private async nextNumber(): Promise<Result<number>> {
    const counterPath = path.join(this.root, COUNTER_FILE);
    let next = 1;
    try {
      const raw = await readFile(counterPath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (!Value.Check(CounterSchema, parsed)) {
        return err(
          appError('schema_mismatch', `${COUNTER_FILE} is malformed`, { file: COUNTER_FILE }),
        );
      }
      next = parsed.next;
    } catch (cause) {
      if (errorCode(cause) !== 'ENOENT') {
        if (cause instanceof SyntaxError) {
          return err(
            appError('schema_mismatch', `${COUNTER_FILE} is malformed`, { file: COUNTER_FILE }),
          );
        }
        return err(appError('unavailable', 'Could not read the task counter', undefined, cause));
      }
    }
    const written = await writeFileAtomic(counterPath, `${JSON.stringify({ next: next + 1 })}\n`, {
      mode: FILE_MODE,
    });
    if (!written.ok) {
      return written;
    }
    return ok(next);
  }

  private taskText(task: TaskFile): string {
    const frontmatter = stringifyYaml(task.frontmatter, { lineWidth: 0 });
    return `---\n${frontmatter}---\n# ${task.title}\n\n${task.body}\n`;
  }

  private async writeTask(task: TaskFile): Promise<Result<void>> {
    return writeFileAtomic(this.taskPath(task.frontmatter.key), this.taskText(task), {
      mode: FILE_MODE,
    });
  }

  /**
   * Publishes a new task file only when its key is free: the content is written to a private
   * temporary file and hard-linked into place, which fails when another provider instance took
   * the key first (`false`).
   */
  private async createTaskFile(task: TaskFile): Promise<Result<boolean>> {
    const temp = path.join(this.root, `.${task.frontmatter.key}.${randomUUID()}.tmp`);
    try {
      await writeFile(temp, this.taskText(task), { mode: FILE_MODE, flag: 'wx' });
      try {
        await link(temp, this.taskPath(task.frontmatter.key));
        return ok(true);
      } catch (cause) {
        if (errorCode(cause) === 'EEXIST') {
          return ok(false);
        }
        return err(appError('unavailable', 'Could not create the task file', undefined, cause));
      }
    } catch (cause) {
      return err(appError('unavailable', 'Could not create the task file', undefined, cause));
    } finally {
      await unlink(temp).catch(() => undefined);
    }
  }

  private async readTask(key: string): Promise<Result<TaskFile | null>> {
    const file = `${key}.md`;
    let text: string;
    try {
      text = await readFile(this.taskPath(key), 'utf8');
    } catch (cause) {
      if (errorCode(cause) === 'ENOENT') {
        return ok(null);
      }
      return err(appError('unavailable', 'Could not read the task file', { file }, cause));
    }
    return this.parseTask(text, file);
  }

  private parseTask(text: string, file: string): Result<TaskFile> {
    const malformed = (reason: string): AppError =>
      appError('schema_mismatch', `${file}: ${reason}`, { file });
    if (!text.startsWith('---\n')) {
      return err(malformed('frontmatter is missing'));
    }
    const end = text.indexOf('\n---\n', 3);
    if (end === -1) {
      return err(malformed('frontmatter is not closed'));
    }
    let raw: unknown;
    try {
      raw = parseYaml(text.slice(4, end + 1));
    } catch {
      return err(malformed('frontmatter is not valid YAML'));
    }
    if (!Value.Check(FrontmatterSchema, raw)) {
      const first = [...Value.Errors(FrontmatterSchema, raw)][0];
      return err(
        malformed(`frontmatter does not match the task shape (${first?.path ?? 'unknown field'})`),
      );
    }
    const rest = text.slice(end + 5);
    const newline = rest.indexOf('\n');
    const heading = newline === -1 ? rest : rest.slice(0, newline);
    if (!heading.startsWith('# ')) {
      return err(malformed('the title heading is missing'));
    }
    let body = newline === -1 ? '' : rest.slice(newline + 1);
    if (body.startsWith('\n')) {
      body = body.slice(1);
    }
    if (body.endsWith('\n')) {
      body = body.slice(0, -1);
    }
    return ok({ frontmatter: raw, title: heading.slice(2), body });
  }

  private async readAllTasks(): Promise<Result<TaskFile[]>> {
    let names: string[];
    try {
      names = await readdir(this.root);
    } catch (cause) {
      return err(appError('unavailable', 'Could not list the task directory', undefined, cause));
    }
    const tasks: TaskFile[] = [];
    for (const name of names.sort()) {
      const match = TASK_FILE_PATTERN.exec(name);
      if (match === null || match[1] === undefined) {
        continue;
      }
      const task = await this.readTask(match[1]);
      if (!task.ok) {
        return task;
      }
      if (task.value !== null) {
        tasks.push(task.value);
      }
    }
    return ok(tasks);
  }

  private async readComments(key: string): Promise<Result<CommentEntry[]>> {
    const file = `${key}.comments.md`;
    let text: string;
    try {
      text = await readFile(this.commentsPath(key), 'utf8');
    } catch (cause) {
      if (errorCode(cause) === 'ENOENT') {
        return ok([]);
      }
      return err(appError('unavailable', 'Could not read the comments file', { file }, cause));
    }
    return parseComments(text, file);
  }
}

function revisionText(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
}

function singleLine(text: string): string {
  return text.replace(/\s*\n\s*/g, ' ').trim();
}

function updatePayloadHash(
  key: string,
  patch: TicketPatch,
  planned: Readonly<Record<string, unknown>>,
): string {
  const bodyOnly =
    patch.bodyMd !== undefined &&
    patch.title === undefined &&
    patch.labels === undefined &&
    patch.placement === undefined &&
    Object.keys(planned).length === 0;
  return hashPayload(
    bodyOnly
      ? { kind: 'update', provider: LOCAL_MD_PROVIDER, externalKey: key, bodyMd: patch.bodyMd }
      : {
          kind: 'update',
          provider: LOCAL_MD_PROVIDER,
          externalKey: key,
          patch: {
            ...(patch.title === undefined ? {} : { title: patch.title }),
            ...(patch.bodyMd === undefined ? {} : { bodyMd: patch.bodyMd }),
            ...(patch.labels === undefined ? {} : { labels: patch.labels }),
            ...(Object.keys(planned).length === 0 ? {} : { fields: planned }),
            ...(patch.placement === undefined ? {} : { placement: patch.placement }),
          },
        },
  );
}
