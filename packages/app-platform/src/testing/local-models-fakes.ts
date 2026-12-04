// SPDX-License-Identifier: Apache-2.0
// In-memory local model providers, profiles, fixtures, adapters and frontier families.

import type { Tx } from '@ambrosio/app-kit';
import { appError, err, ok, type Iso8601, type Result } from '@ambrosio/kernel';
import type { LocalModelProfile, LocalRuntime, ModelFamilyRef } from '@ambrosio/schemas';

import type {
  BakeoffCase,
  BakeoffFixtures,
  BakeoffResultRow,
  FrontierFamilies,
  LocalGenerateRequest,
  LocalGenerateResult,
  LocalModelProfiles,
  LocalModelProviderPort,
  LoraAdapterRepository,
  LoraAdapterRow,
  OwnerDecisionCounter,
  OwnerPrecisionGate,
} from '../ports/local-models';

/** Provider that replays scripted results and can report itself unreachable. */
export class ScriptedLocalProvider implements LocalModelProviderPort {
  readonly runtime: LocalRuntime;
  readonly requests: LocalGenerateRequest[] = [];
  reachable = true;
  private readonly script: Result<LocalGenerateResult>[];
  private cursor = 0;

  constructor(runtime: LocalRuntime, script: readonly Result<LocalGenerateResult>[] = []) {
    this.runtime = runtime;
    this.script = [...script];
  }

  enqueue(result: Result<LocalGenerateResult>): void {
    this.script.push(result);
  }

  health(): Promise<Result<{ reachable: boolean; loaded: boolean }>> {
    return Promise.resolve(ok({ reachable: this.reachable, loaded: this.reachable }));
  }

  generate(
    _profile: LocalModelProfile,
    request: LocalGenerateRequest,
  ): Promise<Result<LocalGenerateResult>> {
    this.requests.push(request);
    if (!this.reachable) {
      return Promise.resolve(
        err(
          appError('unavailable', 'The local runtime is unreachable.', { reason: 'unreachable' }),
        ),
      );
    }
    const next = this.script[this.cursor];
    this.cursor += 1;
    if (next === undefined) {
      return Promise.resolve(err(appError('unavailable', 'No scripted result remains.')));
    }
    return Promise.resolve(next);
  }

  unload(): Promise<Result<void>> {
    return Promise.resolve(ok(undefined));
  }
}

export class InMemoryLocalModelProfiles implements LocalModelProfiles {
  private readonly rows = new Map<string, LocalModelProfile>();
  readonly bakeoffs: BakeoffResultRow[] = [];

  constructor(profiles: readonly LocalModelProfile[] = []) {
    for (const profile of profiles) {
      this.rows.set(profile.id, profile);
    }
  }

  list(tx: Tx): Promise<Result<readonly LocalModelProfile[]>> {
    void tx;
    return Promise.resolve(ok([...this.rows.values()]));
  }

  get(_tx: Tx, id: string): Promise<Result<LocalModelProfile | null>> {
    return Promise.resolve(ok(this.rows.get(id) ?? null));
  }

  setEligibility(
    _tx: Tx,
    id: string,
    input: { eligibleToClose: boolean; verifiedAt: Iso8601 | null },
  ): Promise<Result<void>> {
    const row = this.rows.get(id);
    if (row === undefined) {
      return Promise.resolve(err(appError('not_found', 'profile not found')));
    }
    this.rows.set(id, {
      ...row,
      eligibleToClose: input.eligibleToClose,
      ...(input.verifiedAt === null ? {} : { verifiedAt: input.verifiedAt }),
    });
    return Promise.resolve(ok(undefined));
  }

  saveBakeoff(_tx: Tx, row: BakeoffResultRow): Promise<Result<void>> {
    this.bakeoffs.push(row);
    return Promise.resolve(ok(undefined));
  }
}

export class StaticBakeoffFixtures implements BakeoffFixtures {
  private readonly cases: Readonly<Record<string, readonly BakeoffCase[]>>;

  constructor(cases: Readonly<Record<string, readonly BakeoffCase[]>>) {
    this.cases = cases;
  }

  forJob(job: string): Promise<Result<readonly BakeoffCase[]>> {
    return Promise.resolve(ok(this.cases[job] ?? []));
  }
}

export class StaticOwnerPrecisionGate implements OwnerPrecisionGate {
  value: number | null;

  constructor(value: number | null) {
    this.value = value;
  }

  precisionPer100(): Promise<Result<number | null>> {
    return Promise.resolve(ok(this.value));
  }
}

export class InMemoryLoraAdapters implements LoraAdapterRepository {
  private readonly rows = new Map<string, LoraAdapterRow>();

  insert(_tx: Tx, row: LoraAdapterRow): Promise<Result<void>> {
    if (this.rows.has(row.id)) {
      return Promise.resolve(err(appError('conflict', 'adapter already exists')));
    }
    this.rows.set(row.id, row);
    return Promise.resolve(ok(undefined));
  }

  get(_tx: Tx, id: string): Promise<Result<LoraAdapterRow | null>> {
    return Promise.resolve(ok(this.rows.get(id) ?? null));
  }

  setActive(_tx: Tx, id: string, active: boolean): Promise<Result<void>> {
    const row = this.rows.get(id);
    if (row === undefined) {
      return Promise.resolve(err(appError('not_found', 'adapter not found')));
    }
    this.rows.set(id, { ...row, active });
    return Promise.resolve(ok(undefined));
  }

  list(): Promise<Result<readonly LoraAdapterRow[]>> {
    return Promise.resolve(ok([...this.rows.values()]));
  }
}

export class StaticOwnerDecisionCounter implements OwnerDecisionCounter {
  value: number;

  constructor(value: number) {
    this.value = value;
  }

  count(): Promise<Result<number>> {
    return Promise.resolve(ok(this.value));
  }
}

export class StaticFrontierFamilies implements FrontierFamilies {
  private readonly families: readonly ModelFamilyRef[];

  constructor(families: readonly ModelFamilyRef[]) {
    this.families = families;
  }

  configured(): Promise<Result<readonly ModelFamilyRef[]>> {
    return Promise.resolve(ok(this.families));
  }
}
