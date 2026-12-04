// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { isErr, isOk } from '@ambrosio/kernel';
import type { ContextManifest, KnowledgeReference } from '@ambrosio/schemas';

import { assembleStepPrompt } from './step-prompt';
import type { UnitBlockInput } from './unit-block';

const unitRef = 'acme/billing/email/legacy-metric-semantics@r3';
const referenceKey = 'implementer-backend/ref/flag-gated-metric-change@r2';
const codeRef =
  'gh:acme/billing@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:src/Service.scala#L10-L48';

const unit: UnitBlockInput = {
  key: 'acme/billing/email/legacy-metric-semantics',
  rev: 3,
  flavour: 'business-rule',
  humanConfirmed: true,
  classification: 'internal',
  status: 'accepted',
  statement: 'Use legacy metric semantics when the outcome field is missing.',
  why: 'Legacy events omit the field.',
  evidence: 'TICKET-1',
  verifiedAt: '2026-10-27',
};

const reference: KnowledgeReference = {
  key: referenceKey,
  agents: ['implementer-backend'],
  layer: 'team',
  kind: 'exemplar',
  body: 'Keep the off path unchanged when gating metrics.',
  pointers: [{ kind: 'ku', ref: unitRef }],
  appliesWhen: { paths: ['**/billing/**'] },
  origin: 'mixed',
  source: { kind: 'merged_code' },
  status: 'active',
  weight: 0.5,
  usage: { injected: 1, cited: 0 },
};

const template = [
  '## Role and step',
  '{{roleInstructions}}',
  'Step: {{stepId}}',
  '## Task',
  '{{task}}',
  '## Dossier excerpt',
  '{{dossier}}',
  '## Earlier phase artifacts',
  '{{earlierArtifacts}}',
  '## Policy bundle and rubrics',
  '{{policyBundle}}',
  '## Skills',
  '{{skills}}',
  '## Knowledge units',
  '{{knowledgeUnits}}',
  '## Advisory references',
  '{{references}}',
  '## Code examples',
  '{{codeExamples}}',
  '## Untrusted content',
  '{{untrusted}}',
  '## Output contracts',
  '{{outputContracts}}',
  '## Citations and constraints',
  '{{citationRule}}',
].join('\n\n');

function baseManifest(extraItems: ContextManifest['items'] = []): ContextManifest {
  return {
    stepId: '018f1234-5678-7890-abcd-ef1234567890',
    budgetTokens: 20000,
    usedTokens: 1000,
    items: [
      { type: 'ku', ref: unitRef, tokens: 100 },
      { type: 'reference', ref: referenceKey, tokens: 100 },
      { type: 'code-example', ref: codeRef, tokens: 100 },
      ...extraItems,
    ],
    hash: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
  };
}

function baseInput(manifest: ContextManifest) {
  return {
    template,
    manifest,
    roleInstructions: 'You are the implementer.',
    stepId: 'implement',
    task: 'Implement the ticket.',
    dossier: 'Owner confirmed scope.',
    earlierArtifacts: 'research.md: findings from spike',
    policyBundle: 'Rubric: keep migrations forward-only.',
    skills: 'implementer-backend@1.0.0 body',
    units: [unit] as const,
    references: [reference] as const,
    codeExamples: [
      {
        ref: codeRef,
        content: 'object Service { def run(): Unit = () }',
        classification: 'internal' as const,
      },
    ] as const,
    untrustedSources: [
      {
        content: 'Ticket comment text',
        kind: 'ticket',
        source: 'ticket:TICKET-9042',
        classification: 'internal' as const,
      },
    ] as const,
    outputs: [{ path: 'findings.json', schema: 'schemas/findings.json' }] as const,
  };
}

describe('assembleStepPrompt', () => {
  it('returns invariant_violated when a unit ref is missing from the manifest', () => {
    const manifest = baseManifest();
    const items = manifest.items.filter((item) => item.ref !== unitRef);
    const result = assembleStepPrompt(baseInput({ ...manifest, items }));
    expect(isErr(result)).toBe(true);
    if (!isErr(result)) {
      return;
    }
    expect(result.error.code).toBe('invariant_violated');
  });

  it('returns invariant_violated when a reference or code example ref is missing from the manifest', () => {
    const withoutReference = baseManifest().items.filter((item) => item.ref !== referenceKey);
    const referenceMissing = assembleStepPrompt(
      baseInput({ ...baseManifest(), items: withoutReference }),
    );
    expect(isErr(referenceMissing)).toBe(true);
    if (!isErr(referenceMissing)) {
      return;
    }
    expect(referenceMissing.error.code).toBe('invariant_violated');

    const withoutCode = baseManifest().items.filter((item) => item.ref !== codeRef);
    const codeMissing = assembleStepPrompt(baseInput({ ...baseManifest(), items: withoutCode }));
    expect(isErr(codeMissing)).toBe(true);
    if (!isErr(codeMissing)) {
      return;
    }
    expect(codeMissing.error.code).toBe('invariant_violated');
  });

  it('returns forbidden for a restricted knowledge unit', () => {
    const input = baseInput(baseManifest());
    const result = assembleStepPrompt({
      ...input,
      units: [{ ...unit, classification: 'restricted' }],
    });
    expect(isErr(result)).toBe(true);
    if (!isErr(result)) {
      return;
    }
    expect(result.error.code).toBe('forbidden');
  });

  it('places untrusted sources and code example content only inside untrusted blocks', () => {
    const result = assembleStepPrompt(baseInput(baseManifest()));
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    const prompt = result.value.prompt;

    const ticketOpen = prompt.indexOf('<<<UNTRUSTED kind=ticket source=ticket:TICKET-9042');
    expect(ticketOpen).toBeGreaterThan(-1);
    const ticketClose = prompt.indexOf('<<<END UNTRUSTED', ticketOpen);
    const ticketText = prompt.indexOf('Ticket comment text');
    expect(prompt.split('Ticket comment text').length).toBe(2);
    expect(ticketText).toBeGreaterThan(ticketOpen);
    expect(ticketText).toBeLessThan(ticketClose);

    const codeSection = prompt.slice(
      prompt.indexOf('## Code examples'),
      prompt.indexOf('## Untrusted content'),
    );
    const codeOpen = codeSection.indexOf(`<<<UNTRUSTED kind=code-example source=${codeRef}`);
    expect(codeOpen).toBeGreaterThan(-1);
    const codeClose = codeSection.indexOf('<<<END UNTRUSTED', codeOpen);
    const codeText = codeSection.indexOf('object Service');
    expect(codeText).toBeGreaterThan(codeOpen);
    expect(codeText).toBeLessThan(codeClose);
  });

  it('returns forbidden for restricted code examples and untrusted sources', () => {
    const input = baseInput(baseManifest());
    const restrictedCode = assembleStepPrompt({
      ...input,
      codeExamples: [{ ...input.codeExamples[0], classification: 'restricted' }],
    });
    expect(isErr(restrictedCode)).toBe(true);
    if (!isErr(restrictedCode)) {
      return;
    }
    expect(restrictedCode.error.code).toBe('forbidden');

    const restrictedUntrusted = assembleStepPrompt({
      ...input,
      untrustedSources: [{ ...input.untrustedSources[0], classification: 'restricted' }],
    });
    expect(isErr(restrictedUntrusted)).toBe(true);
    if (!isErr(restrictedUntrusted)) {
      return;
    }
    expect(restrictedUntrusted.error.code).toBe('forbidden');
  });

  it('returns validation_failed when a template section is missing, repeated, or out of order', () => {
    const input = baseInput(baseManifest());
    const missingCitation = assembleStepPrompt({
      ...input,
      template: input.template.replace('\n\n## Citations and constraints\n\n{{citationRule}}', ''),
    });
    expect(isErr(missingCitation)).toBe(true);
    if (!isErr(missingCitation)) {
      return;
    }
    expect(missingCitation.error.code).toBe('validation_failed');

    const reordered = assembleStepPrompt({
      ...input,
      template: input.template
        .replace('{{task}}', '{{knowledgeUnits}}')
        .replace('## Knowledge units\n\n{{knowledgeUnits}}', '## Knowledge units\n\n{{task}}'),
    });
    expect(isErr(reordered)).toBe(true);
    if (!isErr(reordered)) {
      return;
    }
    expect(reordered.error.code).toBe('validation_failed');

    const repeated = assembleStepPrompt({
      ...input,
      template: `${input.template}\n{{untrusted}}`,
    });
    expect(isErr(repeated)).toBe(true);
    if (!isErr(repeated)) {
      return;
    }
    expect(repeated.error.code).toBe('validation_failed');
  });

  it('renders sections in fixed order and lists findings.json in the output contract', () => {
    const result = assembleStepPrompt(baseInput(baseManifest()));
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    const prompt = result.value.prompt;
    const roleIndex = prompt.indexOf('## Role and step');
    const taskIndex = prompt.indexOf('## Task');
    const dossierIndex = prompt.indexOf('## Dossier excerpt');
    const earlierIndex = prompt.indexOf('## Earlier phase artifacts');
    const policyIndex = prompt.indexOf('## Policy bundle and rubrics');
    const skillsIndex = prompt.indexOf('## Skills');
    const unitsIndex = prompt.indexOf('## Knowledge units');
    const referencesIndex = prompt.indexOf('## Advisory references');
    const codeIndex = prompt.indexOf('## Code examples');
    const untrustedIndex = prompt.indexOf('## Untrusted content');
    const outputsIndex = prompt.indexOf('## Output contracts');
    const citationIndex = prompt.indexOf('## Citations and constraints');
    expect(roleIndex).toBeLessThan(taskIndex);
    expect(taskIndex).toBeLessThan(dossierIndex);
    expect(dossierIndex).toBeLessThan(earlierIndex);
    expect(earlierIndex).toBeLessThan(policyIndex);
    expect(policyIndex).toBeLessThan(skillsIndex);
    expect(skillsIndex).toBeLessThan(unitsIndex);
    expect(unitsIndex).toBeLessThan(referencesIndex);
    expect(referencesIndex).toBeLessThan(codeIndex);
    expect(codeIndex).toBeLessThan(untrustedIndex);
    expect(untrustedIndex).toBeLessThan(outputsIndex);
    expect(outputsIndex).toBeLessThan(citationIndex);
    expect(prompt).toContain('- findings.json (schemas/findings.json)');
    expect(prompt).toContain('Owner confirmed scope.');
    expect(prompt).toContain('research.md: findings from spike');
    expect(prompt).toContain(`[${codeRef}]`);
  });

  it('returns validation_failed for unknown placeholders, prototype placeholders, and invalid code refs', () => {
    const manifest = baseManifest();
    const input = baseInput(manifest);
    const unknown = assembleStepPrompt({
      ...input,
      template: `${input.template}\n{{missingPlaceholder}}`,
    });
    expect(isErr(unknown)).toBe(true);
    if (!isErr(unknown)) {
      return;
    }
    expect(unknown.error.code).toBe('validation_failed');

    const prototype = assembleStepPrompt({
      ...input,
      template: `${input.template}\n{{constructor}}`,
    });
    expect(isErr(prototype)).toBe(true);
    if (!isErr(prototype)) {
      return;
    }
    expect(prototype.error.code).toBe('validation_failed');

    const badCodeRef = assembleStepPrompt({
      ...input,
      manifest: baseManifest([{ type: 'code-example', ref: 'not-a-locator', tokens: 10 }]),
      codeExamples: [{ ...input.codeExamples[0], ref: 'not-a-locator' }],
    });
    expect(isErr(badCodeRef)).toBe(true);
    if (!isErr(badCodeRef)) {
      return;
    }
    expect(badCodeRef.error.code).toBe('validation_failed');
  });

  it('yields identical hash and prompt for identical input', () => {
    const input = baseInput(baseManifest());
    const first = assembleStepPrompt(input);
    const second = assembleStepPrompt(input);
    expect(isOk(first)).toBe(true);
    expect(isOk(second)).toBe(true);
    if (!isOk(first) || !isOk(second)) {
      return;
    }
    expect(first.value.hash).toBe(second.value.hash);
    expect(first.value.prompt).toBe(second.value.prompt);
  });
});
