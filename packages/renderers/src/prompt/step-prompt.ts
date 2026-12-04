// SPDX-License-Identifier: Apache-2.0
// Full step prompt assembly from template, manifest, and rendered context blocks.

import { appError, hashPayload, isErr, type Result, err, ok } from '@ambrosio/kernel';
import type {
  Classification,
  ContextItemType,
  ContextManifest,
  KnowledgeReference,
  OutputContract,
} from '@ambrosio/schemas';

import { renderReferenceBlock } from './reference-block';
import { renderUnitBlock, type UnitBlockInput } from './unit-block';
import { wrapUntrusted } from './untrusted';

const PLACEHOLDER_PATTERN = /\{\{([a-zA-Z][a-zA-Z0-9]*)\}\}/g;

const SECTION_PLACEHOLDER_ORDER = [
  'roleInstructions',
  'task',
  'dossier',
  'earlierArtifacts',
  'policyBundle',
  'skills',
  'knowledgeUnits',
  'references',
  'codeExamples',
  'untrusted',
  'outputContracts',
  'citationRule',
] as const;

const ALLOWED_PLACEHOLDERS = new Set<string>([...SECTION_PLACEHOLDER_ORDER, 'stepId']);

const CODE_EXAMPLE_REF_PATTERN = /^gh:[^/]+\/[^@]+@[0-9a-f]{7,40}:.+#L\d+-L\d+$/;

const CITATION_RULE = [
  'Cite every factual claim with a knowledge unit key (`key@rN`), an advisory reference key from the',
  'reference bag, or a logged tool call. Do not state claims you cannot support.',
  '',
  'Constraints:',
  '',
  '- Work only inside the assigned worktree. Do not write elsewhere on the machine.',
  '- Stop when the step budget or turn cap is reached.',
  '- External writes (pull requests, comments, tickets, messages, deployments) happen only through',
  '  Ambrosio after an approval token bound to the exact payload.',
].join('\n');

/** A code example cited by locator; its content is rendered as untrusted data. */
export type StepPromptCodeExample = {
  readonly ref: string;
  readonly content: string;
  readonly classification: Classification;
};

/** External content such as a ticket, diff or comment, always wrapped as untrusted data. */
export type StepPromptUntrustedSource = {
  readonly content: string;
  readonly kind: string;
  readonly source: string;
  readonly classification: Classification;
};

/** Everything needed to assemble one step prompt from its template. */
export type StepPromptInput = {
  readonly template: string;
  readonly manifest: ContextManifest;
  readonly roleInstructions: string;
  readonly stepId: string;
  readonly task: string;
  readonly dossier: string;
  readonly earlierArtifacts: string;
  readonly policyBundle: string;
  readonly skills: string;
  readonly units: readonly UnitBlockInput[];
  readonly references: readonly KnowledgeReference[];
  readonly codeExamples: readonly StepPromptCodeExample[];
  readonly untrustedSources: readonly StepPromptUntrustedSource[];
  readonly outputs: readonly OutputContract[];
};

/** The assembled prompt text and its payload hash. */
export type StepPrompt = {
  readonly prompt: string;
  readonly hash: string;
};

function manifestRefsByType(
  manifest: ContextManifest,
): ReadonlyMap<ContextItemType, ReadonlySet<string>> {
  const byType = new Map<ContextItemType, Set<string>>();
  for (const item of manifest.items) {
    let refs = byType.get(item.type);
    if (refs === undefined) {
      refs = new Set();
      byType.set(item.type, refs);
    }
    refs.add(item.ref);
  }
  return byType;
}

function assertManifestContains(
  manifest: ContextManifest,
  ref: string,
  itemType: ContextItemType,
  label: string,
): Result<void> {
  const refs = manifestRefsByType(manifest).get(itemType);
  if (refs === undefined || !refs.has(ref)) {
    return err(
      appError('invariant_violated', `${label} is missing from the context manifest`, { ref }),
    );
  }
  return ok(undefined);
}

function assertNotRestricted(classification: Classification, label: string): Result<void> {
  if (classification === 'restricted') {
    return err(appError('forbidden', `${label} is restricted and cannot appear in prompts`));
  }
  return ok(undefined);
}

function formatOutputContracts(outputs: readonly OutputContract[]): string {
  if (outputs.length === 0) {
    return '';
  }
  return outputs.map((contract) => `- ${contract.path} (${contract.schema})`).join('\n');
}

function formatCodeExamples(examples: readonly StepPromptCodeExample[]): string {
  if (examples.length === 0) {
    return '';
  }
  return examples
    .map((example) => {
      const wrapped = wrapUntrusted(example.content, {
        kind: 'code-example',
        source: example.ref,
      });
      return `[${example.ref}]\n${wrapped.text}`;
    })
    .join('\n\n');
}

function collectPlaceholders(template: string): readonly string[] {
  const names: string[] = [];
  for (const match of template.matchAll(PLACEHOLDER_PATTERN)) {
    const name = match[1];
    if (name !== undefined) {
      names.push(name);
    }
  }
  return names;
}

function validateTemplatePlaceholders(template: string): Result<void> {
  const names = collectPlaceholders(template);
  const unknown = names.filter((name) => !ALLOWED_PLACEHOLDERS.has(name));
  if (unknown.length > 0) {
    return err(
      appError('validation_failed', 'template placeholder is unknown or unfilled', {
        placeholders: unknown,
      }),
    );
  }

  for (const required of SECTION_PLACEHOLDER_ORDER) {
    const count = names.filter((name) => name === required).length;
    if (count !== 1) {
      return err(
        appError('validation_failed', 'template section placeholder must appear exactly once', {
          placeholder: required,
          count,
        }),
      );
    }
  }

  const stepIdCount = names.filter((name) => name === 'stepId').length;
  if (stepIdCount !== 1) {
    return err(
      appError('validation_failed', 'template stepId placeholder must appear exactly once', {
        count: stepIdCount,
      }),
    );
  }

  const sectionSequence = names.filter((name) =>
    (SECTION_PLACEHOLDER_ORDER as readonly string[]).includes(name),
  );
  for (let index = 0; index < SECTION_PLACEHOLDER_ORDER.length; index += 1) {
    const expected = SECTION_PLACEHOLDER_ORDER[index];
    const actual = sectionSequence[index];
    if (actual !== expected) {
      return err(
        appError('validation_failed', 'template section placeholders are out of order', {
          expected,
          actual,
        }),
      );
    }
  }

  return ok(undefined);
}

function substituteTemplate(
  template: string,
  values: Readonly<Record<string, string>>,
): Result<string> {
  const unknown = collectPlaceholders(template).filter((name) => !Object.hasOwn(values, name));
  if (unknown.length > 0) {
    return err(
      appError('validation_failed', 'template placeholder is unknown or unfilled', {
        placeholders: unknown,
      }),
    );
  }

  const prompt = template.replace(PLACEHOLDER_PATTERN, (_match, name: string) => {
    if (!Object.hasOwn(values, name)) {
      return '';
    }
    return values[name] ?? '';
  });
  return ok(prompt);
}

/**
 * Fills the step template with its sections in fixed order. Returns `forbidden` when any unit,
 * code example or untrusted source is restricted, `invariant_violated` when a rendered unit,
 * reference or code example is missing from the context manifest, and `validation_failed` for
 * template placeholder errors, invalid code-example locators or unrenderable blocks. Code
 * examples and untrusted sources appear only inside untrusted blocks. Equal input yields an
 * equal prompt and hash.
 */
export function assembleStepPrompt(input: StepPromptInput): Result<StepPrompt> {
  const templateValid = validateTemplatePlaceholders(input.template);
  if (isErr(templateValid)) {
    return templateValid;
  }

  for (const unit of input.units) {
    const restricted = assertNotRestricted(unit.classification, 'knowledge unit');
    if (isErr(restricted)) {
      return restricted;
    }
  }
  for (const example of input.codeExamples) {
    const restricted = assertNotRestricted(example.classification, 'code example');
    if (isErr(restricted)) {
      return restricted;
    }
    if (!CODE_EXAMPLE_REF_PATTERN.test(example.ref)) {
      return err(appError('validation_failed', 'code example ref has invalid locator form'));
    }
  }
  for (const source of input.untrustedSources) {
    const restricted = assertNotRestricted(source.classification, 'untrusted source');
    if (isErr(restricted)) {
      return restricted;
    }
  }

  const unitBlocks: string[] = [];
  for (const unit of input.units) {
    const rendered = renderUnitBlock(unit);
    if (isErr(rendered)) {
      return rendered;
    }
    const listed = assertManifestContains(
      input.manifest,
      rendered.value.ref,
      'ku',
      'knowledge unit',
    );
    if (isErr(listed)) {
      return listed;
    }
    unitBlocks.push(rendered.value.text);
  }

  const referenceRendered = renderReferenceBlock(input.references);
  if (isErr(referenceRendered)) {
    return referenceRendered;
  }
  for (const key of referenceRendered.value.keys) {
    const listed = assertManifestContains(input.manifest, key, 'reference', 'reference');
    if (isErr(listed)) {
      return listed;
    }
  }

  for (const example of input.codeExamples) {
    const listed = assertManifestContains(
      input.manifest,
      example.ref,
      'code-example',
      'code example',
    );
    if (isErr(listed)) {
      return listed;
    }
  }

  const wrappedUntrusted = input.untrustedSources.map(
    (source) => wrapUntrusted(source.content, { kind: source.kind, source: source.source }).text,
  );

  const values: Record<string, string> = Object.assign(
    Object.create(null) as Record<string, string>,
    {
      roleInstructions: input.roleInstructions,
      stepId: input.stepId,
      task: input.task,
      dossier: input.dossier,
      earlierArtifacts: input.earlierArtifacts,
      policyBundle: input.policyBundle,
      skills: input.skills,
      knowledgeUnits: unitBlocks.join('\n\n'),
      references: referenceRendered.value.text,
      codeExamples: formatCodeExamples(input.codeExamples),
      untrusted: wrappedUntrusted.join('\n\n'),
      outputContracts: formatOutputContracts(input.outputs),
      citationRule: CITATION_RULE,
    },
  );

  const substituted = substituteTemplate(input.template, values);
  if (isErr(substituted)) {
    return substituted;
  }

  const prompt = substituted.value;
  return ok({ prompt, hash: hashPayload(prompt) });
}
