// SPDX-License-Identifier: Apache-2.0

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { Logger } from '@ambrosio/app-kit';
import { ok } from '@ambrosio/kernel';
import { TicketProviderDescriptorSchema } from '@ambrosio/schemas';
import { Value } from '@sinclair/typebox/value';
import { afterEach, describe, expect, it } from 'vitest';

import type { SecretStore } from '../secrets/keychain';

import { EMPTY_STATUS_MAP } from './jira/jql-compiler';
import { FakeGh } from './testing/ticket-test-kit';
import {
  createTicketProviderRegistry,
  TICKET_PROVIDER_KINDS,
  TICKET_PROVIDER_SECRET_KEYS,
} from './ticket-provider-registry';

const logger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => logger,
};
const secrets: SecretStore = {
  get: () => Promise.resolve(ok(null)),
  has: () => Promise.resolve(ok(false)),
  set: () => Promise.resolve(ok(undefined)),
  delete: () => Promise.resolve(ok(undefined)),
};

let tmp: string | null = null;

afterEach(async () => {
  if (tmp !== null) {
    await rm(tmp, { recursive: true, force: true });
    tmp = null;
  }
});

async function registry(): Promise<ReturnType<typeof createTicketProviderRegistry>> {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'ambrosio-registry-'));
  return createTicketProviderRegistry({
    clock: { now: () => new Date('2026-01-15T12:00:00.000Z') },
    ids: { next: () => 'id-1' },
    toggles: { isOn: () => false },
    logger,
    workspaceSlug: 'demo',
    workspaceRoot: tmp,
    repoRoots: [],
    secrets,
    fetchFn: () => Promise.reject(new Error('no network in tests')),
    sleep: () => Promise.resolve(),
  });
}

describe('ticket provider registry', () => {
  it('declares valid descriptors with no board or publish capability for none and local tasks', () => {
    for (const kind of TICKET_PROVIDER_KINDS) {
      expect(Value.Check(TicketProviderDescriptorSchema, kind)).toBe(true);
    }
    for (const id of ['none', 'local_md']) {
      const kind = TICKET_PROVIDER_KINDS.find((entry) => entry.id === id);
      expect(kind?.capabilities).toMatchObject({
        boards: false,
        iterations: false,
        publish: false,
      });
    }
  });

  it('describes known providers and answers null for an unknown id', async () => {
    const reg = await registry();
    expect(reg.describe('local_md')?.label).toBe('Local Markdown tasks');
    expect(reg.describe('missing')).toBeNull();
    expect(reg.list()).toHaveLength(6);
  });

  it('builds each provider and refuses incomplete selections', async () => {
    const reg = await registry();
    const none = await reg.create({ id: 'none' });
    expect(none.ok && none.value.provider.provider).toBe('none');

    const local = await reg.create({ id: 'local_md', projectSlug: 'demo' });
    expect(local.ok && local.value.provider.provider).toBe('local_md');
    expect((await reg.create({ id: 'local_md' })).ok).toBe(false);

    const jira = await reg.create({
      id: 'jira',
      site: { siteUrl: 'https://example.atlassian.invalid', statusMap: EMPTY_STATUS_MAP },
    });
    expect(jira.ok && jira.value.boards !== null && jira.value.recovery !== null).toBe(true);
    const unconfigured = await reg.create({ id: 'jira' });
    expect(unconfigured.ok === false && unconfigured.error.code).toBe('precondition_failed');
    const unknown = await reg.create({ id: 'other' });
    expect(unknown.ok === false && unknown.error.code).toBe('unsupported');
  });

  it('builds the repository, team and board providers and requires their configuration', async () => {
    const reg = await registry();
    const github = await reg.create({
      id: 'github-issues',
      githubIssues: {
        gh: new FakeGh().cli,
        repo: 'example-org/example-repo',
        statusConfig: { inProgressLabel: 'in-progress', reviewLabel: 'in-review' },
      },
    });
    expect(github.ok && github.value.provider.provider).toBe('github-issues');
    expect(github.ok && github.value.recovery !== null && github.value.boards === null).toBe(true);

    const linear = await reg.create({
      id: 'linear',
      linear: { teamKey: 'ENG', statusConfig: { reviewStateNames: ['In Review'] } },
    });
    expect(linear.ok && linear.value.provider.provider).toBe('linear');
    const badTeam = await reg.create({
      id: 'linear',
      linear: { teamKey: 'not a key', statusConfig: { reviewStateNames: [] } },
    });
    expect(badTeam.ok === false && badTeam.error.code).toBe('validation_failed');

    for (const id of ['github-issues', 'linear', 'trello']) {
      const missing = await reg.create({ id });
      expect(missing.ok === false && missing.error.code).toBe('precondition_failed');
    }
  });

  it('names the secrets each provider reads from the keychain', () => {
    expect(TICKET_PROVIDER_SECRET_KEYS['none']).toEqual([]);
    expect(TICKET_PROVIDER_SECRET_KEYS['github-issues']).toEqual([]);
    expect(TICKET_PROVIDER_SECRET_KEYS['linear']).toEqual(['linear.apikey']);
    expect(TICKET_PROVIDER_SECRET_KEYS['trello']).toEqual(['trello.apikey', 'trello.token']);
    expect(Object.keys(TICKET_PROVIDER_SECRET_KEYS).sort()).toEqual(
      TICKET_PROVIDER_KINDS.map((kind) => kind.id).sort(),
    );
  });
});
