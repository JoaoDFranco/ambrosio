// SPDX-License-Identifier: Apache-2.0
// Read-only Jira access for import and intake: full issue snapshots with a stable payload hash,
// key searches over the cursor-paged search endpoint and gated attachment downloads.

import type { TicketKeyPage, TicketReader, TicketSourceSnapshot } from '@ambrosio/app-work';
import { appError, err, hashPayload, ok, type Clock, type Result } from '@ambrosio/kernel';
import type { CanonicalTicketQuery, ToggleKey } from '@ambrosio/schemas';
import { Type } from '@sinclair/typebox';

import { adfToMarkdown } from './adf/adf-to-markdown';
import type { JiraHttpClient } from './http';
import { compileJql, JIRA_ISSUE_KEY_PATTERN, type JiraStatusMap } from './jql-compiler';

export const JIRA_ATTACHMENT_MAX_BYTES = 10_485_760;
const ATTACHMENT_TOGGLE: ToggleKey = 'intake.attachments.content';
const DEFAULT_SEARCH_PAGE_SIZE = 50;
const ATTACHMENT_ID_PATTERN = /^\d{1,18}$/;

/** Fields that identify people or carry security levels; dropped when restricted data is not wanted. */
const RESTRICTED_FIELDS: readonly string[] = [
  'assignee',
  'reporter',
  'creator',
  'watches',
  'votes',
  'worklog',
  'security',
];
const PERSON_KEYS: ReadonlySet<string> = new Set([
  'emailAddress',
  'accountId',
  'displayName',
  'avatarUrls',
]);

const LooseObject = Type.Object({}, { additionalProperties: true });
const IssueSchema = Type.Object(
  {
    id: Type.String(),
    key: Type.String(),
    fields: LooseObject,
  },
  { additionalProperties: true },
);
const TitleIssueSchema = Type.Object(
  {
    key: Type.String(),
    fields: Type.Object({ summary: Type.String() }, { additionalProperties: true }),
  },
  { additionalProperties: true },
);
const SearchSchema = Type.Object(
  {
    issues: Type.Array(Type.Object({ key: Type.String() }, { additionalProperties: true })),
    nextPageToken: Type.Optional(Type.String()),
    isLast: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: true },
);
const AttachmentMetaSchema = Type.Object(
  {
    id: Type.String(),
    filename: Type.String(),
    mimeType: Type.Optional(Type.String()),
    size: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: true },
);
const RemoteLinkSchema = LooseObject;

export type TicketAttachmentContent = {
  readonly id: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly bytes: Uint8Array;
};

/** Attachment bytes for scanning; the bytes never become prompt text. */
export interface TicketAttachmentReader {
  attachmentContent(id: string): Promise<Result<TicketAttachmentContent>>;
}

export type JiraSnapshotReaderDeps = {
  readonly http: JiraHttpClient;
  readonly statusMap: JiraStatusMap;
  readonly clock: Clock;
  readonly toggles: { isOn(key: ToggleKey): boolean };
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stripPeople(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stripPeople);
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) {
      if (!PERSON_KEYS.has(key)) {
        out[key] = stripPeople(nested);
      }
    }
    return out;
  }
  return value;
}

function renderRich(value: unknown): unknown {
  return isRecord(value) && value['type'] === 'doc' ? adfToMarkdown(value) : value;
}

/** Reads Jira as plain data; every field it returns is untrusted content. */
export class JiraSnapshotReader implements TicketReader, TicketAttachmentReader {
  readonly provider = 'jira';
  private readonly deps: JiraSnapshotReaderDeps;

  constructor(deps: JiraSnapshotReaderDeps) {
    this.deps = deps;
  }

  resolveReference(raw: string): Result<string> {
    const text = raw.trim();
    if (JIRA_ISSUE_KEY_PATTERN.test(text.toUpperCase()) && !text.includes('/')) {
      return ok(text.toUpperCase());
    }
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      return err(appError('validation_failed', 'not an issue key or issue url'));
    }
    const site = new URL(this.deps.http.siteUrl);
    if (url.origin !== site.origin) {
      return err(appError('validation_failed', 'the url does not belong to the configured site'));
    }
    const match = /\/browse\/([A-Za-z][A-Za-z0-9_]+-\d+)\/?$/.exec(url.pathname);
    const key = match?.[1]?.toUpperCase();
    if (key === undefined || !JIRA_ISSUE_KEY_PATTERN.test(key)) {
      return err(appError('validation_failed', 'the url is not an issue url'));
    }
    return ok(key);
  }

  async getIssue(key: string): Promise<Result<{ readonly key: string; readonly title: string }>> {
    const valid = this.requireKey(key);
    if (!valid.ok) {
      return valid;
    }
    const issue = await this.deps.http.getJson(`/rest/api/3/issue/${key}`, TitleIssueSchema, {
      fields: 'summary',
    });
    if (!issue.ok) {
      return issue;
    }
    return ok({ key: issue.value.key, title: issue.value.fields.summary });
  }

  async snapshotIssue(
    key: string,
    options?: { readonly dropRestrictedFields?: boolean },
  ): Promise<Result<TicketSourceSnapshot>> {
    const valid = this.requireKey(key);
    if (!valid.ok) {
      return valid;
    }
    const { http } = this.deps;
    const issue = await http.getJson(`/rest/api/3/issue/${key}`, IssueSchema, { fields: '*all' });
    if (!issue.ok) {
      return issue;
    }
    const comments = await http.collectOffsetPages(
      `/rest/api/3/issue/${key}/comment`,
      'comments',
      LooseObject,
    );
    if (!comments.ok) {
      return comments;
    }
    const changelog = await http.collectOffsetPages(
      `/rest/api/3/issue/${key}/changelog`,
      'values',
      LooseObject,
    );
    if (!changelog.ok) {
      return changelog;
    }
    if (comments.value.truncated || changelog.value.truncated) {
      return err(
        appError('external_failed', 'the issue history is too long to snapshot completely', {
          key,
          comments: comments.value.truncated,
          changelog: changelog.value.truncated,
        }),
      );
    }
    const remote = await http.getJson(
      `/rest/api/3/issue/${key}/remotelink`,
      Type.Array(RemoteLinkSchema),
    );
    if (!remote.ok) {
      return remote;
    }

    const fields = { ...issue.value.fields } as Record<string, unknown>;
    const attachments = Array.isArray(fields['attachment'])
      ? (fields['attachment'] as unknown[])
      : [];
    const links = Array.isArray(fields['issuelinks']) ? fields['issuelinks'] : [];
    delete fields['attachment'];
    delete fields['issuelinks'];
    delete fields['comment'];
    const attachmentsMeta: unknown[] = [];
    for (const entry of attachments) {
      if (isRecord(entry) && typeof entry['id'] === 'string') {
        attachmentsMeta.push({
          id: entry['id'],
          filename: entry['filename'] ?? '',
          mimeType: entry['mimeType'] ?? '',
          size: entry['size'] ?? 0,
          created: entry['created'] ?? null,
        });
      }
    }
    fields['description'] = renderRich(fields['description']);
    const renderedComments = comments.value.items.map((comment) => ({
      ...comment,
      body: renderRich((comment as Record<string, unknown>)['body']),
    }));

    const drop = options?.dropRestrictedFields === true;
    if (drop) {
      for (const name of RESTRICTED_FIELDS) {
        delete fields[name];
      }
    }
    const finish = (value: unknown): unknown => (drop ? stripPeople(value) : value);

    const providerFields = finish(fields);
    const commentsOut = finish(renderedComments);
    const changelogOut = finish(changelog.value.items);
    const linksOut = finish(links);
    const externalLinks = finish(remote.value);
    const attachmentsOut = finish(attachmentsMeta);

    const payloadHash = hashPayload({
      provider: this.provider,
      externalKey: issue.value.key,
      providerFields,
      comments: commentsOut,
      changelog: changelogOut,
      links: linksOut,
      externalLinks,
      attachmentsMeta: attachmentsOut,
    });
    return ok({
      provider: this.provider,
      externalKey: issue.value.key,
      fetchedAt: this.deps.clock.now(),
      payloadHash,
      providerFields,
      comments: commentsOut,
      changelog: changelogOut,
      links: linksOut,
      externalLinks,
      attachmentsMeta: attachmentsOut,
    });
  }

  searchIssues(query: CanonicalTicketQuery, cursor: string | null): Promise<Result<TicketKeyPage>> {
    return this.searchKeys(query, cursor ?? query.cursor ?? null);
  }

  listChildren(parentKey: string, cursor: string | null): Promise<Result<TicketKeyPage>> {
    return this.searchKeys({ parentKey }, cursor);
  }

  async attachmentContent(id: string): Promise<Result<TicketAttachmentContent>> {
    if (!this.deps.toggles.isOn(ATTACHMENT_TOGGLE)) {
      return err(
        appError('toggle_off', `toggle ${ATTACHMENT_TOGGLE} is off`, { toggle: ATTACHMENT_TOGGLE }),
      );
    }
    if (!ATTACHMENT_ID_PATTERN.test(id)) {
      return err(appError('validation_failed', 'not an attachment id', { id }));
    }
    const meta = await this.deps.http.getJson(`/rest/api/3/attachment/${id}`, AttachmentMetaSchema);
    if (!meta.ok) {
      return meta;
    }
    if (meta.value.size > JIRA_ATTACHMENT_MAX_BYTES) {
      return err(
        appError('validation_failed', 'the attachment exceeds the size limit', {
          id,
          size: meta.value.size,
          maxBytes: JIRA_ATTACHMENT_MAX_BYTES,
        }),
      );
    }
    const bytes = await this.deps.http.getBytes(
      `/rest/api/3/attachment/content/${id}`,
      JIRA_ATTACHMENT_MAX_BYTES,
    );
    if (!bytes.ok) {
      return bytes;
    }
    return ok({
      id,
      filename: meta.value.filename,
      mimeType: meta.value.mimeType ?? 'application/octet-stream',
      bytes: bytes.value,
    });
  }

  private requireKey(key: string): Result<string> {
    if (!JIRA_ISSUE_KEY_PATTERN.test(key)) {
      return err(appError('validation_failed', 'not a valid issue key', { key }));
    }
    return ok(key);
  }

  private async searchKeys(
    query: CanonicalTicketQuery,
    cursor: string | null,
  ): Promise<Result<TicketKeyPage>> {
    const jql = compileJql(query, this.deps.statusMap);
    if (!jql.ok) {
      return jql;
    }
    const response = await this.deps.http.sendJson(
      'POST',
      '/rest/api/3/search/jql',
      {
        jql: jql.value,
        maxResults: query.limit ?? DEFAULT_SEARCH_PAGE_SIZE,
        fields: ['summary'],
        ...(cursor === null ? {} : { nextPageToken: cursor }),
      },
      SearchSchema,
      { readOnly: true },
    );
    if (!response.ok) {
      return response;
    }
    const next = response.value.isLast === true ? null : (response.value.nextPageToken ?? null);
    return ok({ keys: response.value.issues.map((issue) => issue.key), nextCursor: next });
  }
}
