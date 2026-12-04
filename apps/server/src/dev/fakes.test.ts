// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import type { ApprovalReceipt } from '@ambrosio/app-kit';
import type { TicketWriteContext } from '@ambrosio/app-tickets';
import type { HarnessSpawnContext } from '@ambrosio/app-work';
import { ok } from '@ambrosio/kernel';
import type {
  HarnessTurnRequest,
  PostedReviewPayload,
  RunStepSpec,
  TicketDraft,
} from '@ambrosio/schemas';

import type { TicketProviderHandle, TicketProviderRegistry } from '../container/adapter-set.js';
import { FixedClock } from '../test-support/server-fakes.js';

import { FakeGitHub, HOSTILE_HOOKS_JSON, HOSTILE_HOOKS_PATH } from './fake-github.js';
import { FakeHarnesses } from './fake-harnesses.js';
import { FakeSlack, FORBIDDEN_STATUS } from './fake-slack.js';
import { FakeTicketProviders } from './fake-ticket-providers.js';

const RECEIPT: ApprovalReceipt = {
  approvalId: '00000000-0000-4000-8000-000000000001',
  payloadHash: `sha256:${'b'.repeat(64)}`,
  consumedAt: '2026-03-01T09:00:00.000Z',
};

const HASH = `sha256:${'c'.repeat(64)}`;

function write(key: string): TicketWriteContext {
  return { receipt: RECEIPT, idempotencyKey: key, operationId: `op-${key}` };
}

function draft(title: string): TicketDraft {
  return {
    provider: 'tracker',
    container: 'DEV',
    kind: 'Task',
    title,
    bodyMd: 'Body',
    labels: ['demo'],
    fields: {},
  };
}

function stubRegistry(marker: TicketProviderHandle): TicketProviderRegistry {
  return {
    list: () => [],
    describe: (id) =>
      id === 'none' || id === 'tracker'
        ? {
            id,
            label: id,
            capabilities: { boards: false, iterations: false, publish: false, search: true },
          }
        : null,
    create: () => Promise.resolve(ok(marker)),
  };
}

async function handleFor(
  providers: FakeTicketProviders,
  id: string,
): Promise<TicketProviderHandle> {
  const created = await providers.create({ id });
  if (!created.ok) {
    throw new Error(`the ${id} provider was not created`);
  }
  return created.value;
}

describe('FakeTicketProviders', () => {
  const realNone = {
    descriptor: {
      id: 'none',
      label: 'No tracker',
      capabilities: { boards: false, iterations: false, publish: false, search: false },
    },
    provider: { provider: 'none' },
  } as unknown as TicketProviderHandle;

  function providers(): FakeTicketProviders {
    return new FakeTicketProviders(new FixedClock(), stubRegistry(realNone));
  }

  it('hands the none provider to the real registry', async () => {
    const created = await providers().create({ id: 'none' });
    expect(created.ok && created.value).toBe(realNone);
  });

  it('creates, finds and transitions an issue in memory', async () => {
    const handle = await handleFor(providers(), 'tracker');
    const created = await handle.provider.createIssue(draft('First'), write('k1'));
    expect(created.ok).toBe(true);
    if (!created.ok) {
      return;
    }
    const key = created.value.externalKey;
    const moved = await handle.provider.transitionIssue(key, { toCategory: 'done' }, write('k2'));
    expect(moved.ok && moved.value.statusCategory).toBe('done');
    const found = await handle.provider.searchIssues({ statusCategories: ['done'] });
    expect(found.ok && found.value.issues.map((issue) => issue.externalKey)).toEqual([key]);
  });

  it('refuses a write that carries no valid approval receipt', async () => {
    const handle = await handleFor(providers(), 'tracker');
    const rejected = await handle.provider.createIssue(draft('Unapproved'), {
      receipt: { approvalId: '', payloadHash: 'nope', consumedAt: '' },
      idempotencyKey: 'k1',
      operationId: 'op',
    });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) {
      expect(rejected.error.code).toBe('approval_invalid');
    }
    const all = await handle.provider.searchIssues({ text: 'Unapproved' });
    expect(all.ok && all.value.issues).toEqual([]);
  });

  it('fails the next create cleanly without storing anything', async () => {
    const fake = providers();
    const handle = await handleFor(fake, 'tracker');
    fake.failNextCreate('error');

    const failed = await handle.provider.createIssue(draft('Lost'), write('k1'));
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.error.code).toBe('external_failed');
    }
    const recovered = await handle.recovery?.findByIdempotencyKey('k1');
    expect(recovered?.ok && recovered.value).toBeNull();

    const retried = await handle.provider.createIssue(draft('Lost'), write('k1'));
    expect(retried.ok).toBe(true);
  });

  it('reports an unknown outcome and lets recovery find the issue the retry would duplicate', async () => {
    const fake = providers();
    const handle = await handleFor(fake, 'tracker');
    fake.failNextCreate('unknown_outcome');

    const unknown = await handle.provider.createIssue(draft('Maybe'), write('k1'));
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) {
      expect(unknown.error.code).toBe('unknown_outcome');
    }
    const recovered = await handle.recovery?.findByIdempotencyKey('k1');
    expect(recovered?.ok && recovered.value?.kind).toBe('issue');

    const retried = await handle.provider.createIssue(draft('Maybe'), write('k1'));
    const everything = await handle.provider.searchIssues({ text: 'Maybe' });
    expect(retried.ok).toBe(true);
    expect(everything.ok && everything.value.issues).toHaveLength(1);
  });

  it('posts a comment once per idempotency key', async () => {
    const handle = await handleFor(providers(), 'tracker');
    const created = await handle.provider.createIssue(draft('Chat'), write('k1'));
    if (!created.ok) {
      throw new Error('the issue should be created');
    }
    const key = created.value.externalKey;
    await handle.provider.postComment(key, 'Hello', write('c1'));
    await handle.provider.postComment(key, 'Hello', write('c1'));
    const comments = await handle.provider.listComments(key, null);
    expect(comments.ok && comments.value.comments).toHaveLength(1);
  });
});

describe('FakeGitHub', () => {
  const ref = { repo: 'acme/orders', number: 7 };

  function github(): FakeGitHub {
    const fake = new FakeGitHub(new FixedClock());
    fake.addPr({ ...ref, title: 'Add totals' });
    return fake;
  }

  function review(event: string): PostedReviewPayload {
    return {
      event,
      commit_id: 'a'.repeat(40),
      body: 'Looks fine',
      comments: [],
    } as unknown as PostedReviewPayload;
  }

  it('moves the head when a push is simulated and invalidates cached snapshots', async () => {
    const fake = github();
    const before = await fake.fetchPr(ref.repo, ref.number);
    if (!before.ok) {
      throw new Error('the pull request should exist');
    }
    const unchanged = await fake.fetchSnapshotBatch(ref.repo, [
      { number: ref.number, etag: before.value.etag },
    ]);
    expect(unchanged.ok && unchanged.value[0]?.kind).toBe('not_modified');

    const advanced = fake.advanceHead(ref);
    expect(advanced.ok).toBe(true);
    const after = await fake.fetchSnapshotBatch(ref.repo, [
      { number: ref.number, etag: before.value.etag },
    ]);
    expect(after.ok && after.value[0]?.kind).toBe('modified');
    expect(fake.headOf(ref)).not.toBe(before.value.headSha);
  });

  it('posts a comment-only review against the current head', async () => {
    const fake = github();
    const posted = await fake.createCommentReview(ref, review('COMMENT'), RECEIPT);
    expect(posted.ok).toBe(true);
    expect(fake.reviews).toHaveLength(1);
  });

  it.each(['APPROVE', 'REQUEST_CHANGES'])(
    'refuses a %s review and records nothing',
    async (event) => {
      const fake = github();
      const refused = await fake.createCommentReview(ref, review(event), RECEIPT);
      expect(refused.ok).toBe(false);
      if (!refused.ok) {
        expect(refused.error.code).toBe('forbidden');
      }
      expect(fake.reviews).toEqual([]);
    },
  );

  it('refuses every write that has no valid approval receipt', async () => {
    const fake = github();
    const bad: ApprovalReceipt = { approvalId: '', payloadHash: '', consumedAt: '' };
    const comment = await fake.postIssueComment(ref, 'hi', bad);
    const label = await fake.addLabel(ref, 'bug', bad);
    const posted = await fake.createCommentReview(ref, review('COMMENT'), bad);
    expect([comment.ok, label.ok, posted.ok]).toEqual([false, false, false]);
    expect(fake.issueComments).toEqual([]);
    expect(fake.reviews).toEqual([]);
  });

  it('finds an earlier comment by its marker so a retry does not post twice', async () => {
    const fake = github();
    await fake.postIssueComment(ref, 'Blocked <!-- ambrosio:blocker-v1 -->', RECEIPT);
    const found = await fake.findIssueCommentByMarker(ref, 'ambrosio:blocker-v1');
    expect(found.ok && found.value?.body).toContain('Blocked');
  });

  it('serves a hostile hooks file as inert fixture data', () => {
    expect(HOSTILE_HOOKS_PATH).toBe('.cursor/hooks.json');
    const parsed: unknown = JSON.parse(HOSTILE_HOOKS_JSON);
    expect(parsed).toMatchObject({ hooks: { beforeShellExecution: [{}] } });
  });
});

describe('FakeHarnesses', () => {
  const spawnWith = (
    env: Record<string, string>,
    allowedSecretKeys: readonly string[] = [],
  ): HarnessSpawnContext => ({
    runDir: '/runs/run-1',
    mountRoot: '/runs/run-1/mount',
    toolPolicyPath: '/runs/run-1/tool-policy.json',
    hooksPath: '/runs/run-1/hooks.json',
    env,
    allowedSecretKeys,
  });

  const request: HarnessTurnRequest = {
    runId: 'run-1',
    stepId: 'step-1',
    harness: 'claude-code',
    modelRole: 'carbon_max',
    modelFamily: { familyId: 'family-a', kind: 'frontier_cloud' },
    reasoningTier: 'max',
    planHash: HASH,
    policyBundleHash: HASH,
    brainWatermark: 0,
    mount: { runId: 'run-1', stepId: 'step-1', mountRelativeDir: 'mount', readOnlyMounts: [] },
    toolPolicy: {
      version: 1,
      runId: 'run-1',
      stepId: 'step-1',
      shell: { allow: [], deny: [] },
      mcp: { allow: [] },
      network: false,
      writeRoots: [],
      forbiddenFlags: [],
    },
    airgapped: true,
  };
  const spec = {} as RunStepSpec;

  it('provides an adapter for every harness kind', () => {
    const harnesses = new FakeHarnesses(new FixedClock());
    expect([...harnesses.adapters.keys()].sort()).toEqual(
      ['claude-code', 'codex', 'cursor', 'gemini', 'opencode'].sort(),
    );
  });

  it.each(['ANTHROPIC_API_KEY', 'GH_TOKEN', 'CLIENT_SECRET', 'openai_api_key'])(
    'refuses a turn whose environment holds %s',
    async (name) => {
      const harnesses = new FakeHarnesses(new FixedClock());
      const adapter = harnesses.adapters.get('claude-code');
      const started = await adapter?.startTurn(
        request,
        spec,
        spawnWith({ PATH: '/usr/bin', [name]: 'x' }),
      );
      expect(started?.ok).toBe(false);
      if (started !== undefined && !started.ok) {
        expect(started.error.code).toBe('forbidden');
      }
      expect(harnesses.turns).toEqual([]);
    },
  );

  it('refuses a secret key the caller lists as allowed when it looks like a credential', async () => {
    const harnesses = new FakeHarnesses(new FixedClock());
    const started = await harnesses.adapters
      .get('claude-code')
      ?.startTurn(request, spec, spawnWith({ PATH: '/usr/bin' }, ['MODEL_API_KEY']));
    expect(started?.ok).toBe(false);
  });

  it('runs a turn with a clean environment and the run-scoped token', async () => {
    const harnesses = new FakeHarnesses(new FixedClock());
    const started = await harnesses.adapters
      .get('claude-code')
      ?.startTurn(
        request,
        spec,
        spawnWith({ PATH: '/usr/bin', AMBROSIO_RUN_TOKEN: 'run-scoped' }, ['AMBROSIO_RUN_TOKEN']),
      );
    expect(started?.ok).toBe(true);
    if (started === undefined || !started.ok) {
      return;
    }
    const types: string[] = [];
    for await (const event of started.value.events()) {
      types.push(event.type);
    }
    expect(types).toEqual(['started', 'assistant_delta', 'completed']);
    const outcome = await started.value.result();
    expect(outcome.ok && outcome.value.status).toBe('succeeded');
    expect(harnesses.turns).toEqual([{ harness: 'claude-code', runId: 'run-1', stepId: 'step-1' }]);
  });

  it('reports readiness as booleans only', async () => {
    const harnesses = new FakeHarnesses(new FixedClock());
    const probed = await harnesses.adapters.get('codex')?.probe();
    expect(probed?.ok && Object.keys(probed.value[0] ?? {}).sort()).toEqual(
      ['authReady', 'binaryFound', 'checkedAt', 'kind', 'version', 'versionCompatible'].sort(),
    );
  });
});

describe('FakeSlack', () => {
  const payload = (to: string): Parameters<FakeSlack['post']>[0] =>
    ({
      destination: { kind: 'channel', to },
      text: 'Release notes',
      blocks: null,
    }) as unknown as Parameters<FakeSlack['post']>[0];

  it('delivers to an allowlisted destination once per idempotency key', async () => {
    const slack = new FakeSlack(['#ambrosio-dev']);
    const first = await slack.post(payload('#ambrosio-dev'), 'key-1');
    const again = await slack.post(payload('#ambrosio-dev'), 'key-1');
    expect(first.kind).toBe('confirmed');
    expect(again).toEqual(first);
    expect(slack.delivered).toHaveLength(1);
  });

  it('refuses a destination that is not allowlisted before any side effect', async () => {
    const slack = new FakeSlack(['#ambrosio-dev']);
    const outcome = await slack.post(payload('#general'), 'key-2');
    expect(outcome).toEqual({
      kind: 'rejected',
      statusCode: FORBIDDEN_STATUS,
      beforeSideEffect: true,
    });
    expect(slack.delivered).toEqual([]);
    expect(slack.refused).toEqual(['#general']);
  });
});
