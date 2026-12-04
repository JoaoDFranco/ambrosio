// SPDX-License-Identifier: Apache-2.0
// Entity alias merging: blocking plus trigram similarity group aliases into owner-reviewed merge
// proposals, accepted merges are recorded in an append-only ledger and an unmerge restores them.

import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import { appError, err, hashPayload, ok, toIso, type Result } from '@ambrosio/kernel';
import type { ProposalV2 } from '@ambrosio/schemas';

import type {
  AliasCandidate,
  EntityAliasRepository,
  EntityMergePayload,
} from './ports/decision-graph';
import { proposalKindForOp } from './proposals';
import type { ValidatedProposalPipeline } from './validated-proposal-pipeline';

export const ALIAS_TRIGRAM_THRESHOLD = 0.55;
const BLOCK_KEY_LENGTH = 4;
const ALIAS_LOOKUP_LIMIT = 100_000;

function normalise(alias: string): string {
  return alias
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** First four characters of the first alphanumeric token of the lower-cased alias. */
export function blockingKey(alias: string): string {
  const token = normalise(alias).split(' ')[0] ?? '';
  return token.slice(0, BLOCK_KEY_LENGTH);
}

function trigrams(alias: string): ReadonlySet<string> {
  const padded = `  ${normalise(alias)} `;
  const grams = new Set<string>();
  for (let index = 0; index + 3 <= padded.length; index += 1) {
    grams.add(padded.slice(index, index + 3));
  }
  return grams;
}

/** Jaccard similarity of the padded trigram sets of two aliases, from 0 to 1. */
export function trigramJaccard(left: string, right: string): number {
  const a = trigrams(left);
  const b = trigrams(right);
  if (a.size === 0 || b.size === 0) {
    return 0;
  }
  let shared = 0;
  for (const gram of a) {
    if (b.has(gram)) {
      shared += 1;
    }
  }
  return shared / (a.size + b.size - shared);
}

export type AliasGroup = readonly AliasCandidate[];

/** Groups candidates that share a block and are connected by similarity at or above the threshold. */
export function groupAliases(candidates: readonly AliasCandidate[]): readonly AliasGroup[] {
  const blocks = new Map<string, AliasCandidate[]>();
  for (const candidate of candidates) {
    const key = blockingKey(candidate.alias);
    if (key.length === 0) {
      continue;
    }
    const list = blocks.get(key) ?? [];
    list.push(candidate);
    blocks.set(key, list);
  }
  const groups: AliasCandidate[][] = [];
  for (const members of blocks.values()) {
    const parent = members.map((_, index) => index);
    const find = (index: number): number => {
      let root = index;
      while (parent[root] !== root) {
        root = parent[root] ?? root;
      }
      return root;
    };
    for (let i = 0; i < members.length; i += 1) {
      for (let j = i + 1; j < members.length; j += 1) {
        const left = members[i];
        const right = members[j];
        if (
          left !== undefined &&
          right !== undefined &&
          trigramJaccard(left.alias, right.alias) >= ALIAS_TRIGRAM_THRESHOLD
        ) {
          parent[find(i)] = find(j);
        }
      }
    }
    const byRoot = new Map<number, AliasCandidate[]>();
    members.forEach((member, index) => {
      const root = find(index);
      const list = byRoot.get(root) ?? [];
      list.push(member);
      byRoot.set(root, list);
    });
    for (const group of byRoot.values()) {
      if (new Set(group.map((member) => member.entityId)).size >= 2) {
        groups.push(group);
      }
    }
  }
  return groups
    .map((group) =>
      [...group].sort((a, b) => (a.aliasId < b.aliasId ? -1 : a.aliasId > b.aliasId ? 1 : 0)),
    )
    .sort((a, b) => ((a[0]?.aliasId ?? '') < (b[0]?.aliasId ?? '') ? -1 : 1));
}

function canonicalOf(group: AliasGroup): string {
  const best = [...group].sort(
    (a, b) =>
      b.evidenceCount - a.evidenceCount ||
      (a.entityId < b.entityId ? -1 : a.entityId > b.entityId ? 1 : 0),
  )[0];
  return best?.entityId ?? '';
}

export class EntityAliasMergeService {
  private readonly deps: AppDeps;
  private readonly ports: {
    readonly aliases: EntityAliasRepository;
    readonly pipeline: Pick<ValidatedProposalPipeline, 'stageDerivedInTx'>;
  };

  constructor(
    deps: AppDeps,
    ports: {
      readonly aliases: EntityAliasRepository;
      readonly pipeline: Pick<ValidatedProposalPipeline, 'stageDerivedInTx'>;
    },
  ) {
    this.deps = deps;
    this.ports = ports;
  }

  /** Stages one Class C merge proposal per group; nothing is merged here. */
  proposeMerges(
    ctx: UseCaseContext,
    input: { readonly limit: number },
  ): Promise<Result<{ proposals: number }>> {
    if (!Number.isInteger(input.limit) || input.limit < 1) {
      return Promise.resolve(
        err(appError('validation_failed', 'limit must be a positive integer')),
      );
    }
    return this.deps.uow.run(async (tx) => {
      const candidates = await this.ports.aliases.candidates(tx, ctx.workspaceId, input.limit);
      if (!candidates.ok) {
        return candidates;
      }
      let proposals = 0;
      for (const group of groupAliases(candidates.value)) {
        const aliasIds = group.map((member) => member.aliasId);
        const payload: EntityMergePayload = {
          canonicalEntityId: canonicalOf(group),
          aliasIds,
        };
        const originKey = `entity_merge:${aliasIds.join('+')}`;
        const proposal: ProposalV2 = {
          id: this.deps.ids.next(),
          workspaceId: ctx.workspaceId,
          kind: proposalKindForOp('MERGE'),
          op: 'MERGE',
          target: { unitId: null, unitKey: null },
          baseRev: 1,
          payload,
          payloadHash: hashPayload(payload),
          authorityClass: 'synthetic',
          validation: {
            schemaOk: false,
            citationSpansOk: false,
            classificationOk: false,
            scopeOk: false,
            flags: [],
          },
          riskClass: 'C',
          adaptationLocus: 'external-state',
          version: 1,
          supersedesProposalId: null,
          flags: [],
          originKeys: [originKey],
        };
        const staged = await this.ports.pipeline.stageDerivedInTx(tx, ctx, {
          proposal,
          originKey,
        });
        if (!staged.ok) {
          return staged;
        }
        if (staged.value.status === 'staged') {
          proposals += 1;
        }
      }
      return ok({ proposals });
    });
  }

  /** Snapshots every affected evidence link into the ledger, then applies the merge. */
  async applyAcceptedMerge(
    ctx: UseCaseContext,
    tx: Tx,
    payload: EntityMergePayload,
  ): Promise<Result<{ ledgerId: string }>> {
    if (payload.aliasIds.length === 0 || payload.canonicalEntityId.length === 0) {
      return err(appError('validation_failed', 'a merge needs a canonical entity and aliases'));
    }
    const links = await this.ports.aliases.evidenceLinks(tx, payload.aliasIds);
    if (!links.ok) {
      return links;
    }
    const candidates = await this.ports.aliases.candidates(tx, ctx.workspaceId, ALIAS_LOOKUP_LIMIT);
    if (!candidates.ok) {
      return candidates;
    }
    const entityByAlias = new Map(candidates.value.map((c) => [c.aliasId, c.entityId]));
    const priorEntities: { aliasId: string; entityId: string }[] = [];
    for (const aliasId of payload.aliasIds) {
      const entityId = entityByAlias.get(aliasId);
      if (entityId === undefined) {
        return err(appError('not_found', 'a merge alias does not exist', { aliasId }));
      }
      priorEntities.push({ aliasId, entityId });
    }
    const ledgerId = this.deps.ids.next();
    const applied = await this.ports.aliases.applyMerge(tx, {
      canonicalEntityId: payload.canonicalEntityId,
      aliasIds: payload.aliasIds,
      ledgerId,
      priorEntities,
      evidenceSnapshot: links.value,
      at: toIso(this.deps.clock.now()),
    });
    if (!applied.ok) {
      return applied;
    }
    return ok({ ledgerId });
  }

  /** Restores the aliases exactly as ledgered and creates no evidence rows. */
  unmergeEntity(ctx: UseCaseContext, ledgerId: string): Promise<Result<void>> {
    void ctx;
    return this.deps.uow.run(async (tx) => {
      const row = await this.ports.aliases.ledger(tx, ledgerId);
      if (!row.ok) {
        return row;
      }
      if (row.value === null) {
        return err(appError('not_found', 'the merge ledger entry does not exist'));
      }
      if (row.value.reversedAt !== null) {
        return err(appError('conflict', 'the merge was already reversed', { ledgerId }));
      }
      return this.ports.aliases.restore(tx, row.value, toIso(this.deps.clock.now()));
    });
  }
}
