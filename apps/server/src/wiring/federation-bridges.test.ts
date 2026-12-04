// SPDX-License-Identifier: Apache-2.0
import type { UseCaseContext } from '@ambrosio/app-kit';
import type {
  ExternalSecretScan,
  HumanActorPolicy,
  PromotionScreeningPort,
} from '@ambrosio/app-federation';
import type { PromotionGateRequest } from '@ambrosio/app-knowledge';
import { promotionPayloadHash } from '@ambrosio/domain-federation';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import { TEST_CONTEXT } from './test-support.js';
import { FederationPromotionGate, createFederationBridges } from './federation-bridges.js';

type GateLineageNode = NonNullable<PromotionGateRequest['lineage']>['nodes'][number];

const SHARED_NODE: GateLineageNode = {
  id: 'unit-1',
  kind: 'unit',
  classification: 'internal',
  visibility: 'shared',
  storageScope: 'brain',
  derivedFrom: ['source-1'],
};
const SOURCE_NODE: GateLineageNode = {
  id: 'source-1',
  kind: 'source',
  classification: 'internal',
  visibility: 'shared',
  storageScope: 'brain',
  derivedFrom: [],
};

function gateRequest(overrides: Partial<PromotionGateRequest> = {}): PromotionGateRequest {
  return {
    sourceBrainId: 'personal',
    targetBrainId: 'team:platform',
    unitKey: 'retention',
    lineage: { rootLineageIds: ['unit-1'], nodes: [SHARED_NODE, SOURCE_NODE] },
    baseRev: 2,
    statement: 'Audit rows are kept for 30 days.',
    body: 'The retention job deletes older rows nightly.',
    tags: ['topic:retention'],
    ...overrides,
  };
}

type Harness = {
  readonly gate: FederationPromotionGate;
  readonly termCalls: UseCaseContext[];
  readonly scanCalls: { ctx: UseCaseContext; payload: unknown }[];
};

function build(
  options: {
    terms?: Result<readonly string[]> | 'throw';
    scan?: Result<ExternalSecretScan> | 'throw';
    human?: boolean;
  } = {},
): Harness {
  const termCalls: Harness['termCalls'] = [];
  const scanCalls: Harness['scanCalls'] = [];
  const screening: PromotionScreeningPort = {
    sensitiveTerms: (ctx) => {
      termCalls.push(ctx);
      return options.terms === 'throw'
        ? Promise.reject(new Error('crash'))
        : Promise.resolve(options.terms ?? ok([]));
    },
    externalSecretScan: (ctx, payload) => {
      scanCalls.push({ ctx, payload });
      return options.scan === 'throw'
        ? Promise.reject(new Error('crash'))
        : Promise.resolve(options.scan ?? ok({ status: 'clean' }));
    },
  };
  const actors: HumanActorPolicy = { isHuman: () => options.human ?? true };
  return { gate: new FederationPromotionGate(screening, actors), termCalls, scanCalls };
}

describe('FederationPromotionGate', () => {
  it('passes a clean claim with the hash an approval must bind to', async () => {
    const h = build();
    const request = gateRequest();

    const result = await h.gate.check(TEST_CONTEXT, request);

    expect(result).toEqual(
      ok({
        pass: true,
        payloadHash: promotionPayloadHash({
          statement: request.statement,
          body: request.body,
          tags: request.tags,
        }),
      }),
    );
    expect(h.termCalls).toEqual([TEST_CONTEXT]);
    expect(h.scanCalls).toEqual([
      {
        ctx: TEST_CONTEXT,
        payload: { statement: request.statement, body: request.body, tags: request.tags },
      },
    ]);
  });

  it('blocks a claim that carries no lineage', async () => {
    const result = await build().gate.check(TEST_CONTEXT, gateRequest({ lineage: undefined }));

    expect(result).toEqual(ok({ pass: false, reason: 'lineage_unverifiable' }));
  });

  it('blocks a claim derived from private or restricted evidence', async () => {
    const privateNode = { ...SHARED_NODE, visibility: 'private' } as const;
    const restrictedNode = { ...SHARED_NODE, classification: 'restricted' } as const;

    const privateResult = await build().gate.check(
      TEST_CONTEXT,
      gateRequest({ lineage: { rootLineageIds: ['unit-1'], nodes: [privateNode, SOURCE_NODE] } }),
    );
    const restrictedResult = await build().gate.check(
      TEST_CONTEXT,
      gateRequest({
        lineage: { rootLineageIds: ['unit-1'], nodes: [restrictedNode, SOURCE_NODE] },
      }),
    );

    expect(privateResult).toEqual(ok({ pass: false, reason: 'lineage_private' }));
    expect(restrictedResult).toEqual(ok({ pass: false, reason: 'lineage_restricted' }));
  });

  it('blocks a claim the external scan or the sensitive terms flag', async () => {
    const scanned = await build({ scan: ok({ status: 'findings', count: 2 }) }).gate.check(
      TEST_CONTEXT,
      gateRequest(),
    );
    const termed = await build({ terms: ok(['Falcon']) }).gate.check(
      TEST_CONTEXT,
      gateRequest({ body: 'Project Falcon keeps rows for 30 days.' }),
    );

    expect(scanned).toEqual(ok({ pass: false, reason: 'secret_detected' }));
    expect(termed).toEqual(ok({ pass: false, reason: 'pii_detected' }));
  });

  it('blocks a claim that names a local path', async () => {
    const result = await build().gate.check(
      TEST_CONTEXT,
      gateRequest({ body: 'See /home/dev/projects/app/src/retention.ts for the job.' }),
    );

    expect(result).toEqual(ok({ pass: false, reason: 'path_not_generalized' }));
  });

  it('does not pass when the secret scan cannot run', async () => {
    const failed = await build({ scan: err(appError('unavailable', 'scanner down')) }).gate.check(
      TEST_CONTEXT,
      gateRequest(),
    );
    const thrown = await build({ scan: 'throw' }).gate.check(TEST_CONTEXT, gateRequest());

    expect(failed).toEqual(ok({ pass: false, reason: 'secret_scan_unavailable' }));
    expect(thrown).toEqual(ok({ pass: false, reason: 'secret_scan_unavailable' }));
  });

  it('does not pass for a machine actor', async () => {
    const result = await build({ human: false }).gate.check(TEST_CONTEXT, gateRequest());

    expect(result).toEqual(ok({ pass: false, reason: 'auto_promotion_forbidden' }));
  });

  it('does not pass for a target that is not a different shared brain', async () => {
    const personal = await build().gate.check(
      TEST_CONTEXT,
      gateRequest({ targetBrainId: 'personal' }),
    );
    const same = await build().gate.check(
      TEST_CONTEXT,
      gateRequest({ sourceBrainId: 'team:platform' }),
    );
    const unknown = await build().gate.check(
      TEST_CONTEXT,
      gateRequest({ targetBrainId: 'team:Not A Slug' }),
    );

    expect(personal).toEqual(ok({ pass: false, reason: 'invalid_target' }));
    expect(same).toEqual(ok({ pass: false, reason: 'invalid_target' }));
    expect(unknown).toEqual(ok({ pass: false, reason: 'invalid_target' }));
  });

  it('returns a sensitive terms failure unchanged and wraps a thrown one', async () => {
    const failure = appError('unavailable', 'the term list is unreadable');

    const failed = await build({ terms: err(failure) }).gate.check(TEST_CONTEXT, gateRequest());
    const thrown = await build({ terms: 'throw' }).gate.check(TEST_CONTEXT, gateRequest());

    expect(failed).toEqual(err(failure));
    expect(!thrown.ok && thrown.error.code).toBe('external_failed');
  });
});

describe('createFederationBridges', () => {
  it('builds the promotion gate port', () => {
    const h = build();
    const bridges = createFederationBridges({
      screening: {
        sensitiveTerms: () => Promise.resolve(ok([])),
        externalSecretScan: () => Promise.resolve(ok({ status: 'clean' })),
      },
      actors: { isHuman: () => true },
    });

    expect(bridges.promotionGate).toBeInstanceOf(FederationPromotionGate);
    expect(h.gate).toBeInstanceOf(FederationPromotionGate);
  });
});
