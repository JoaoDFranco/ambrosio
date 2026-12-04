// SPDX-License-Identifier: Apache-2.0
// Ticket spec construction, section filtering and confirmed versioning.

import {
  appError,
  err,
  hashPayload,
  ok,
  type AppError,
  type Clock,
  type Iso8601,
  type Result,
  toIso,
} from '@ambrosio/kernel';
import {
  TicketSpec,
  validate,
  type Classification,
  type ImportedSectionSource,
  type TicketSpec as TicketSpecType,
} from '@ambrosio/schemas';

import type { ResolvedFlavour } from './extend';
import { sectionKey } from './flavour';

export type { Clock };

export type StudioDraftSectionValue =
  string | readonly string[] | readonly AcceptanceCriterionDraft[];

export type AcceptanceCriterionDraft = {
  readonly id?: string;
  readonly text: string;
  readonly sources?: readonly string[];
};

export type StudioTicketDraftInput = {
  readonly origin: 'studio';
  readonly draftId: string;
  readonly target: {
    readonly provider: string;
    readonly container: string;
    readonly kind: string;
    readonly parentKey?: string;
    readonly boardId?: string;
    readonly iterationId?: string;
  };
  readonly title: string;
  readonly sections: Readonly<Record<string, StudioDraftSectionValue>>;
  readonly references: ReadonlyArray<{ readonly kind: 'ku'; readonly ref: string }>;
  readonly classification: Classification;
};

export type ImportedSectionDraft = {
  readonly value: StudioDraftSectionValue;
  readonly sources: readonly ImportedSectionSource[];
};

export type ImportedTicketDraftInput = {
  readonly origin: 'imported';
  readonly source: { readonly issue: string; readonly snapshot: string };
  readonly target: StudioTicketDraftInput['target'];
  readonly title: string;
  readonly sections: Readonly<Record<string, ImportedSectionDraft>>;
  readonly references: StudioTicketDraftInput['references'];
  readonly classification: Classification;
};

export type TicketDraftInput = StudioTicketDraftInput | ImportedTicketDraftInput;

export type SpecVersion = {
  readonly version: number;
  readonly contentHash: string;
  readonly confirmedAt?: Iso8601;
  readonly confirmedBy?: string;
  readonly spec: TicketSpecType;
};

/** Builds an agent-consumable ticket spec from a resolved flavour and draft content. */
export function buildTicketSpec(
  resolved: ResolvedFlavour,
  draft: TicketDraftInput,
): Result<TicketSpecType, AppError> {
  const allowed = new Set(resolved.spec.sections.map((section) => sectionKey(section)));
  for (const key of Object.keys(draft.sections)) {
    if (!allowed.has(key)) {
      return err(appError('validation_failed', `unknown section key ${key}`));
    }
  }
  const orderedSections = buildSections(resolved, draft);
  if (!orderedSections.ok) {
    return orderedSections;
  }
  const schema = ticketSchemaId(resolved.key);
  const shared = {
    schema,
    flavour: { key: resolved.key, version: resolved.version },
    target: draft.target,
    title: draft.title,
    references: [...draft.references],
    classification: draft.classification,
    sections: orderedSections.value,
  };
  if (draft.origin === 'studio') {
    const spec = {
      ...shared,
      origin: 'studio' as const,
      draftId: draft.draftId,
    };
    return validate(TicketSpec, spec);
  }
  const spec = {
    ...shared,
    origin: 'imported' as const,
    source: { ...draft.source },
  };
  return validate(TicketSpec, spec);
}

/** Creates the next spec version with a content hash of the ticket body. */
export function newSpecVersion(
  previous: SpecVersion | undefined,
  next: TicketSpecType,
): SpecVersion {
  const version = previous === undefined ? 1 : previous.version + 1;
  return {
    version,
    contentHash: hashPayload(next),
    spec: next,
  };
}

/** Records confirmation metadata on a spec version. */
export function confirmSpecVersion(entry: SpecVersion, actor: string, clock: Clock): SpecVersion {
  return {
    ...entry,
    confirmedAt: toIso(clock.now()),
    confirmedBy: actor,
  };
}

/** Requires the latest spec version to be confirmed before agent use. */
export function requireConfirmed(entry: SpecVersion): Result<SpecVersion, AppError> {
  if (entry.confirmedAt === undefined || entry.confirmedBy === undefined) {
    return err(appError('precondition_failed', 'spec version is not confirmed'));
  }
  return ok(entry);
}

function ticketSchemaId(flavourKey: string): string {
  if (flavourKey.startsWith('core/')) {
    return `ambrosio.ticket/${flavourKey.slice('core/'.length)}@1`;
  }
  const slug = flavourKey.replace('/', '-');
  return `ambrosio.ticket/${slug}@1`;
}

function buildSections(
  resolved: ResolvedFlavour,
  draft: TicketDraftInput,
): Result<Record<string, unknown>, AppError> {
  const built: Record<string, unknown> = {};
  for (const section of resolved.spec.sections) {
    const key = sectionKey(section);
    if (draft.origin === 'studio') {
      if (!(key in draft.sections)) {
        if (isRequiredSection(section)) {
          return err(appError('validation_failed', `missing required section ${key}`));
        }
        continue;
      }
      const valueResult = normaliseSectionValue(key, draft.sections[key]);
      if (!valueResult.ok) {
        return valueResult;
      }
      const value = valueResult.value;
      if (isEmptySectionValue(value)) {
        if (isRequiredSection(section)) {
          return err(appError('validation_failed', `required section ${key} is empty`));
        }
        continue;
      }
      built[key] = value;
      continue;
    }
    if (!(key in draft.sections)) {
      if (isRequiredSection(section)) {
        return err(appError('validation_failed', `missing required section ${key}`));
      }
      continue;
    }
    const importedSection = draft.sections[key];
    if (importedSection === undefined) {
      if (isRequiredSection(section)) {
        return err(appError('validation_failed', `missing required section ${key}`));
      }
      continue;
    }
    const valueResult = normaliseSectionValue(key, importedSection.value);
    if (!valueResult.ok) {
      return valueResult;
    }
    const value = valueResult.value;
    if (isEmptySectionValue(value)) {
      if (isRequiredSection(section)) {
        return err(appError('validation_failed', `required section ${key} is empty`));
      }
      continue;
    }
    built[key] = { value, sources: [...importedSection.sources] };
  }
  return ok(built);
}

function isRequiredSection(section: ResolvedFlavour['spec']['sections'][number]): boolean {
  if ('required' in section) {
    return section.required;
  }
  return false;
}

function normaliseSectionValue(
  key: string,
  value: StudioDraftSectionValue | undefined,
): Result<unknown, AppError> {
  if (value === undefined) {
    return ok(undefined);
  }
  if (key === 'acceptance_criteria' && Array.isArray(value)) {
    return normaliseAcceptanceCriteria(value);
  }
  return ok(value);
}

function normaliseAcceptanceCriteria(
  value: readonly (string | AcceptanceCriterionDraft)[],
): Result<Array<{ id: string; text: string; sources?: readonly string[] }>, AppError> {
  const built: Array<{ id: string; text: string; sources?: readonly string[] }> = [];
  const seenIds = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    const item = value[index];
    let text: string;
    let sources: readonly string[] | undefined;
    if (typeof item === 'string') {
      text = item;
    } else if (typeof item === 'object' && item !== null && 'text' in item) {
      text = item.text;
      sources = item.sources;
    } else {
      return err(appError('validation_failed', 'invalid acceptance criterion entry'));
    }
    if (text.trim().length === 0) {
      return err(appError('validation_failed', 'acceptance criterion text must not be blank'));
    }
    const id = `ac${index + 1}`;
    if (seenIds.has(id)) {
      return err(appError('validation_failed', `duplicate acceptance criterion id ${id}`));
    }
    seenIds.add(id);
    built.push(
      sources !== undefined && sources.length > 0
        ? { id, text, sources: [...sources] }
        : { id, text },
    );
  }
  return ok(built);
}

function isEmptySectionValue(value: unknown): boolean {
  if (value === undefined || value === null) {
    return true;
  }
  if (typeof value === 'string') {
    return value.trim().length === 0;
  }
  if (Array.isArray(value)) {
    return value.length === 0;
  }
  return false;
}
