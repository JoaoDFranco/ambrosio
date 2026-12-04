// SPDX-License-Identifier: Apache-2.0
// Pure rules for knowledge-bag reference lifecycle and routing.

import { appError, assertNever, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import type { BagLayer } from '@ambrosio/schemas';
import {
  REFERENCE_KINDS,
  REFERENCE_ORIGINS,
  REFERENCE_SOURCE_KINDS,
  REFERENCE_STATUSES,
  type KnowledgeReference,
  type ReferenceKind,
  type ReferenceOrigin,
  type ReferencePointer,
  type ReferenceSourceKind,
  type ReferenceStatus,
} from '@ambrosio/schemas';

export type ReferenceLayer = BagLayer;

export type {
  ReferenceKind,
  ReferenceOrigin,
  ReferencePointer,
  ReferenceSourceKind,
  ReferenceStatus,
  KnowledgeReference,
};

export { REFERENCE_KINDS, REFERENCE_ORIGINS, REFERENCE_SOURCE_KINDS, REFERENCE_STATUSES };

export const DEFAULT_MAX_ACTIVE_PER_AGENT_LAYER = 150;

export const NORMATIVE_PATTERNS: readonly RegExp[] = [/\bmust\b/iu, /\bnever\b/iu];

export type CandidateRouteResult =
  | { readonly route: 'policy_proposal'; readonly riskClass: 'D' }
  | { readonly route: 'bag_reference' };

export type CreateReferenceInput = {
  readonly key: string;
  readonly agents: readonly string[];
  readonly layer: ReferenceLayer;
  readonly kind: ReferenceKind;
  readonly body: string;
  readonly pointers: readonly ReferencePointer[];
  readonly appliesWhen: KnowledgeReference['appliesWhen'];
  readonly origin: ReferenceOrigin;
  readonly source: KnowledgeReference['source'];
  /** A reviewed team-catalogue entry may start active, but only when the cap input is supplied. */
  readonly reviewedInTeamCatalogue?: boolean;
  readonly activeCap?: ActivationCapInput;
  readonly weight?: number;
  readonly usage?: KnowledgeReference['usage'];
  readonly lastVerifiedSha?: string;
  readonly mergedCodeRules?: {
    readonly prMerged: boolean;
    readonly authoredByMe: boolean;
  };
};

export type TransitionReferenceOptions = {
  readonly humanDecision?: boolean;
  readonly confirmedWordingAndScope?: boolean;
  readonly fromReviewedTeamCatalogueMerge?: boolean;
  readonly activeCap?: ActivationCapInput;
};

/** Active references used to check the cap for every agent that holds a reference. */
export type ActivationCapInput = {
  readonly references: readonly KnowledgeReference[];
  readonly maxActive?: number;
};

export type ActiveCapInput = {
  readonly agentKey: string;
  readonly layer: ReferenceLayer;
  readonly references: readonly KnowledgeReference[];
  readonly maxActive?: number;
};

export type RetirementProposal = {
  readonly riskClass: 'C';
  readonly referenceKey: string;
  readonly reason: 'active_cap';
};

const REVISION_SUFFIX = /@r([1-9][0-9]*)$/u;

export function parseReferenceRevision(key: string): number {
  const match = REVISION_SUFFIX.exec(key);
  if (match === null) {
    return 1;
  }
  const captured = match[1];
  if (captured === undefined) {
    return 1;
  }
  return Number.parseInt(captured, 10);
}

export function bumpReferenceRevision(key: string): string {
  const revision = parseReferenceRevision(key);
  return key.replace(REVISION_SUFFIX, `@r${revision + 1}`);
}

/** Stable identity of a reference: its key without the revision suffix. */
export function referenceIdentity(key: string): string {
  return key.replace(REVISION_SUFFIX, '');
}

/** Orders strings by UTF-16 code unit so results do not depend on the host locale. */
export function compareCodeUnits(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  return left > right ? 1 : 0;
}

type PublicReferenceSource = Extract<KnowledgeReference, { layer: 'public' }>['source'];

function isPublicSource(source: KnowledgeReference['source']): source is PublicReferenceSource {
  return source.kind !== 'merged_code';
}

function hasMergedShaPointer(pointers: readonly ReferencePointer[]): boolean {
  for (const pointer of pointers) {
    if (pointer.kind === 'pr' && pointer.mergedSha !== undefined && pointer.mergedSha.length > 0) {
      return true;
    }
  }
  return false;
}

function containsNormativeWording(text: string): boolean {
  for (const pattern of NORMATIVE_PATTERNS) {
    if (pattern.test(text)) {
      return true;
    }
  }
  return false;
}

/** Routes candidate text away from the bag when it reads like a hard rule. */
export function routeCandidate(text: string): CandidateRouteResult {
  if (containsNormativeWording(text)) {
    return { route: 'policy_proposal', riskClass: 'D' };
  }
  return { route: 'bag_reference' };
}

/** Imported references start as candidates except reviewed team-catalogue entries. */
export function importReferenceStatus(
  layer: ReferenceLayer,
  reviewedInTeamCatalogue: boolean,
): ReferenceStatus {
  if (layer === 'team' && reviewedInTeamCatalogue) {
    return 'active';
  }
  return 'candidate';
}

/** Team references may be hidden personally but only edited through the team catalogue. */
export function canEditThroughPersonalLayer(reference: KnowledgeReference): boolean {
  return reference.layer === 'personal';
}

/** Validates creation rules before a reference enters a bag. */
export function createReference(input: CreateReferenceInput): Result<KnowledgeReference, AppError> {
  if (input.kind === 'counter_example' && input.source.kind !== 'my_note') {
    return err(
      appError('validation_failed', 'counter_example references must come from my_note sources'),
    );
  }
  if (input.kind === 'exemplar' && input.source.kind === 'merged_code') {
    const rules = input.mergedCodeRules;
    if (rules === undefined) {
      return err(
        appError('validation_failed', 'merged_code exemplars require merge and authorship checks'),
      );
    }
    if (!rules.prMerged) {
      return err(
        appError('validation_failed', 'merged_code exemplars require a merged pull request'),
      );
    }
    if (rules.authoredByMe) {
      return err(
        appError(
          'validation_failed',
          'merged_code exemplars cannot come from my own pull requests',
        ),
      );
    }
    if (!hasMergedShaPointer(input.pointers)) {
      return err(
        appError('validation_failed', 'merged_code exemplars require a mergedSha pointer'),
      );
    }
  }

  const route = routeCandidate(input.body);
  if (route.route === 'policy_proposal') {
    return err(appError('validation_failed', 'normative wording belongs in policy, not the bag'));
  }

  const weight = input.weight ?? 0.5;
  if (!Number.isFinite(weight) || weight < 0 || weight > 1) {
    return err(appError('validation_failed', 'reference weight must be between 0 and 1'));
  }
  const status = importReferenceStatus(input.layer, input.reviewedInTeamCatalogue === true);
  if (status === 'active') {
    const cap = checkActivationCap(input.agents, input.layer, input.activeCap);
    if (!cap.ok) {
      return cap;
    }
  }
  const usage = input.usage ?? { injected: 0, cited: 0 };

  const base = {
    key: input.key,
    agents: [...input.agents],
    kind: input.kind,
    body: input.body,
    pointers: [...input.pointers],
    appliesWhen: input.appliesWhen,
    origin: input.origin,
    status,
    weight,
    usage,
    ...(input.lastVerifiedSha !== undefined ? { lastVerifiedSha: input.lastVerifiedSha } : {}),
  };

  if (input.layer === 'public') {
    if (!isPublicSource(input.source)) {
      return err(
        appError('validation_failed', 'merged_code references cannot live on the public layer'),
      );
    }
    return ok({ ...base, layer: 'public', source: input.source });
  }

  const reference: KnowledgeReference = {
    ...base,
    layer: input.layer,
    source: input.source,
  };
  return ok(reference);
}

/** Counts active references for one agent and layer against the configured cap. */
export function checkActiveCap(input: ActiveCapInput): Result<void, AppError> {
  const maxActive = input.maxActive ?? DEFAULT_MAX_ACTIVE_PER_AGENT_LAYER;
  let activeCount = 0;
  for (const reference of input.references) {
    if (reference.status !== 'active') {
      continue;
    }
    if (reference.layer !== input.layer) {
      continue;
    }
    if (!reference.agents.includes(input.agentKey)) {
      continue;
    }
    activeCount += 1;
  }
  if (activeCount >= maxActive) {
    return err(appError('budget_exceeded', 'active reference cap reached for agent and layer'));
  }
  return ok(undefined);
}

function checkActivationCap(
  agents: readonly string[],
  layer: ReferenceLayer,
  activeCap: ActivationCapInput | undefined,
): Result<void, AppError> {
  if (activeCap === undefined) {
    return err(
      appError('validation_failed', 'activating a reference requires the active references'),
    );
  }
  for (const agentKey of agents) {
    const cap = checkActiveCap({
      agentKey,
      layer,
      references: activeCap.references,
      ...(activeCap.maxActive !== undefined ? { maxActive: activeCap.maxActive } : {}),
    });
    if (!cap.ok) {
      return cap;
    }
  }
  return ok(undefined);
}

function allowsCandidateToActive(
  reference: KnowledgeReference,
  options: TransitionReferenceOptions,
): boolean {
  if (reference.layer === 'team' && options.fromReviewedTeamCatalogueMerge === true) {
    return true;
  }
  if (reference.origin === 'human' && reference.kind === 'note') {
    return options.confirmedWordingAndScope === true;
  }
  return options.humanDecision === true;
}

/** Applies allowed lifecycle transitions and bumps revision on success. */
export function transitionReference(
  reference: KnowledgeReference,
  nextStatus: ReferenceStatus,
  options: TransitionReferenceOptions = {},
): Result<KnowledgeReference, AppError> {
  const current = reference.status;
  switch (current) {
    case 'candidate': {
      if (nextStatus === 'retired') {
        return ok({ ...reference, status: 'retired', key: bumpReferenceRevision(reference.key) });
      }
      if (nextStatus === 'active') {
        if (!allowsCandidateToActive(reference, options)) {
          return err(
            appError(
              'invariant_violated',
              'activating a candidate requires an explicit human decision',
            ),
          );
        }
        const cap = checkActivationCap(reference.agents, reference.layer, options.activeCap);
        if (!cap.ok) {
          return cap;
        }
        return ok({ ...reference, status: 'active', key: bumpReferenceRevision(reference.key) });
      }
      break;
    }
    case 'active': {
      if (nextStatus === 'stale') {
        return ok({ ...reference, status: 'stale', key: bumpReferenceRevision(reference.key) });
      }
      if (nextStatus === 'retired') {
        return ok({ ...reference, status: 'retired', key: bumpReferenceRevision(reference.key) });
      }
      break;
    }
    case 'stale': {
      if (nextStatus === 'active') {
        if (options.humanDecision !== true) {
          return err(
            appError('invariant_violated', 're-verifying stale references requires human decision'),
          );
        }
        const cap = checkActivationCap(reference.agents, reference.layer, options.activeCap);
        if (!cap.ok) {
          return cap;
        }
        return ok({ ...reference, status: 'active', key: bumpReferenceRevision(reference.key) });
      }
      if (nextStatus === 'retired') {
        return ok({ ...reference, status: 'retired', key: bumpReferenceRevision(reference.key) });
      }
      break;
    }
    case 'retired':
      break;
    default:
      assertNever(current);
  }

  return err(appError('invariant_violated', 'reference status transition is not allowed'));
}

/** Proposes Class C retirements for the lowest-value active references; never retires directly. */
export function proposeRetirements(
  references: readonly KnowledgeReference[],
  agentKey: string,
  layer: ReferenceLayer,
  need: number,
): readonly RetirementProposal[] {
  if (need <= 0) {
    return [];
  }
  const active = references
    .filter(
      (reference) =>
        reference.status === 'active' &&
        reference.layer === layer &&
        reference.agents.includes(agentKey),
    )
    .slice()
    .sort((left, right) => {
      if (left.weight !== right.weight) {
        return left.weight - right.weight;
      }
      const leftRevision = parseReferenceRevision(left.key);
      const rightRevision = parseReferenceRevision(right.key);
      if (leftRevision !== rightRevision) {
        return leftRevision - rightRevision;
      }
      return compareCodeUnits(left.key, right.key);
    });

  return active.slice(0, need).map((reference) => ({
    riskClass: 'C',
    referenceKey: reference.key,
    reason: 'active_cap',
  }));
}
