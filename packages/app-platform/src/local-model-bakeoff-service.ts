// SPDX-License-Identifier: Apache-2.0
// Benchmarks candidate local profiles and gates their eligibility on an owner precision check.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import { recommendLocalModels, type CatalogEntry } from '@ambrosio/domain-platform';
import { appError, err, isErr, ok, toIso, type Result } from '@ambrosio/kernel';
import type { LocalModelBakeoffResult, LocalModelProfile, LocalRuntime } from '@ambrosio/schemas';

import type {
  BakeoffCase,
  BakeoffFixtures,
  LocalGenerateResult,
  LocalModelProfiles,
  LocalModelProviderPort,
  OwnerPrecisionGate,
} from './ports/local-models';

export const OWNER_PRECISION_THRESHOLD = 97;
export const SCHEMA_ADHERENCE_THRESHOLD = 0.98;
export const CITATION_FAITHFULNESS_THRESHOLD = 0.95;

const BYTES_PER_GB = 1_073_741_824;

interface BakeoffPorts {
  readonly providers: ReadonlyMap<LocalRuntime, LocalModelProviderPort>;
  readonly profiles: LocalModelProfiles;
  readonly fixtures: BakeoffFixtures;
  readonly precision: OwnerPrecisionGate;
}

function nearestRank(values: readonly number[], percentile: number): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((percentile / 100) * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1] ?? 0;
}

function parseOutput(output: LocalGenerateResult): { parsed: unknown; valid: boolean } {
  if (output.parsed !== undefined) {
    return { parsed: output.parsed, valid: true };
  }
  try {
    return { parsed: JSON.parse(output.content) as unknown, valid: true };
  } catch {
    return { parsed: undefined, valid: false };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function matchesType(type: unknown, value: unknown): boolean {
  switch (type) {
    case 'object':
      return isRecord(value);
    case 'array':
      return Array.isArray(value);
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    default:
      return false;
  }
}

const SUPPORTED_KEYWORDS: ReadonlySet<string> = new Set([
  'type',
  'enum',
  'required',
  'properties',
  'items',
  'additionalProperties',
  'description',
  'title',
]);

/** Names the first keyword outside the supported subset so unchecked constraints never pass silently. */
function findUnsupportedKeyword(schema: unknown, path = '#'): string | null {
  if (!isRecord(schema)) {
    return `${path} (schema must be an object)`;
  }
  for (const keyword of Object.keys(schema)) {
    if (!SUPPORTED_KEYWORDS.has(keyword)) {
      return `${path}/${keyword}`;
    }
  }
  const properties = schema['properties'];
  if (isRecord(properties)) {
    for (const [name, child] of Object.entries(properties)) {
      const found = findUnsupportedKeyword(child, `${path}/properties/${name}`);
      if (found !== null) {
        return found;
      }
    }
  }
  if ('items' in schema) {
    const found = findUnsupportedKeyword(schema['items'], `${path}/items`);
    if (found !== null) {
      return found;
    }
  }
  const extra = schema['additionalProperties'];
  if (isRecord(extra)) {
    return findUnsupportedKeyword(extra, `${path}/additionalProperties`);
  }
  return null;
}

/** Checks the JSON Schema subset bake-off fixtures use; callers reject other keywords first. */
function matchesSchema(schema: unknown, value: unknown): boolean {
  if (!isRecord(schema)) {
    return false;
  }
  if ('type' in schema && !matchesType(schema['type'], value)) {
    return false;
  }
  const allowed = schema['enum'];
  if (Array.isArray(allowed) && !allowed.includes(value)) {
    return false;
  }
  if (isRecord(value)) {
    const required = schema['required'];
    if (
      Array.isArray(required) &&
      required.some((name) => typeof name !== 'string' || !(name in value))
    ) {
      return false;
    }
    const properties = isRecord(schema['properties']) ? schema['properties'] : {};
    for (const [name, child] of Object.entries(properties)) {
      if (name in value && !matchesSchema(child, value[name])) {
        return false;
      }
    }
    const extra = schema['additionalProperties'];
    for (const name of Object.keys(value)) {
      if (name in properties) {
        continue;
      }
      if (extra === false || (isRecord(extra) && !matchesSchema(extra, value[name]))) {
        return false;
      }
    }
  }
  if (Array.isArray(value) && 'items' in schema) {
    return value.every((item) => matchesSchema(schema['items'], item));
  }
  return true;
}

function adheres(testCase: BakeoffCase, output: LocalGenerateResult): boolean {
  const { parsed, valid } = parseOutput(output);
  if (!valid) {
    return false;
  }
  return matchesSchema(testCase.expectedSchema, parsed);
}

export class LocalModelBakeoffService {
  private readonly deps: AppDeps;
  private readonly ports: BakeoffPorts;

  constructor(deps: AppDeps, ports: BakeoffPorts) {
    this.deps = deps;
    this.ports = ports;
  }

  async run(
    ctx: UseCaseContext,
    input: { job: string; profileIds: readonly string[] },
  ): Promise<Result<readonly LocalModelBakeoffResult[]>> {
    if (!this.deps.toggles.isOn('models.local')) {
      return err(
        appError('toggle_off', 'Local models are switched off.', { toggle: 'models.local' }),
      );
    }
    const fixtures = await this.ports.fixtures.forJob(input.job);
    if (isErr(fixtures)) {
      return fixtures;
    }
    const results: LocalModelBakeoffResult[] = [];
    for (const profileId of input.profileIds) {
      const measured = await this.runProfile(ctx, input.job, profileId, fixtures.value);
      if (isErr(measured)) {
        return measured;
      }
      results.push(measured.value);
    }
    return ok(results);
  }

  recommend(_ctx: UseCaseContext, input: { memoryGb: number }): Result<readonly CatalogEntry[]> {
    return ok(recommendLocalModels(input.memoryGb));
  }

  private async runProfile(
    ctx: UseCaseContext,
    job: string,
    profileId: string,
    cases: readonly BakeoffCase[],
  ): Promise<Result<LocalModelBakeoffResult>> {
    const loaded = await this.deps.uow.read((tx) => this.ports.profiles.get(tx, profileId));
    if (isErr(loaded)) {
      return loaded;
    }
    const profile = loaded.value;
    if (profile === null) {
      return err(appError('not_found', 'Local model profile not found.', { profileId }));
    }
    const provider = this.ports.providers.get(profile.runtime);
    if (provider === undefined) {
      return err(
        appError('unsupported', 'No provider is registered for this runtime.', {
          runtime: profile.runtime,
        }),
      );
    }
    const health = await provider.health(profile);
    if (isErr(health)) {
      return health;
    }
    if (!health.value.reachable) {
      return err(
        appError('unavailable', 'The local runtime is unreachable.', {
          reason: 'provider_unreachable',
          runtime: profile.runtime,
        }),
      );
    }

    for (const testCase of cases) {
      const unsupported = findUnsupportedKeyword(testCase.expectedSchema);
      if (unsupported !== null) {
        return err(
          appError('unsupported', 'A bake-off schema uses a keyword the checker cannot enforce.', {
            caseId: testCase.id,
            keyword: unsupported,
          }),
        );
      }
    }

    const measures = await this.measure(provider, profile, cases);
    if (isErr(measures)) {
      return measures;
    }
    const precision = await this.ports.precision.precisionPer100(ctx, { profileId, job });
    if (isErr(precision)) {
      return precision;
    }
    const passed =
      measures.value.schemaAdherence >= SCHEMA_ADHERENCE_THRESHOLD &&
      measures.value.citationFaithfulness >= CITATION_FAITHFULNESS_THRESHOLD &&
      precision.value !== null &&
      precision.value >= OWNER_PRECISION_THRESHOLD;

    const result: LocalModelBakeoffResult = {
      profileId,
      job,
      ...measures.value,
      ...(precision.value === null ? {} : { ownerPrecisionPer100: precision.value }),
      passed,
    };
    const at = toIso(this.deps.clock.now());
    const saved = await this.deps.uow.run(async (tx) => {
      const stored = await this.ports.profiles.saveBakeoff(tx, {
        ...result,
        id: this.deps.ids.next(),
        at,
      });
      if (isErr(stored)) {
        return stored;
      }
      return this.ports.profiles.setEligibility(tx, profileId, {
        eligibleToClose: passed,
        verifiedAt: passed ? at : null,
      });
    });
    if (isErr(saved)) {
      return saved;
    }
    return ok(result);
  }

  private async measure(
    provider: LocalModelProviderPort,
    profile: LocalModelProfile,
    cases: readonly BakeoffCase[],
  ): Promise<
    Result<{
      schemaAdherence: number;
      citationFaithfulness: number;
      p95LatencyMs: number;
      peakRamGb: number | null;
    }>
  > {
    let adherent = 0;
    let spansTotal = 0;
    let spansQuoted = 0;
    let peakBytes: number | null = null;
    const latencies: number[] = [];
    for (const testCase of cases) {
      const generated = await provider.generate(profile, {
        ...testCase.request,
        profileId: profile.id,
        jsonSchema: testCase.expectedSchema,
      });
      if (isErr(generated)) {
        return generated;
      }
      const output = generated.value;
      if (adheres(testCase, output)) {
        adherent += 1;
      }
      for (const span of testCase.citedSpans) {
        spansTotal += 1;
        if (span.length > 0 && output.content.includes(span)) {
          spansQuoted += 1;
        }
      }
      latencies.push(output.latencyMs);
      if (output.peakRamBytes !== null) {
        peakBytes = Math.max(peakBytes ?? 0, output.peakRamBytes);
      }
    }
    return ok({
      schemaAdherence: cases.length === 0 ? 0 : adherent / cases.length,
      citationFaithfulness: spansTotal === 0 ? 1 : spansQuoted / spansTotal,
      p95LatencyMs: nearestRank(latencies, 95),
      peakRamGb: peakBytes === null ? null : peakBytes / BYTES_PER_GB,
    });
  }
}
