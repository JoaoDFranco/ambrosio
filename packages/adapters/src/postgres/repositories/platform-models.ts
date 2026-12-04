// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL model repositories: run ledger, output cache, model registrations and local model
 * profiles. All but the profile writes run on the app pool. Profile writes belong to the review
 * pool and profile reads to the read pool; the handle or transaction each method receives decides
 * the pool, and nothing here opens a connection.
 */

import type { Tx } from '@ambrosio/app-kit';
import type {
  BakeoffResultRow,
  CachedModelOutput,
  LocalModelProfiles,
  ModelOutputCache,
  ModelRegistration,
  ModelRegistrationRepository,
  ModelRunRecord,
  ModelRunRepository,
} from '@ambrosio/app-platform';
import type { BudgetSpend } from '@ambrosio/domain-platform';
import { appError, err, ok, type Iso8601, type Result } from '@ambrosio/kernel';
import { Sha256RefSchema, type LocalModelProfile } from '@ambrosio/schemas';
import { Type } from '@sinclair/typebox';
import { sql, type Kysely, type Selectable } from 'kysely';

import type {
  BrainLocalModelProfileTable,
  Database,
  ModelOutputCacheTable,
  ModelRegistrationTable,
} from '../db-types.js';
import { mapPgError } from '../db.js';
import { txOf } from '../unit-of-work.js';
import { decodeStored, errOf, isoOf, jsonbOf } from './repository-support.js';

const WINDOW_PATTERN = /^([1-9][0-9]{0,5})([hd])$/;

/** Kysely implementation of {@link ModelRunRepository}; wire it with the app pool. */
export class PgModelRunRepository implements ModelRunRepository {
  async record(tx: Tx, row: ModelRunRecord): Promise<Result<void>> {
    try {
      await txOf(tx)
        .insertInto('public.model_profile_run')
        .values({
          job: row.job,
          provider: row.provider,
          model: row.model,
          input_hash: row.inputHash,
          tokens: row.tokens,
          cost: row.cost,
          latency_ms: row.latencyMs,
          cache_hit: row.cacheHit,
        })
        .execute();
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  /** Sums tokens and cost for a job over a trailing window such as `24h` or `7d`. */
  async spentInWindow(tx: Tx, jobType: string, window: string): Promise<Result<BudgetSpend>> {
    const match = WINDOW_PATTERN.exec(window);
    if (match === null) {
      return err(appError('validation_failed', 'window must look like 24h or 7d'));
    }
    const amount = Number(match[1]);
    const unit = match[2] === 'h' ? 'hours' : 'days';
    try {
      const row = await txOf(tx)
        .selectFrom('public.model_profile_run')
        .select([
          sql<string>`coalesce(sum(tokens), 0)`.as('tokens'),
          sql<string>`coalesce(sum(cost), 0)`.as('cost'),
        ])
        .where('job', '=', jobType)
        .where(sql<boolean>`created_at >= now() - make_interval(${sql.raw(unit)} => ${amount})`)
        .executeTakeFirstOrThrow();
      return ok({ tokens: Number(row.tokens), cost: Number(row.cost) });
    } catch (error) {
      return errOf(error);
    }
  }
}

/** Kysely implementation of {@link ModelOutputCache}; wire it with the app pool. */
export class PgModelOutputCacheRepository implements ModelOutputCache {
  /** Expired rows count as misses. */
  async get(tx: Tx, inputHash: string): Promise<Result<CachedModelOutput | null>> {
    try {
      const row = await txOf(tx)
        .selectFrom('public.model_output_cache')
        .select(['output', 'classification'])
        .where('input_hash', '=', inputHash)
        .where(sql<boolean>`(expires_at is null or expires_at > now())`)
        .executeTakeFirst();
      return ok(
        row === undefined ? null : { output: row.output, classification: row.classification },
      );
    } catch (error) {
      return errOf(error);
    }
  }

  async put(tx: Tx, entry: Parameters<ModelOutputCache['put']>[1]): Promise<Result<void>> {
    const classification: string = entry.classification;
    if (classification === 'restricted') {
      return err(appError('validation_failed', 'restricted output is never cached'));
    }
    const output = jsonbOf<ModelOutputCacheTable['output']>(entry.output);
    if (!output.ok) {
      return output;
    }
    const values = {
      job: entry.job,
      provider: entry.provider,
      model: entry.model,
      input_hash: entry.inputHash,
      output: output.value,
      classification: entry.classification as ModelOutputCacheTable['classification'],
      expires_at: entry.expiresAt,
    };
    try {
      await txOf(tx)
        .insertInto('public.model_output_cache')
        .values(values)
        .onConflict((conflict) =>
          conflict.column('input_hash').doUpdateSet({
            job: values.job,
            provider: values.provider,
            model: values.model,
            output: values.output,
            classification: values.classification,
            expires_at: values.expires_at,
            updated_at: new Date(),
          }),
        )
        .execute();
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }
}

const RegistrationDetailSchema = Type.Object({
  provenance: Type.Object({
    source: Type.String(),
    exportedAt: Type.Optional(Type.String()),
    classification: Type.Union([
      Type.Literal('public'),
      Type.Literal('internal'),
      Type.Literal('confidential'),
      Type.Literal('restricted'),
    ]),
  }),
  registration: Type.Object({
    kind: Type.Union([Type.Literal('ollama'), Type.Literal('gguf'), Type.Literal('mlx')]),
    locator: Type.String(),
    weightsSha256: Type.Union([Sha256RefSchema, Type.Null()]),
    family: Type.Object({
      familyId: Type.String(),
      kind: Type.Union([Type.Literal('frontier_cloud'), Type.Literal('open_weight')]),
      parameterBillions: Type.Optional(Type.Number()),
    }),
    hardwareTier: Type.Union([
      Type.Literal('le_4gb'),
      Type.Literal('gb_8_12'),
      Type.Literal('gb_16_32'),
      Type.Literal('gb_48_plus'),
    ]),
    assignedTier: Type.Union([Type.Literal('L1'), Type.Literal('L2')]),
    licenseApproved: Type.Boolean(),
  }),
});

function registrationOf(row: Selectable<ModelRegistrationTable>): Result<ModelRegistration> {
  const detail = decodeStored(
    RegistrationDetailSchema,
    row.training_data_provenance,
    'model registration',
  );
  if (!detail.ok) {
    return detail;
  }
  if (row.classification !== 'confidential') {
    return err(
      appError('schema_mismatch', 'stored model registration is not classified confidential'),
    );
  }
  const { registration, provenance } = detail.value;
  return ok({
    id: row.id,
    kind: registration.kind,
    locator: registration.locator,
    weightsSha256: registration.weightsSha256,
    family: registration.family,
    hardwareTier: registration.hardwareTier,
    assignedTier: registration.assignedTier,
    licenseApproved: registration.licenseApproved,
    baseModel: row.base_model,
    licence: row.licence,
    adapter: row.adapter,
    trainingDataProvenance: provenance,
    classification: row.classification,
  });
}

/**
 * Kysely implementation of {@link ModelRegistrationRepository}; wire it with the app pool. The
 * artefact locator, digest, family and tier details share the provenance column because the
 * table has no columns for them.
 */
export class PgModelRegistrationRepository implements ModelRegistrationRepository {
  private readonly db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.db = db;
  }

  async create(tx: Tx, registration: ModelRegistration): Promise<Result<ModelRegistration>> {
    const detail = jsonbOf<ModelRegistrationTable['training_data_provenance']>({
      provenance: registration.trainingDataProvenance,
      registration: {
        kind: registration.kind,
        locator: registration.locator,
        weightsSha256: registration.weightsSha256,
        family: registration.family,
        hardwareTier: registration.hardwareTier,
        assignedTier: registration.assignedTier,
        licenseApproved: registration.licenseApproved,
      },
    });
    if (!detail.ok) {
      return detail;
    }
    try {
      await txOf(tx)
        .insertInto('public.model_registration')
        .values({
          id: registration.id,
          base_model: registration.baseModel,
          licence: registration.licence,
          adapter: registration.adapter,
          training_data_provenance: detail.value,
          classification: registration.classification,
        })
        .execute();
      return ok(registration);
    } catch (error) {
      return errOf(error);
    }
  }

  async list(): Promise<Result<readonly ModelRegistration[]>> {
    try {
      const rows = await this.db
        .selectFrom('public.model_registration')
        .selectAll()
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .execute();
      const registrations: ModelRegistration[] = [];
      for (const row of rows) {
        const decoded = registrationOf(row);
        if (!decoded.ok) {
          return decoded;
        }
        registrations.push(decoded.value);
      }
      return ok(registrations);
    } catch (error) {
      return err(mapPgError(error));
    }
  }
}

/** A local model profile as stored in the brain schema; the digest is bare lowercase hex. */
export interface LocalModelProfileRecord {
  readonly id: string;
  readonly profileKey: string;
  readonly modelId: string;
  readonly family: string;
  readonly runtime: string;
  readonly locator: string;
  readonly endpointUri: string;
  readonly weightsSha256: string | null;
  readonly license: string;
  readonly licenseApproved: boolean;
  readonly hardwareTier: string;
  readonly assignedTier: 'L1' | 'L2';
  readonly allowedJobs: readonly string[];
  readonly createdAt: Iso8601;
}

export type LocalModelProfileInput = Omit<LocalModelProfileRecord, 'createdAt'>;

export type LocalModelProfileCaller = 'human_owner' | 'service';

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', '[::1]']);
const UNIX_SCHEME = 'unix://';

/** Returns true for an HTTP address on a loopback IP literal or a `unix://` socket path. */
export function isLoopbackEndpoint(endpointUri: string): boolean {
  if (endpointUri.startsWith(UNIX_SCHEME)) {
    return endpointUri.length > UNIX_SCHEME.length;
  }
  try {
    const url = new URL(endpointUri);
    return url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

function profileOf(row: Selectable<BrainLocalModelProfileTable>): LocalModelProfileRecord {
  return {
    id: row.id,
    profileKey: row.profile_key,
    modelId: row.model_id,
    family: row.family,
    runtime: row.runtime,
    locator: row.locator,
    endpointUri: row.endpoint_uri,
    weightsSha256: row.weights_sha256,
    license: row.license,
    licenseApproved: row.license_approved,
    hardwareTier: row.hardware_tier,
    assignedTier: row.assigned_tier,
    allowedJobs: row.allowed_jobs,
    createdAt: isoOf(row.created_at),
  };
}

function profileUnavailable(what: string): Result<never> {
  return err(
    appError(
      'unavailable',
      `local model profile storage has no column for ${what}; it cannot be served as a full profile`,
    ),
  );
}

/**
 * Local model profiles in `brain.local_model_profile`. Writes run in a review-pool transaction and
 * only from the owner action path; reads use the read pool handle given to the constructor.
 *
 * The table stores no parameter counts, context size, quantization, eligibility or bake-off
 * results, so the port methods that need them fail closed with `unavailable` instead of
 * inventing values; the record methods expose what the table does hold.
 */
export class PgLocalModelProfileRepository implements LocalModelProfiles {
  private readonly db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.db = db;
  }

  /** Upserts by profile key; a non-loopback endpoint or a non-owner caller is refused. */
  async upsert(
    tx: Tx,
    profile: LocalModelProfileInput,
    caller: LocalModelProfileCaller,
  ): Promise<Result<LocalModelProfileRecord>> {
    if (caller !== 'human_owner') {
      return err(appError('forbidden', 'local model profiles are written by the owner only'));
    }
    if (!isLoopbackEndpoint(profile.endpointUri)) {
      return err(
        appError('validation_failed', 'a local model endpoint must be loopback or a Unix socket'),
      );
    }
    const values = {
      profile_key: profile.profileKey,
      model_id: profile.modelId,
      family: profile.family,
      runtime: profile.runtime,
      locator: profile.locator,
      endpoint_uri: profile.endpointUri,
      weights_sha256: profile.weightsSha256,
      license: profile.license,
      license_approved: profile.licenseApproved,
      hardware_tier: profile.hardwareTier,
      assigned_tier: profile.assignedTier,
      allowed_jobs: [...profile.allowedJobs],
    };
    try {
      const row = await txOf(tx)
        .insertInto('brain.local_model_profile')
        .values({ id: profile.id, ...values })
        .onConflict((conflict) =>
          conflict.column('profile_key').doUpdateSet({
            endpoint_uri: values.endpoint_uri,
            weights_sha256: values.weights_sha256,
            license_approved: values.license_approved,
            assigned_tier: values.assigned_tier,
            allowed_jobs: values.allowed_jobs,
            updated_at: new Date(),
          }),
        )
        .returningAll()
        .executeTakeFirstOrThrow();
      return ok(profileOf(row));
    } catch (error) {
      return errOf(error);
    }
  }

  async listRecords(): Promise<Result<readonly LocalModelProfileRecord[]>> {
    try {
      const rows = await this.db
        .selectFrom('brain.local_model_profile')
        .selectAll()
        .orderBy('profile_key', 'asc')
        .execute();
      return ok(rows.map(profileOf));
    } catch (error) {
      return err(mapPgError(error));
    }
  }

  async getRecordByKey(profileKey: string): Promise<Result<LocalModelProfileRecord | null>> {
    try {
      const row = await this.db
        .selectFrom('brain.local_model_profile')
        .selectAll()
        .where('profile_key', '=', profileKey)
        .executeTakeFirst();
      return ok(row === undefined ? null : profileOf(row));
    } catch (error) {
      return err(mapPgError(error));
    }
  }

  list(tx: Tx): Promise<Result<readonly LocalModelProfile[]>> {
    void tx;
    return Promise.resolve(profileUnavailable('parameter counts, context size and quantization'));
  }

  get(tx: Tx, id: string): Promise<Result<LocalModelProfile | null>> {
    void tx;
    void id;
    return Promise.resolve(profileUnavailable('parameter counts, context size and quantization'));
  }

  setEligibility(
    tx: Tx,
    id: string,
    input: { eligibleToClose: boolean; verifiedAt: Iso8601 | null },
  ): Promise<Result<void>> {
    void tx;
    void id;
    void input;
    return Promise.resolve(profileUnavailable('eligibility and verification time'));
  }

  saveBakeoff(tx: Tx, row: BakeoffResultRow): Promise<Result<void>> {
    void tx;
    void row;
    return Promise.resolve(profileUnavailable('bake-off results'));
  }
}
