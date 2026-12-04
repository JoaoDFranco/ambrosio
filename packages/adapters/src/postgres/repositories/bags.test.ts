// SPDX-License-Identifier: Apache-2.0
import type {
  ReferenceHistoryEntry,
  ReferenceRepository,
  ReferenceSignalRow,
  StoredReferenceRow,
} from '@ambrosio/app-blueprints';
import type { KnowledgeReference } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import {
  PgReferenceRepository,
  PgReferenceSignalRepository,
  REFERENCE_WEIGHT_MAX,
  REFERENCE_WEIGHT_MIN,
} from './bags.js';
import { databaseTestsConfigured, rolledBackAs, setLocalRole } from './repository-db-test.js';

const AGENT = 'repo-test-agent';
const SHA = 'a'.repeat(40);

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function reference(overrides: Record<string, unknown> = {}): KnowledgeReference {
  return {
    key: 'repo-test/ref/one@r1',
    agents: [AGENT],
    kind: 'convention',
    body: 'Prefer small functions.',
    pointers: [{ kind: 'code', repo: 'acme/api', path: 'src/a.ts', sha: SHA }],
    appliesWhen: { languages: ['ts'] },
    origin: 'human',
    status: 'candidate',
    weight: 0.5,
    usage: { injected: 0, cited: 0 },
    layer: 'team',
    source: { kind: 'manual' },
    ...overrides,
  };
}

function stored(
  n: number,
  overrides: Record<string, unknown> = {},
  revision = 1,
): StoredReferenceRow {
  const base = reference({ key: `repo-test/ref/item-${n}@r${revision}`, ...overrides });
  return { id: uuid(n), reference: base, revision, createdAt: '2030-01-01T00:00:00.000Z' };
}

function entry(
  status: ReferenceHistoryEntry['status'],
  revision: number,
  note?: string,
): ReferenceHistoryEntry {
  return {
    at: '2030-01-01T00:00:00.000Z',
    status,
    revision,
    ...(note === undefined ? {} : { note }),
  };
}

function signal(
  n: number,
  referenceId: string,
  overrides: Partial<ReferenceSignalRow> = {},
): ReferenceSignalRow {
  return {
    id: uuid(n),
    referenceId,
    kind: 'verdict',
    ref: 'run-1',
    delta: { weight: { before: 0.5, after: 0.6 } },
    applied: true,
    at: '2030-01-02T00:00:00.000Z',
    ...overrides,
  };
}

const counters = {
  weight: 0.6,
  injectedCount: 3,
  citedCount: 2,
  lastVerifiedSha: SHA,
  outcomes: 4,
  explorationN: 1,
};

const enabled = databaseTestsConfigured();

describe.skipIf(!enabled)('PgReferenceRepository', () => {
  const references = new PgReferenceRepository();

  it('inserts a reference with its history and reads both back', async () => {
    const outcome = await rolledBackAs('review', async (tx) => {
      const inserted = await references.insert(tx, stored(1), entry('candidate', 1, 'created'));
      return {
        inserted,
        read: await references.get(tx, uuid(1)),
        history: await references.history(tx, uuid(1)),
      };
    });
    expect(outcome.inserted.ok).toBe(true);
    expect(outcome.read).toEqual({ ok: true, value: stored(1) });
    expect(outcome.history).toEqual({ ok: true, value: [entry('candidate', 1, 'created')] });
  });

  it('refuses a weight outside the allowed range', async () => {
    const outcome = await rolledBackAs('review', async (tx) => ({
      low: await references.insert(
        tx,
        stored(1, { weight: REFERENCE_WEIGHT_MIN - 0.01 }),
        entry('candidate', 1),
      ),
      high: await references.insert(
        tx,
        stored(2, { weight: REFERENCE_WEIGHT_MAX + 0.01 }),
        entry('candidate', 1),
      ),
      edge: await references.insert(
        tx,
        stored(3, { weight: REFERENCE_WEIGHT_MAX }),
        entry('candidate', 1),
      ),
    }));
    expect(!outcome.low.ok && outcome.low.error.code).toBe('validation_failed');
    expect(!outcome.high.ok && outcome.high.error.code).toBe('validation_failed');
    expect(outcome.edge.ok).toBe(true);
  });

  it('refuses merged code on the public layer and accepts it on the team layer', async () => {
    const outcome = await rolledBackAs('review', async (tx) => ({
      publicLayer: await references.insert(
        tx,
        stored(1, { layer: 'public', source: { kind: 'merged_code' } }),
        entry('candidate', 1),
      ),
      teamLayer: await references.insert(
        tx,
        stored(2, { layer: 'team', source: { kind: 'merged_code' } }),
        entry('candidate', 1),
      ),
    }));
    expect(!outcome.publicLayer.ok && outcome.publicLayer.error.code).toBe('invariant_violated');
    expect(outcome.teamLayer.ok).toBe(true);
  });

  it('refuses a second reference with the same key or id', async () => {
    const outcome = await rolledBackAs('review', async (tx) => {
      await references.insert(tx, stored(1), entry('candidate', 1));
      const sameId = await references.insert(
        tx,
        stored(1, { key: 'repo-test/ref/other@r1' }),
        entry('candidate', 1),
      );
      const sameKey = await references.insert(
        tx,
        { ...stored(2), reference: stored(1).reference },
        entry('candidate', 1),
      );
      return { sameId, sameKey };
    });
    expect(!outcome.sameId.ok && outcome.sameId.error.code).toBe('conflict');
    expect(!outcome.sameKey.ok && outcome.sameKey.error.code).toBe('conflict');
  });

  it('lists references for an agent by layer and status and pages by key', async () => {
    const outcome = await rolledBackAs('review', async (tx) => {
      await references.insert(tx, stored(1), entry('candidate', 1));
      await references.insert(
        tx,
        stored(2, { status: 'active', layer: 'personal' }),
        entry('active', 1),
      );
      await references.insert(tx, stored(3, { agents: ['other-agent'] }), entry('candidate', 1));
      return {
        all: await references.list(tx, { agentKey: AGENT, limit: 50 }),
        personal: await references.list(tx, { agentKey: AGENT, layer: 'personal', limit: 50 }),
        active: await references.list(tx, { agentKey: AGENT, status: 'active', limit: 50 }),
        first: await references.list(tx, { agentKey: AGENT, limit: 1 }),
        forAgents: await references.listForAgents(tx, [AGENT, 'other-agent']),
        bad: await references.list(tx, { agentKey: AGENT, limit: 1, cursor: '!!' }),
      };
    });
    const ids = (r: typeof outcome.all) => (r.ok ? r.value.items.map((i) => i.id) : []);
    expect(ids(outcome.all)).toEqual([uuid(1), uuid(2)]);
    expect(ids(outcome.personal)).toEqual([uuid(2)]);
    expect(ids(outcome.active)).toEqual([uuid(2)]);
    expect(ids(outcome.first)).toEqual([uuid(1)]);
    expect(outcome.first.ok && outcome.first.value.nextCursor).not.toBeNull();
    expect(outcome.forAgents.ok && outcome.forAgents.value.map((r) => r.id)).toEqual([
      uuid(1),
      uuid(2),
      uuid(3),
    ]);
    expect(!outcome.bad.ok && outcome.bad.error.code).toBe('validation_failed');
  });

  it('locks a reference for update and returns null for an unknown id', async () => {
    const outcome = await rolledBackAs('review', async (tx) => {
      await references.insert(tx, stored(1), entry('candidate', 1));
      return {
        locked: await references.lockForUpdate(tx, uuid(1)),
        missing: await references.lockForUpdate(tx, uuid(404)),
      };
    });
    expect(outcome.locked).toEqual({ ok: true, value: stored(1) });
    expect(outcome.missing).toEqual({ ok: true, value: null });
  });

  it('applies a decision against the read revision and bumps the stored revision once', async () => {
    const outcome = await rolledBackAs('review', async (tx) => {
      await references.insert(tx, stored(1), entry('candidate', 1));
      const decided = await references.decideUpdate(
        tx,
        stored(1, { status: 'active', body: 'Prefer tiny functions.' }, 1),
        entry('active', 2, 'accepted'),
      );
      const read = await references.get(tx, uuid(1));
      const history = await references.history(tx, uuid(1));
      return { decided, read, history };
    });
    expect(outcome.decided.ok).toBe(true);
    const value = outcome.read.ok ? outcome.read.value : null;
    expect(value?.revision).toBe(2);
    expect(value?.reference.status).toBe('active');
    expect(value?.reference.body).toBe('Prefer tiny functions.');
    expect(value?.reference.key).toBe('repo-test/ref/item-1@r2');
    expect(outcome.history.ok && outcome.history.value.map((h) => [h.status, h.revision])).toEqual([
      ['candidate', 1],
      ['active', 2],
    ]);
  });

  it('refuses a decision made against a stale revision', async () => {
    const outcome = await rolledBackAs('review', async (tx) => {
      await references.insert(tx, stored(1), entry('candidate', 1));
      await references.decideUpdate(tx, stored(1, { status: 'active' }, 1), entry('active', 2));
      await references.decideUpdate(tx, stored(1, { status: 'stale' }, 2), entry('stale', 3));
      const stale = await references.decideUpdate(
        tx,
        stored(1, { status: 'retired' }, 1),
        entry('retired', 2),
      );
      const missing = await references.decideUpdate(tx, stored(404), null);
      const read = await references.get(tx, uuid(1));
      return { stale, missing, read };
    });
    expect(!outcome.stale.ok && outcome.stale.error.code).toBe('conflict');
    expect(!outcome.missing.ok && outcome.missing.error.code).toBe('not_found');
    expect(outcome.read.ok && outcome.read.value?.reference.status).toBe('stale');
    expect(outcome.read.ok && outcome.read.value?.revision).toBe(3);
  });

  it('leaves the learning columns alone when a decision is applied', async () => {
    const outcome = await rolledBackAs('review', async (tx) => {
      await references.insert(tx, stored(1, { weight: 0.5 }), entry('candidate', 1));
      await references.decideUpdate(tx, stored(1, { status: 'active', weight: 0.9 }, 1), null);
      return references.get(tx, uuid(1));
    });
    expect(outcome.ok && outcome.value?.reference.weight).toBe(0.5);
  });

  it('counts merged-code references that point at a pull request', async () => {
    const outcome = await rolledBackAs('review', async (tx) => {
      const merged = {
        source: { kind: 'merged_code' },
        pointers: [{ kind: 'pr', ref: 'acme/api#7' }],
      };
      await references.insert(tx, stored(1, merged), entry('candidate', 1));
      await references.insert(tx, stored(2, merged), entry('candidate', 1));
      await references.insert(
        tx,
        stored(3, { pointers: [{ kind: 'pr', ref: 'acme/api#7' }] }),
        entry('candidate', 1),
      );
      await references.insert(
        tx,
        stored(4, { ...merged, pointers: [{ kind: 'pr', ref: 'acme/api#8' }] }),
        entry('candidate', 1),
      );
      return {
        seven: await references.countMergedCodeForPr(tx, 'acme/api#7'),
        none: await references.countMergedCodeForPr(tx, 'acme/api#99'),
        read: await references.get(tx, uuid(1)),
      };
    });
    expect(outcome.seven).toEqual({ ok: true, value: 2 });
    expect(outcome.none).toEqual({ ok: true, value: 0 });
    expect(outcome.read.ok && outcome.read.value?.mergedPrRef).toBe('acme/api#7');
  });

  it('fails closed when hidden references are asked for', async () => {
    const hidden = await rolledBackAs('read', (tx) => {
      const port: ReferenceRepository = references;
      return port.hiddenKeys(tx, AGENT);
    });
    expect(!hidden.ok && hidden.error.code).toBe('unsupported');
  });
});

describe.skipIf(!enabled)('reference learning on the meta pool', () => {
  const references = new PgReferenceRepository();
  const signals = new PgReferenceSignalRepository();

  it('writes the signal, the learning columns and the history entry together', async () => {
    const outcome = await rolledBackAs('review', async (tx) => {
      await references.insert(tx, stored(1), entry('candidate', 1, 'created'));
      await setLocalRole(tx, 'meta');
      const learned = await references.recordLearning(tx, {
        referenceId: uuid(1),
        signal: signal(100, uuid(1)),
        counters,
        history: { ...entry('candidate', 1, 'learned'), at: '2030-01-02T00:00:00.000Z' },
      });
      return {
        learned,
        read: await references.get(tx, uuid(1)),
        history: await references.history(tx, uuid(1)),
        signals: await signals.listForReference(tx, uuid(1)),
      };
    });
    expect(outcome.learned.ok).toBe(true);
    const value = outcome.read.ok ? outcome.read.value : null;
    expect(value?.reference.weight).toBe(0.6);
    expect(value?.reference.usage).toEqual({ injected: 3, cited: 2 });
    expect(value?.reference.lastVerifiedSha).toBe(SHA);
    expect(value?.revision).toBe(1);
    expect(value?.reference.status).toBe('candidate');
    expect(outcome.history.ok && outcome.history.value.map((h) => h.note)).toEqual([
      'created',
      'learned',
    ]);
    expect(outcome.signals.ok && outcome.signals.value).toEqual([signal(100, uuid(1))]);
  });

  it('applies a retried signal at most once', async () => {
    const outcome = await rolledBackAs('review', async (tx) => {
      await references.insert(tx, stored(1), entry('candidate', 1, 'created'));
      await setLocalRole(tx, 'meta');
      const input = {
        referenceId: uuid(1),
        signal: signal(100, uuid(1)),
        counters,
        history: entry('candidate', 1, 'learned'),
      };
      await references.recordLearning(tx, input);
      const retry = await references.recordLearning(tx, {
        ...input,
        counters: { ...counters, weight: 0.9, injectedCount: 99 },
      });
      return {
        retry,
        read: await references.get(tx, uuid(1)),
        history: await references.history(tx, uuid(1)),
        signals: await signals.listForReference(tx, uuid(1)),
      };
    });
    expect(outcome.retry.ok).toBe(true);
    expect(outcome.read.ok && outcome.read.value?.reference.weight).toBe(0.6);
    expect(outcome.read.ok && outcome.read.value?.reference.usage.injected).toBe(3);
    expect(outcome.history.ok && outcome.history.value).toHaveLength(2);
    expect(outcome.signals.ok && outcome.signals.value).toHaveLength(1);
  });

  it('applies a stored unapplied signal once and treats an applied signal as done', async () => {
    const outcome = await rolledBackAs('review', async (tx) => {
      await references.insert(tx, stored(1), entry('candidate', 1, 'created'));
      await setLocalRole(tx, 'meta');
      await signals.append(tx, signal(100, uuid(1), { applied: false }));
      const input = {
        referenceId: uuid(1),
        signal: signal(100, uuid(1)),
        counters,
        history: entry('candidate', 1, 'learned'),
      };
      const first = await references.recordLearning(tx, input);
      const retry = await references.recordLearning(tx, {
        ...input,
        counters: { ...counters, weight: 0.9 },
      });
      return {
        first,
        retry,
        read: await references.get(tx, uuid(1)),
        history: await references.history(tx, uuid(1)),
        signals: await signals.listForReference(tx, uuid(1)),
      };
    });
    expect(outcome.first.ok && outcome.retry.ok).toBe(true);
    expect(outcome.read.ok && outcome.read.value?.reference.weight).toBe(0.6);
    expect(outcome.history.ok && outcome.history.value).toHaveLength(2);
    expect(outcome.signals.ok && outcome.signals.value.map((s) => s.applied)).toEqual([true]);
  });

  it('refuses appending an already applied signal', async () => {
    const result = await rolledBackAs('review', async (tx) => {
      await references.insert(tx, stored(1), entry('candidate', 1));
      await setLocalRole(tx, 'meta');
      return signals.append(tx, signal(1, uuid(1)));
    });
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });

  it('refuses learning with a weight outside the range, an unknown reference or a foreign signal', async () => {
    const outcome = await rolledBackAs('review', async (tx) => {
      await references.insert(tx, stored(1), entry('candidate', 1));
      await setLocalRole(tx, 'meta');
      const base = { referenceId: uuid(1), signal: signal(100, uuid(1)), counters, history: null };
      return {
        weight: await references.recordLearning(tx, {
          ...base,
          counters: { ...counters, weight: 1 },
        }),
        foreign: await references.recordLearning(tx, { ...base, signal: signal(101, uuid(2)) }),
        missing: await references.recordLearning(tx, {
          ...base,
          referenceId: uuid(404),
          signal: signal(102, uuid(404)),
        }),
        signals: await signals.listForReference(tx, uuid(1)),
      };
    });
    expect(!outcome.weight.ok && outcome.weight.error.code).toBe('validation_failed');
    expect(!outcome.foreign.ok && outcome.foreign.error.code).toBe('validation_failed');
    expect(!outcome.missing.ok && outcome.missing.error.code).toBe('not_found');
    expect(outcome.signals).toEqual({ ok: true, value: [] });
  });

  it('appends a signal once per id and lists signals oldest first', async () => {
    const outcome = await rolledBackAs('review', async (tx) => {
      await references.insert(tx, stored(1), entry('candidate', 1));
      await setLocalRole(tx, 'meta');
      await signals.append(
        tx,
        signal(2, uuid(1), {
          applied: false,
          at: '2030-01-03T00:00:00.000Z',
          kind: 'sweep',
          ref: 'sweep-1',
          delta: {},
        }),
      );
      await signals.append(tx, signal(1, uuid(1), { applied: false }));
      const again = await signals.append(
        tx,
        signal(1, uuid(1), { applied: false, ref: 'changed' }),
      );
      return { again, list: await signals.listForReference(tx, uuid(1)) };
    });
    expect(outcome.again.ok).toBe(true);
    expect(outcome.list.ok && outcome.list.value.map((s) => [s.id, s.ref])).toEqual([
      [uuid(1), 'run-1'],
      [uuid(2), 'sweep-1'],
    ]);
  });
});

describe.skipIf(!enabled)('reference pool boundaries', () => {
  const references = new PgReferenceRepository();
  const signals = new PgReferenceSignalRepository();

  it('refuses a decision write from the meta role', async () => {
    const result = await rolledBackAs('review', async (tx) => {
      await references.insert(tx, stored(1), entry('candidate', 1));
      await setLocalRole(tx, 'meta');
      return references.decideUpdate(tx, stored(1, { status: 'active' }, 1), null);
    });
    expect(!result.ok && result.error.code).toBe('forbidden');
  });

  it('refuses learning written from the review role', async () => {
    const result = await rolledBackAs('review', async (tx) => {
      await references.insert(tx, stored(1), entry('candidate', 1));
      return references.recordLearning(tx, {
        referenceId: uuid(1),
        signal: signal(100, uuid(1)),
        counters,
        history: null,
      });
    });
    expect(!result.ok && result.error.code).toBe('forbidden');
  });

  it('refuses a reference write from the app role', async () => {
    const insert = await rolledBackAs('app', (tx) =>
      references.insert(tx, stored(1), entry('candidate', 1)),
    );
    const decide = await rolledBackAs('app', (tx) =>
      references.decideUpdate(tx, stored(1, { status: 'active' }, 1), null),
    );
    expect(!insert.ok && insert.error.code).toBe('forbidden');
    expect(!decide.ok && decide.error.code).toBe('forbidden');
  });

  it('refuses a reference insert from the meta and read roles', async () => {
    const meta = await rolledBackAs('meta', (tx) =>
      references.insert(tx, stored(1), entry('candidate', 1)),
    );
    const read = await rolledBackAs('read', (tx) =>
      references.insert(tx, stored(1), entry('candidate', 1)),
    );
    expect(!meta.ok && meta.error.code).toBe('forbidden');
    expect(!read.ok && read.error.code).toBe('forbidden');
  });

  it('refuses signals from the read role', async () => {
    const result = await rolledBackAs('read', (tx) =>
      signals.append(tx, signal(1, uuid(1), { applied: false })),
    );
    expect(!result.ok && result.error.code).toBe('forbidden');
  });

  it('gives the app role no access to references', async () => {
    const result = await rolledBackAs('app', (tx) =>
      references.list(tx, { agentKey: AGENT, limit: 10 }),
    );
    expect(!result.ok && result.error.code).toBe('forbidden');
  });

  it('lets the read role list references', async () => {
    const result = await rolledBackAs('read', (tx) =>
      references.list(tx, { agentKey: AGENT, limit: 10 }),
    );
    expect(result.ok).toBe(true);
  });
});
