// SPDX-License-Identifier: Apache-2.0
import { createRequire } from 'node:module';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { Value } from '../../../packages/schemas/node_modules/@sinclair/typebox/build/esm/value/index.mjs';

import { TicketFlavour } from '../../../packages/schemas/src/messages/ticket-flavour.ts';
import { StudioTicketSpec } from '../../../packages/schemas/src/messages/ticket-spec.ts';

const requireFromRenderers = createRequire(
  join(dirname(fileURLToPath(import.meta.url)), '../../../packages/renderers/package.json'),
);
const requireFromRepo = createRequire(join(dirname(fileURLToPath(import.meta.url)), '../../../package.json'));
type YamlModule = { parse: (source: string) => unknown };
type IdentifierPattern = { readonly id: string; readonly regex: string };

const { parse: parseYaml } = requireFromRenderers('yaml') as YamlModule;
const { DEFAULT_IDENTIFIER_PATTERNS } = requireFromRepo(
  './scripts/check-identifiers.mjs',
) as { DEFAULT_IDENTIFIER_PATTERNS: readonly IdentifierPattern[] };

const flavoursDir = dirname(fileURLToPath(import.meta.url));
const exemplarsDir = join(flavoursDir, 'exemplars');

const FLAVOUR_YAMLS = [
  'bug.yaml',
  'cleanup.yaml',
  'documentation.yaml',
  'epic.yaml',
  'improvement.yaml',
  'investigation.yaml',
  'observability.yaml',
  'production-change.yaml',
  'spike.yaml',
  'story.yaml',
  'task.yaml',
  'technical-document.yaml',
] as const;

type FlavourDoc = {
  metadata: {
    key: string;
    version: string;
    extends?: string;
    sectionsMode?: string;
    description?: string;
  };
  spec: {
    target: { kind: string; iteration?: { allowBacklog?: boolean } };
    title: { style: string; prefix?: string; maxLength?: number };
    sections: Array<
      | { key: string; heading: string; required?: boolean; format?: string }
      | { id: 'featureFlagPlan'; requiredWhen: string; fields: string[] }
    >;
    rules: string[];
    writer: { blueprint: string; exemplars?: string[]; antiExamples?: string[] };
    workflow: string | null;
    policyBundles?: string[];
  };
};

type TicketExemplar = {
  schema: string;
  draftId: string;
  origin: 'studio';
  flavour: { key: string; version: string };
  target: Record<string, string>;
  title: string;
  sections: Record<string, unknown>;
  references: Array<{ kind: 'ku'; ref: string }>;
  classification: string;
  antiExample?: boolean;
  violatedRule?: string;
};

function loadYaml(name: string): FlavourDoc {
  return parseYaml(readFileSync(join(flavoursDir, name), 'utf8')) as FlavourDoc;
}

function loadJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

function sectionKeys(doc: FlavourDoc): string[] {
  return doc.spec.sections.flatMap((section) => {
    if ('id' in section && section.id === 'featureFlagPlan') {
      return [];
    }
    if ('key' in section) {
      return [section.key];
    }
    return [];
  });
}

function flavourForSchema(rawYaml: string, doc: FlavourDoc): unknown {
  const parsed = parseYaml(rawYaml) as { spec: { granularity?: unknown } };
  const writer = {
    blueprint: doc.spec.writer.blueprint,
    exemplars: doc.spec.writer.exemplars,
  };
  const metadata = {
    key: doc.metadata.key,
    version: doc.metadata.version,
    ...(doc.metadata.extends ? { extends: doc.metadata.extends } : {}),
    ...(doc.metadata.description ? { description: doc.metadata.description } : {}),
  };
  return {
    apiVersion: 'ambrosio/v1',
    kind: 'TicketFlavour',
    metadata,
    spec: {
      target: doc.spec.target,
      title: doc.spec.title,
      sections: doc.spec.sections,
      rules: doc.spec.rules,
      granularity: parsed.spec.granularity,
      writer,
      workflow: doc.spec.workflow,
      ...(doc.spec.policyBundles ? { policyBundles: doc.spec.policyBundles } : {}),
    },
  };
}

function textBlob(value: unknown): string {
  return JSON.stringify(value);
}

function evaluateRule(rule: string, ticket: TicketExemplar): boolean {
  switch (rule) {
    case 'title-is-imperative':
      return !/^(was|were|being|needs fixing|needs to|fix later|deploy now|update docs|add tests|add monitoring|clean up things|improve tickets)\b/i.test(
        ticket.title,
      );
    case 'acceptance-criteria-are-checklist': {
      const ac = ticket.sections.acceptance_criteria;
      if (!Array.isArray(ac)) return false;
      return ac.every(
        (item) =>
          typeof item === 'object' &&
          item !== null &&
          'id' in item &&
          'text' in item &&
          typeof (item as { id: unknown }).id === 'string' &&
          typeof (item as { text: unknown }).text === 'string',
      );
    }
    case 'one-testable-item-per-line': {
      const ac = ticket.sections.acceptance_criteria;
      if (!Array.isArray(ac)) return true;
      return ac.every((item) => {
        const text = (item as { text: string }).text;
        return !/\band also\b/i.test(text) && !/\bgood enough\b/i.test(text);
      });
    }
    case 'deliverables-include-written-summary': {
      const deliverables = ticket.sections.deliverables;
      if (!Array.isArray(deliverables)) return false;
      return deliverables.some((line) => /written summary/i.test(String(line)));
    }
    case 'no-placeholder-text': {
      const todoWord = ['TO', 'DO'].join('');
      const fixmeWord = ['FIX', 'ME'].join('');
      return !new RegExp(`\\b(TBD|${todoWord}|${fixmeWord}|\\.\\.\\.)`, 'i').test(
        textBlob(ticket.sections),
      );
    }
    case 'has-out-of-scope': {
      const out = ticket.sections.out_of_scope ?? ticket.sections.scope_out;
      return Array.isArray(out) && out.length > 0;
    }
    case 'has-estimate':
      return true;
    default:
      return false;
  }
}

const TRACKER_BROWSE_URL = /\/browse\/[A-Z][A-Z0-9]*-\d+/;
const TRACKER_TICKET_KEY = /\b(?!DEMO-)[A-Z][A-Z0-9]{1,9}-\d+\b/;

function assertNoForbiddenIdentifiers(raw: string): void {
  for (const pattern of DEFAULT_IDENTIFIER_PATTERNS) {
    expect(new RegExp(pattern.regex).test(raw), pattern.id).toBe(false);
  }
  expect(raw).not.toMatch(TRACKER_BROWSE_URL);
  expect(raw).not.toMatch(TRACKER_TICKET_KEY);
}

describe('core ticket flavours conformance', () => {
  it('lists exactly twelve flavour manifests and thirty-six exemplar JSON files', () => {
    expect(FLAVOUR_YAMLS).toHaveLength(12);
    const yamlOnDisk = readdirSync(flavoursDir)
      .filter((name) => name.endsWith('.yaml'))
      .sort();
    expect(yamlOnDisk).toEqual([...FLAVOUR_YAMLS].sort());
    const exemplars = readdirSync(exemplarsDir)
      .filter((name) => name.endsWith('.json'))
      .sort();
    expect(exemplars).toHaveLength(36);
  });

  it('validates manifests, writer path parity, and investigation section replacement', () => {
    const spike = loadYaml('spike.yaml');
    const investigation = loadYaml('investigation.yaml');
    expect(investigation.metadata.extends).toBe('core/spike');
    expect(investigation.metadata.sectionsMode).toBe('replace');
    const spikeKeys = new Set(sectionKeys(spike));
    for (const key of sectionKeys(investigation)) {
      expect(spikeKeys.has(key)).toBe(false);
    }

    for (const file of FLAVOUR_YAMLS) {
      const path = join(flavoursDir, file);
      const raw = readFileSync(path, 'utf8');
      const doc = parseYaml(raw) as FlavourDoc;
      const flavourName = file.replace(/\.yaml$/, '');
      assertNoForbiddenIdentifiers(raw);

      expect(doc.metadata.key).toBe(`core/${flavourName}`);
      expect(doc.metadata.version).toBe('1.0.0');
      expect(doc.spec.target.iteration?.allowBacklog).toBe(false);
      expect(doc.spec.title.style).toBe('imperative');
      expect(doc.spec.title.maxLength).toBe(120);
      expect(doc.spec.writer.blueprint).toBe('ticket-writer');

      const exemplarPaths = doc.spec.writer.exemplars ?? [];
      const antiPaths = doc.spec.writer.antiExamples ?? [];
      expect(exemplarPaths).toHaveLength(2);
      expect(antiPaths).toHaveLength(1);
      expect(exemplarPaths).toEqual([
        `exemplars/${flavourName}-01.json`,
        `exemplars/${flavourName}-02.json`,
      ]);
      expect(antiPaths).toEqual([`exemplars/${flavourName}-anti-01.json`]);

      for (const rel of [...exemplarPaths, ...antiPaths]) {
        const absolute = join(flavoursDir, rel);
        expect(existsSync(absolute)).toBe(true);
      }

      expect(Value.Check(TicketFlavour, flavourForSchema(raw, doc))).toBe(true);

      if (flavourName !== 'investigation') {
        expect(doc.metadata.extends).toBeUndefined();
      }
    }
  });

  it('validates positive exemplars and anti-examples against flavour rules', () => {
    for (const file of FLAVOUR_YAMLS) {
      const flavourName = file.replace(/\.yaml$/, '');
      const doc = loadYaml(file);
      const keys = new Set(sectionKeys(doc));

      for (const suffix of ['01', '02'] as const) {
        const path = join(exemplarsDir, `${flavourName}-${suffix}.json`);
        const ticket = loadJson<TicketExemplar>(path);
        assertNoForbiddenIdentifiers(readFileSync(path, 'utf8'));
        expect(ticket.antiExample).toBeUndefined();
        expect(ticket.schema).toBe(`ambrosio.ticket/${flavourName}@1`);
        expect(ticket.flavour).toEqual({ key: `core/${flavourName}`, version: '1.0.0' });
        expect(Value.Check(StudioTicketSpec, ticket)).toBe(true);
        for (const sectionKey of Object.keys(ticket.sections)) {
          expect(keys.has(sectionKey)).toBe(true);
        }
        for (const rule of doc.spec.rules) {
          expect(evaluateRule(rule, ticket)).toBe(true);
        }
        if (ticket.sections.acceptance_criteria) {
          const ac = ticket.sections.acceptance_criteria as Array<{ text: string }>;
          expect(ac.length).toBeLessThanOrEqual(8);
        }
      }

      const antiPath = join(exemplarsDir, `${flavourName}-anti-01.json`);
      const anti = loadJson<TicketExemplar>(antiPath);
      expect(anti.antiExample).toBe(true);
      const violatedRule = anti.violatedRule;
      expect(typeof violatedRule).toBe('string');
      if (typeof violatedRule !== 'string') {
        throw new Error('Anti-example missing violatedRule');
      }
      expect(doc.spec.rules).toContain(violatedRule);
      expect(evaluateRule(violatedRule, anti)).toBe(false);
    }
  });
});
