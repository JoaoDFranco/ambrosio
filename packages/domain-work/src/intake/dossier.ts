// SPDX-License-Identifier: Apache-2.0
// Intake dossier assembly, citation checks and content hashing.

import { appError, err, hashPayload, ok, type AppError, type Result } from '@ambrosio/kernel';
import type { IntakeDossier } from '@ambrosio/schemas';

import type { IntakeQuestion } from './questions';
import type { IntakeSource } from './sources';

export const DOSSIER_SCHEMA = 'ambrosio.intake-dossier@1' as const;

export type AssembleDossierInput = {
  readonly body: Omit<IntakeDossier, 'hash' | 'schema'>;
  readonly sources: readonly IntakeSource[];
  readonly questions: readonly Pick<IntakeQuestion, 'id' | 'status'>[];
};

export type CitationContext = {
  readonly sources: readonly IntakeSource[];
  readonly questions: readonly Pick<IntakeQuestion, 'id' | 'status'>[];
};

export function citationBaseRef(ref: string): string {
  const hashIndex = ref.indexOf('#');
  if (hashIndex === -1) {
    return ref;
  }
  return ref.slice(0, hashIndex);
}

export function resolvesCitation(ref: string, context: CitationContext): boolean {
  if (ref.startsWith('answer:')) {
    const questionId = ref.slice('answer:'.length);
    if (questionId.length === 0) {
      return false;
    }
    const question = context.questions.find((entry) => entry.id === questionId);
    return question?.status === 'answered';
  }
  const readSources = context.sources.filter((source) => source.status === 'read');
  for (const source of readSources) {
    if (ref === source.ref) {
      return true;
    }
    if (citationBaseRef(ref) === source.ref) {
      return true;
    }
  }
  return false;
}

function collectCitationLists(
  body: Omit<IntakeDossier, 'hash' | 'schema'>,
): readonly (readonly string[])[] {
  const lists: (readonly string[])[] = [];
  for (const fact of body.facts) {
    lists.push(fact.sources);
  }
  for (const value of Object.values(body.spec.sections)) {
    if (Array.isArray(value)) {
      for (const criterion of value) {
        lists.push(criterion.sources);
      }
    } else {
      lists.push(value.sources);
    }
  }
  for (const conflict of body.conflicts) {
    lists.push(conflict.between);
  }
  return lists;
}

export function validateDossierCitations(
  body: Omit<IntakeDossier, 'hash' | 'schema'>,
  context: CitationContext,
): Result<Omit<IntakeDossier, 'hash' | 'schema'>, AppError> {
  const uncited: string[] = [];
  for (const sources of collectCitationLists(body)) {
    if (sources.length === 0) {
      uncited.push('empty sources');
      continue;
    }
    for (const ref of sources) {
      if (!resolvesCitation(ref, context)) {
        uncited.push(ref);
      }
    }
  }
  if (uncited.length > 0) {
    return err(
      appError('validation_failed', 'dossier cites missing or unreadable sources', {
        uncited,
      }),
    );
  }
  return ok(body);
}

function sortSourcesInSpec(
  spec: Omit<IntakeDossier, 'hash' | 'schema'>['spec'],
): Omit<IntakeDossier, 'hash' | 'schema'>['spec'] {
  const sections: Omit<IntakeDossier, 'hash' | 'schema'>['spec']['sections'] = {};
  for (const [key, value] of Object.entries(spec.sections)) {
    if (Array.isArray(value)) {
      sections[key] = value.map((entry) => ({
        ...entry,
        sources: [...entry.sources].sort(),
      }));
    } else {
      sections[key] = {
        ...value,
        sources: [...value.sources].sort(),
      };
    }
  }
  return { ...spec, sections };
}

function normalizeForHash(body: Omit<IntakeDossier, 'hash'>): Omit<IntakeDossier, 'hash'> {
  const repos = Object.fromEntries(
    Object.entries(body.inputs.repos).sort(([left], [right]) => left.localeCompare(right)),
  );
  return {
    ...body,
    facts: body.facts.map((fact) => ({
      ...fact,
      sources: [...fact.sources].sort(),
    })),
    conflicts: body.conflicts.map((conflict) => ({
      ...conflict,
      between: [...conflict.between].sort(),
    })),
    spec: sortSourcesInSpec(body.spec),
    inputs: {
      ...body.inputs,
      repos,
    },
  };
}

export function computeDossierHash(dossier: IntakeDossier): string {
  const { hash, ...body } = dossier;
  void hash;
  return hashPayload(normalizeForHash(body));
}

export function assembleDossier(input: AssembleDossierInput): Result<IntakeDossier, AppError> {
  const context: CitationContext = {
    sources: input.sources,
    questions: input.questions,
  };
  const validated = validateDossierCitations(input.body, context);
  if (!validated.ok) {
    return validated;
  }
  const withoutHash: Omit<IntakeDossier, 'hash'> = {
    schema: DOSSIER_SCHEMA,
    ...validated.value,
  };
  const hash = hashPayload(normalizeForHash(withoutHash));
  return ok({ ...withoutHash, hash });
}
