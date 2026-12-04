// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';
import { isErr, isOk } from '@ambrosio/kernel';
import { parse as parseYaml } from 'yaml';

import type { TicketFlavour, TicketSpec } from '@ambrosio/schemas';

import {
  DEFAULT_FEATURE_FLAG_PLAN_HEADING,
  renderTicketMarkdown,
  TRACEABILITY_FOOTER_DEFAULT,
  type TicketMarkdownOptions,
} from './ticket-markdown';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
const spikeFlavourPath = join(repoRoot, 'packs/core/flavours/spike.yaml');

function loadSpikeFlavour(): TicketFlavour {
  const parsed = parseYaml(readFileSync(spikeFlavourPath, 'utf8')) as {
    apiVersion: 'ambrosio/v1';
    kind: 'TicketFlavour';
    metadata: TicketFlavour['metadata'];
    spec: Omit<TicketFlavour['spec'], 'writer'> & {
      writer: TicketFlavour['spec']['writer'] & { antiExamples?: string[] };
    };
  };
  const writer = {
    blueprint: parsed.spec.writer.blueprint,
    exemplars: parsed.spec.writer.exemplars,
  };
  return {
    apiVersion: parsed.apiVersion,
    kind: parsed.kind,
    metadata: parsed.metadata,
    spec: {
      target: parsed.spec.target,
      title: parsed.spec.title,
      sections: parsed.spec.sections,
      rules: parsed.spec.rules,
      granularity: parsed.spec.granularity,
      writer,
      workflow: parsed.spec.workflow,
    },
  };
}

const spikeFlavour = loadSpikeFlavour();

const spikeSpec = {
  schema: 'ambrosio.ticket/spike@1',
  draftId: '018f1234-5678-7890-abcd-ef1234567890',
  origin: 'studio' as const,
  flavour: { key: 'core/spike', version: '1.0.0' },
  target: {
    provider: 'local_md',
    container: 'DEMO',
    kind: 'Spike',
  },
  title: 'Validate exemplar loading from core packs',
  sections: {
    goal: 'Decide how Ticket Studio loads exemplar JSON from packs.',
    background: 'Ticket Studio needs few-shot guidance without bundling large prompts.',
    investigation_areas: ['Pack discovery order', 'Path resolution relative to manifest'],
    deliverables: [
      'Written summary of recommended loading approach.',
      'Follow-up implementation tasks with sizes.',
    ],
    acceptance_criteria: [
      {
        id: 'ac1',
        text: 'Recommendation lists risks and a fallback path.',
      },
    ],
    references: [] as string[],
    timebox: '2 days',
  },
  references: [{ kind: 'ku' as const, ref: 'ticket-writing@r1' }],
  classification: 'internal' as const,
};

const featureFlagFlavour: TicketFlavour = {
  apiVersion: 'ambrosio/v1',
  kind: 'TicketFlavour',
  metadata: { key: 'test/task', version: '1.0.0' },
  spec: {
    target: { kind: 'Task' },
    title: { style: 'imperative' },
    sections: [
      { key: 'goal', heading: 'Goal', required: true, format: 'paragraph' },
      {
        id: 'featureFlagPlan',
        requiredWhen: 'always',
        fields: ['flagName', 'type', 'scope'],
      },
    ],
    rules: [],
    writer: { blueprint: 'ticket-writer' },
    workflow: null,
  },
};

describe('renderTicketMarkdown', () => {
  it('renders spike sections in flavour order and omits the empty optional References section', () => {
    const result = renderTicketMarkdown(spikeSpec, spikeFlavour);
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    const markdown = result.value;
    expect(markdown.startsWith('# [Spike] Validate exemplar loading from core packs\n')).toBe(true);
    const headings = [...markdown.matchAll(/^## (.+)$/gm)].map((match) => match[1]);
    expect(headings).toEqual([
      'Goal',
      'Background',
      'Investigation areas',
      'Deliverables',
      'Acceptance criteria',
      'Timebox',
    ]);
    expect(markdown).toContain('- Pack discovery order');
    expect(markdown).toContain('- [ ] Recommendation lists risks and a fallback path.');
    expect(markdown).not.toContain('## References');
    expect(markdown.endsWith('\n')).toBe(true);
    expect(markdown.includes('\r')).toBe(false);
  });

  it('renders non-empty references as markdown links and structured feature flag fields in order', () => {
    const withLinks = renderTicketMarkdown(
      {
        ...spikeSpec,
        sections: {
          ...spikeSpec.sections,
          references: ['https://example.com/docs', '6.3.1'],
        },
      },
      spikeFlavour,
    );
    expect(isOk(withLinks)).toBe(true);
    if (isOk(withLinks)) {
      expect(withLinks.value).toContain('## References');
      expect(withLinks.value).toContain('- [https://example.com/docs](https://example.com/docs)');
      expect(withLinks.value).toContain('- 6\\.3.1');
    }

    const flagSpec = {
      ...spikeSpec,
      sections: {
        goal: 'Enable the new behaviour behind a flag.',
        featureFlagPlan: {
          flagName: 'my-flag',
          type: 'boolean',
          scope: 'project',
        },
      },
    };
    const flagResult = renderTicketMarkdown(flagSpec as unknown as TicketSpec, featureFlagFlavour);
    expect(isOk(flagResult)).toBe(true);
    if (isOk(flagResult)) {
      expect(flagResult.value).toContain(`## ${DEFAULT_FEATURE_FLAG_PLAN_HEADING}`);
      expect(flagResult.value).toContain('- flagName: my-flag');
      expect(flagResult.value).toContain('- type: boolean');
      expect(flagResult.value).toContain('- scope: project');
    }
  });

  it('returns validation_failed when a required acceptance_criteria section is missing', () => {
    const sections = Object.fromEntries(
      Object.entries(spikeSpec.sections).filter(([key]) => key !== 'acceptance_criteria'),
    );
    const result = renderTicketMarkdown({ ...spikeSpec, sections }, spikeFlavour);
    expect(isErr(result)).toBe(true);
    if (isErr(result)) {
      expect(result.error.code).toBe('validation_failed');
      expect(result.error.details?.['section']).toBe('acceptance_criteria');
    }
  });

  it('returns validation_failed when a section value does not match its format', () => {
    const result = renderTicketMarkdown(
      {
        ...spikeSpec,
        sections: {
          ...spikeSpec.sections,
          investigation_areas: 'not-an-array',
        },
      },
      spikeFlavour,
    );
    expect(isErr(result)).toBe(true);
    if (isErr(result)) {
      expect(result.error.details?.['section']).toBe('investigation_areas');
      expect(result.error.details?.['format']).toBe('bullets');
    }
  });

  it('renders the traceability footer only when requested and avoids duplicating the spike prefix', () => {
    expect(TRACEABILITY_FOOTER_DEFAULT).toBe(false);
    const withoutFooter = renderTicketMarkdown(spikeSpec, spikeFlavour);
    expect(isOk(withoutFooter)).toBe(true);
    if (isOk(withoutFooter)) {
      expect(withoutFooter.value).not.toContain('Drafted with Ambrosio');
    }

    const prefixed = {
      ...spikeSpec,
      title: '[Spike] Already prefixed title',
    };
    const withFooter = renderTicketMarkdown(prefixed, spikeFlavour, {
      traceabilityFooter: { owner: 'Alex Example' },
    } satisfies TicketMarkdownOptions);
    expect(isOk(withFooter)).toBe(true);
    if (isOk(withFooter)) {
      expect(withFooter.value).toContain('Drafted with Ambrosio, reviewed by Alex Example');
      expect(withFooter.value).not.toContain('[Spike] [Spike]');
      expect(withFooter.value.indexOf('Drafted with Ambrosio')).toBeGreaterThan(
        withFooter.value.indexOf('## Timebox'),
      );
    }
  });

  it('escapes injection across paragraph, list, checklist, link, title, and footer fields', () => {
    const paragraph = renderTicketMarkdown(
      {
        ...spikeSpec,
        sections: { ...spikeSpec.sections, goal: '## Not a heading' },
      },
      spikeFlavour,
    );
    expect(isOk(paragraph)).toBe(true);
    if (isOk(paragraph)) {
      expect(paragraph.value).toContain('\\## Not a heading');
      expect(paragraph.value).not.toMatch(/^## Not a heading/m);
    }

    const bullet = renderTicketMarkdown(
      {
        ...spikeSpec,
        sections: {
          ...spikeSpec.sections,
          investigation_areas: ['safe', 'a\n## Injected'],
        },
      },
      spikeFlavour,
    );
    expect(isOk(bullet)).toBe(true);
    if (isOk(bullet)) {
      expect(bullet.value).toContain('- a\n  \\## Injected');
    }

    const checklist = renderTicketMarkdown(
      {
        ...spikeSpec,
        sections: {
          ...spikeSpec.sections,
          acceptance_criteria: [{ id: 'ac1', text: 'ok\n- [ ] forged' }],
        },
      },
      spikeFlavour,
    );
    expect(isOk(checklist)).toBe(true);
    if (isOk(checklist)) {
      expect(checklist.value).toContain('- [ ] ok\n  \\- [ ] forged');
    }

    const title = renderTicketMarkdown({ ...spikeSpec, title: 'Line one\n## Evil' }, spikeFlavour);
    expect(isErr(title)).toBe(true);

    const footer = renderTicketMarkdown(spikeSpec, spikeFlavour, {
      traceabilityFooter: { owner: 'Owner\n## Evil' },
    });
    expect(isErr(footer)).toBe(true);

    const indented = renderTicketMarkdown(
      {
        ...spikeSpec,
        sections: { ...spikeSpec.sections, goal: '   ## Indented heading' },
      },
      spikeFlavour,
    );
    expect(isOk(indented)).toBe(true);
    if (isOk(indented)) {
      expect(indented.value).toContain('   \\## Indented heading');
    }
  });

  it('renders a multi-line URL reference as escaped text that cannot open a heading', () => {
    const result = renderTicketMarkdown(
      {
        ...spikeSpec,
        sections: { ...spikeSpec.sections, references: ['https://a\n## Evil'] },
      },
      spikeFlavour,
    );
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    expect(result.value).not.toMatch(/^ {0,3}## Evil/m);
    expect(result.value).toContain('- https://a\n  \\## Evil');
    expect(result.value).not.toContain('](');
  });

  it('keeps later section headings when a section body opens a raw HTML block', () => {
    const result = renderTicketMarkdown(
      {
        ...spikeSpec,
        sections: { ...spikeSpec.sections, goal: '<!--', background: '<script>' },
      },
      spikeFlavour,
    );
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    expect(result.value).toContain('## Goal\n\n\\<!--');
    expect(result.value).toContain('## Background\n\n\\<script>');
  });

  it('renders a labelled links entry as a link with that label', () => {
    const result = renderTicketMarkdown(
      {
        ...spikeSpec,
        sections: {
          ...spikeSpec.sections,
          references: ['Python SDK [beta] <https://example.com/sdk>', 'mailto:team@example.com'],
        },
      },
      spikeFlavour,
    );
    expect(isOk(result)).toBe(true);
    if (isOk(result)) {
      expect(result.value).toContain('- [Python SDK \\[beta\\]](https://example.com/sdk)');
      expect(result.value).toContain('- [mailto:team@example.com](mailto:team@example.com)');
    }
  });

  it('escapes underscore rules, parenthesised ordered markers and task markers in item text', () => {
    const result = renderTicketMarkdown(
      {
        ...spikeSpec,
        sections: {
          ...spikeSpec.sections,
          goal: 'Intro\n___\n1) forged',
          investigation_areas: ['[ ] forged task', '[x] forged done'],
        },
      },
      spikeFlavour,
    );
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    expect(result.value).toContain('Intro\n\\___\n1\\) forged');
    expect(result.value).toContain('- \\[ ] forged task');
    expect(result.value).toContain('- \\[x] forged done');
  });

  it('separates blocks with exactly one blank line and leaves no whitespace-only lines', () => {
    const result = renderTicketMarkdown(
      {
        ...spikeSpec,
        sections: {
          ...spikeSpec.sections,
          goal: '\n\nText',
          investigation_areas: ['a\n\nb'],
        },
      },
      spikeFlavour,
    );
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    expect(result.value).toContain('## Goal\n\nText\n');
    expect(result.value).toContain('- a\n\n  b');
    expect(result.value).not.toContain('\n\n\n');
    expect(result.value).not.toMatch(/^[ \t]+$/m);
  });

  it('produces byte-identical output when the same spec is rendered twice', () => {
    const first = renderTicketMarkdown(spikeSpec, spikeFlavour);
    const second = renderTicketMarkdown(spikeSpec, spikeFlavour);
    expect(isOk(first)).toBe(true);
    expect(isOk(second)).toBe(true);
    if (!isOk(first) || !isOk(second)) {
      return;
    }
    expect(second.value).toBe(first.value);
    expect(first.value).not.toContain('\n\n\n');
  });
});
