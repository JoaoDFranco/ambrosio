// SPDX-License-Identifier: Apache-2.0
import type { UseCaseContext } from '@ambrosio/app-kit';
import type { TicketProviderPort } from '@ambrosio/app-tickets';
import type { IntakeRunView, IntakeService } from '@ambrosio/app-work';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import {
  IntakeDossierBridge,
  ProjectTicketProviders,
  createTicketsBridges,
  type IntakeTicketContext,
  type IntakeTicketContextSource,
  type ProjectTicketOverride,
  type TicketProviderSource,
} from './tickets-bridges.js';
import { TEST_CONTEXT } from './test-support.js';

function providerNamed(name: string): TicketProviderPort {
  return { provider: name } as unknown as TicketProviderPort;
}

type Harness = {
  readonly resolver: ProjectTicketProviders;
  readonly settingLookups: { ctx: UseCaseContext; slug: string }[];
  readonly sourceCalls: string[];
};

function build(setting: Result<string>): Harness {
  const settingLookups: Harness['settingLookups'] = [];
  const sourceCalls: string[] = [];
  const source: TicketProviderSource = {
    forOverride: (override: ProjectTicketOverride, slug: string) => {
      sourceCalls.push(`override:${override}:${slug}`);
      return Promise.resolve(ok(providerNamed(override)));
    },
    forWorkspace: () => {
      sourceCalls.push('workspace');
      return Promise.resolve(ok(providerNamed('workspace')));
    },
  };
  const resolver = new ProjectTicketProviders(
    {
      ticketProviderOf: (ctx, slug) => {
        settingLookups.push({ ctx, slug });
        return Promise.resolve(setting);
      },
    },
    source,
  );
  return { resolver, settingLookups, sourceCalls };
}

describe('ProjectTicketProviders', () => {
  it.each(['none', 'local_md'] as const)(
    'uses the %s override for the project alone',
    async (mode) => {
      const { resolver, sourceCalls } = build(ok(mode));

      const result = await resolver.providerFor(TEST_CONTEXT, 'study-notes');

      expect(sourceCalls).toEqual([`override:${mode}:study-notes`]);
      expect(result.ok && result.value.provider).toBe(mode);
    },
  );

  it.each(['settings', 'provider_a', 'github'])(
    'follows the workspace provider when the project setting is %s',
    async (setting) => {
      const { resolver, sourceCalls } = build(ok(setting));

      const result = await resolver.providerFor(TEST_CONTEXT, 'feature-x');

      expect(sourceCalls).toEqual(['workspace']);
      expect(result.ok && result.value.provider).toBe('workspace');
    },
  );

  it('reads the project setting once under the caller context', async () => {
    const { resolver, settingLookups } = build(ok('settings'));

    await resolver.providerFor(TEST_CONTEXT, 'feature-x');

    expect(settingLookups).toEqual([{ ctx: TEST_CONTEXT, slug: 'feature-x' }]);
  });

  it('returns a setting lookup failure unchanged without building a provider', async () => {
    const failure = appError('not_found', 'no such project');
    const { resolver, sourceCalls } = build(err(failure));

    const result = await resolver.providerFor(TEST_CONTEXT, 'missing');

    expect(result).toEqual(err(failure));
    expect(sourceCalls).toEqual([]);
  });

  it('returns a provider failure unchanged', async () => {
    const failure = appError('precondition_failed', 'the site address is not configured');
    const resolver = new ProjectTicketProviders(
      { ticketProviderOf: () => Promise.resolve(ok('settings')) },
      {
        forOverride: () => Promise.resolve(err(failure)),
        forWorkspace: () => Promise.resolve(err(failure)),
      },
    );

    expect(await resolver.providerFor(TEST_CONTEXT, 'feature-x')).toEqual(err(failure));
  });

  it('wraps a thrown setting lookup or provider build as external_failed', async () => {
    const throwingSetting = new ProjectTicketProviders(
      { ticketProviderOf: () => Promise.reject(new Error('db down')) },
      {
        forOverride: () => Promise.resolve(ok(providerNamed('x'))),
        forWorkspace: () => Promise.resolve(ok(providerNamed('x'))),
      },
    );
    const throwingSource = new ProjectTicketProviders(
      { ticketProviderOf: () => Promise.resolve(ok('none')) },
      {
        forOverride: () => Promise.reject(new Error('disk gone')),
        forWorkspace: () => Promise.reject(new Error('disk gone')),
      },
    );

    const first = await throwingSetting.providerFor(TEST_CONTEXT, 'p');
    const second = await throwingSource.providerFor(TEST_CONTEXT, 'p');

    expect(!first.ok && first.error.code).toBe('external_failed');
    expect(!second.ok && second.error.code).toBe('external_failed');
  });
});

describe('IntakeDossierBridge', () => {
  const dossier = { workItem: 'work-1', sections: [] };
  const ticketContext = {
    issueKey: 'PROJ-1',
    snapshotId: 'snapshot-1',
    flavourKey: 'standard',
    flavourVersion: '1.0.0',
    site: 'tickets.example.com',
    project: 'PROJ',
    issueType: 'Story',
    title: 'Keep audit rows for 30 days',
    classification: 'internal',
    references: [],
    sections: {},
  } as unknown as IntakeTicketContext;

  function viewOf(status: string, withDossier: boolean): IntakeRunView {
    return {
      run: { id: 'intake-1', status, snapshotId: 'snapshot-1' },
      dossier: withDossier ? dossier : null,
    } as unknown as IntakeRunView;
  }

  type Harness = {
    readonly bridge: IntakeDossierBridge;
    readonly intakeCalls: { ctx: UseCaseContext; id: string }[];
    readonly contextCalls: { ctx: UseCaseContext; input: unknown }[];
  };

  function build(
    intakeResult: Result<IntakeRunView>,
    contextResult: Result<IntakeTicketContext> = ok(ticketContext),
  ): Harness {
    const intakeCalls: Harness['intakeCalls'] = [];
    const contextCalls: Harness['contextCalls'] = [];
    const intake: Pick<IntakeService, 'get'> = {
      get: (ctx, id) => {
        intakeCalls.push({ ctx, id });
        return Promise.resolve(intakeResult);
      },
    };
    const tickets: IntakeTicketContextSource = {
      contextFor: (ctx, input) => {
        contextCalls.push({ ctx, input });
        return Promise.resolve(contextResult);
      },
    };
    return { bridge: new IntakeDossierBridge(intake, tickets), intakeCalls, contextCalls };
  }

  it('joins the confirmed dossier with the ticket context of its snapshot', async () => {
    const h = build(ok(viewOf('confirmed', true)));

    const result = await h.bridge.getConfirmed(TEST_CONTEXT, 'intake-1');

    expect(h.intakeCalls).toEqual([{ ctx: TEST_CONTEXT, id: 'intake-1' }]);
    expect(h.contextCalls).toEqual([
      { ctx: TEST_CONTEXT, input: { intakeId: 'intake-1', snapshotId: 'snapshot-1' } },
    ]);
    expect(result).toEqual(ok({ ...ticketContext, dossier }));
  });

  it.each(['gathering', 'waiting', 'ready', 'validation_failed', 'stale'])(
    'refuses an intake that is %s without reading the ticket context',
    async (status) => {
      const h = build(ok(viewOf(status, true)));

      const result = await h.bridge.getConfirmed(TEST_CONTEXT, 'intake-1');

      expect(!result.ok && result.error.code).toBe('precondition_failed');
      expect(h.contextCalls).toEqual([]);
    },
  );

  it('refuses a confirmed intake that has no dossier', async () => {
    const h = build(ok(viewOf('confirmed', false)));

    const result = await h.bridge.getConfirmed(TEST_CONTEXT, 'intake-1');

    expect(!result.ok && result.error.details).toEqual({
      reason: 'intake_not_confirmed',
      intakeId: 'intake-1',
    });
  });

  it('returns an intake lookup failure unchanged', async () => {
    const failure = appError('not_found', 'intake run not found');
    const h = build(err(failure));

    expect(await h.bridge.getConfirmed(TEST_CONTEXT, 'missing')).toEqual(err(failure));
    expect(h.contextCalls).toEqual([]);
  });

  it('returns a ticket context failure unchanged and wraps a thrown one', async () => {
    const failure = appError('unavailable', 'the snapshot store is down');
    const failing = build(ok(viewOf('confirmed', true)), err(failure));
    const throwing = new IntakeDossierBridge(
      { get: () => Promise.reject(new Error('crash')) },
      { contextFor: () => Promise.resolve(ok(ticketContext)) },
    );

    const first = await failing.bridge.getConfirmed(TEST_CONTEXT, 'intake-1');
    const second = await throwing.getConfirmed(TEST_CONTEXT, 'intake-1');

    expect(first).toEqual(err(failure));
    expect(!second.ok && second.error.code).toBe('external_failed');
  });
});

describe('createTicketsBridges', () => {
  it('builds the project provider resolver and the intake dossier lookup', () => {
    const bridges = createTicketsBridges({
      settings: { ticketProviderOf: () => Promise.resolve(ok('none')) },
      providers: {
        forOverride: () => Promise.resolve(ok(providerNamed('none'))),
        forWorkspace: () => Promise.resolve(ok(providerNamed('workspace'))),
      },
      intake: { get: () => Promise.resolve(err(appError('not_found', 'none'))) },
      intakeTickets: { contextFor: () => Promise.resolve(err(appError('not_found', 'none'))) },
    });

    expect(bridges.projectProviders).toBeInstanceOf(ProjectTicketProviders);
    expect(bridges.intakeDossiers).toBeInstanceOf(IntakeDossierBridge);
  });
});
