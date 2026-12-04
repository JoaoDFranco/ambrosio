// SPDX-License-Identifier: Apache-2.0
import { createRequire } from 'node:module';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { OrgRoleCatalogueSchema, UnitFlavourV2Schema } from '../../../packages/schemas/src/v2/flavour-v2.ts';
import { flavourRule } from '../../../packages/domain-knowledge/src/flavour-v2-rules.ts';
import { validate } from '../../../packages/schemas/src/validate.ts';

const requireFromRenderers = createRequire(
  join(dirname(fileURLToPath(import.meta.url)), '../../../packages/renderers/package.json'),
);
type YamlModule = { parse: (source: string) => unknown };

const { parse: parseYaml } = requireFromRenderers('yaml') as YamlModule;

const DIR = dirname(fileURLToPath(import.meta.url));
const FILES = readdirSync(DIR)
  .filter((name) => name.endsWith('.yaml'))
  .sort();

function load(name: string): unknown {
  return parseYaml(readFileSync(join(DIR, name), 'utf8'));
}

const FLAVOUR_FILES = FILES.filter((name) => name !== 'org-brain-roles.yaml');

describe('core knowledge unit flavour files', () => {
  it('ships the four new flavour files and the role catalogue', () => {
    for (const name of [
      'scope-description.yaml',
      'data-asset.yaml',
      'runbook.yaml',
      'org-brain-roles.yaml',
    ]) {
      expect(FILES).toContain(name);
    }
  });

  it.each(FLAVOUR_FILES)('%s validates against the v2 flavour schema without authority', (name) => {
    const data = load(name);
    const result = validate(UnitFlavourV2Schema, data);
    expect(result.ok).toBe(true);
    expect(data).not.toHaveProperty('authority');
  });

  it.each(FLAVOUR_FILES)('%s matches the v2 flavour table row', (name) => {
    const stem = name.replace(/\.yaml$/, '');
    const data = load(name) as {
      verificationMode: string;
      ordering: string;
      timePrecisionRule: string;
      outcomeContractRequired: boolean;
    };
    const rule = flavourRule(`core/${stem}`);
    expect(rule.ok).toBe(true);
    if (rule.ok) {
      expect(data.verificationMode).toBe(rule.value.mode);
      expect(data.ordering).toBe(rule.value.ordering);
      expect(data.timePrecisionRule).toBe(rule.value.precision);
      expect(data.outcomeContractRequired).toBe(rule.value.outcome);
    }
  });

  it.each(FLAVOUR_FILES)('%s key matches its file name', (name) => {
    const data = load(name) as { key: string };
    expect(data.key).toBe(`core/${name.replace(/\.yaml$/, '')}`);
  });

  it('declares the outcome contract in every outcome flavour', () => {
    for (const name of FLAVOUR_FILES) {
      const data = load(name) as {
        verificationMode: string;
        outcomeContractRequired: boolean;
        schema: { properties: Record<string, unknown> };
      };
      expect(data.outcomeContractRequired).toBe(data.verificationMode === 'outcome');
      if (data.outcomeContractRequired) {
        for (const field of ['preconditions', 'expectedObservation', 'failureCondition']) {
          expect(data.schema.properties).toHaveProperty(field);
        }
      }
    }
  });

  it('requires the full outcome contract in query examples and runbooks', () => {
    for (const name of ['query-example.yaml', 'runbook.yaml']) {
      const data = load(name) as { schema: { required: string[] } };
      expect(data.schema.required).toEqual(
        expect.arrayContaining(['preconditions', 'expectedObservation', 'failureCondition']),
      );
    }
  });

  it('requires unit, grain, zone, filters and source in metric definitions', () => {
    const data = load('metric-definition.yaml') as { dataSemantics: { required: string[] } };
    expect(data.dataSemantics.required).toEqual([
      'unit',
      'timeGrain',
      'timeZone',
      'defaultFilters',
      'canonicalSource',
    ]);
  });

  it('applies the most specific scope description', () => {
    const data = load('scope-description.yaml') as { prefixRule: string; halfLifeDays: number };
    expect(data.prefixRule).toBe('most-specific-wins');
    expect(data.halfLifeDays).toBe(365);
  });

  it('defines the four organisation roles with a 120 token gateway', () => {
    const data = load('org-brain-roles.yaml');
    const result = validate(OrgRoleCatalogueSchema, data);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.roles.map((role) => role.orgRole)).toEqual([
        'position',
        'taxonomy',
        'routing-index',
        'gateway',
      ]);
      expect(result.value.roles.find((role) => role.key === 'gateway')?.maxTokens).toBe(120);
    }
  });
});