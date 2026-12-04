// SPDX-License-Identifier: Apache-2.0
// In-memory fakes for the sensor, cockpit and debate ports.

import type { Tx, UseCaseContext } from '@ambrosio/app-kit';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import type { ModelFamilyRef } from '@ambrosio/schemas';
import type { ChangedFile, SyntaxQueryEngine } from '@ambrosio/sensor-dsl';

import type {
  ClaimAnchor,
  CockpitMaterial,
  CockpitMode,
  CompiledSensorRepository,
  CompiledSensorRow,
  CriticSelector,
  DebateRepository,
  DebateRow,
  DebateTurnRequest,
  DebateTurns,
  ExactApprovalSubject,
  GroundTruthSource,
  MergedPrCorpus,
  PreferenceEvidence,
  SpecAmendments,
  SyntaxEngineSource,
  VerdictAction,
  VerdictWriter,
} from '../ports/sensors';

export class InMemoryCompiledSensorRepository implements CompiledSensorRepository {
  readonly rows = new Map<string, CompiledSensorRow>();

  async insert(tx: Tx, row: CompiledSensorRow): Promise<Result<void>> {
    void tx;
    if (this.rows.has(row.id)) {
      return await Promise.resolve(err(appError('conflict', 'sensor already exists')));
    }
    this.rows.set(row.id, row);
    return await Promise.resolve(ok(undefined));
  }

  async update(tx: Tx, row: CompiledSensorRow, expectedVersion: number): Promise<Result<void>> {
    void tx;
    const stored = this.rows.get(row.id);
    if (stored === undefined) {
      return await Promise.resolve(err(appError('not_found', 'sensor not found')));
    }
    if (stored.version !== expectedVersion) {
      return await Promise.resolve(err(appError('conflict', 'sensor version changed')));
    }
    this.rows.set(row.id, row);
    return await Promise.resolve(ok(undefined));
  }

  async active(tx: Tx, workspaceId: string): Promise<Result<readonly CompiledSensorRow[]>> {
    void tx;
    return await Promise.resolve(
      ok(
        [...this.rows.values()].filter(
          (row) => row.workspaceId === workspaceId && row.status === 'active',
        ),
      ),
    );
  }

  async get(tx: Tx, id: string): Promise<Result<CompiledSensorRow | null>> {
    void tx;
    return await Promise.resolve(ok(this.rows.get(id) ?? null));
  }
}

export class StaticPreferenceEvidence implements PreferenceEvidence {
  readonly instances = new Map<string, number>();
  readonly locked = new Set<string>();

  async confirmedInstances(tx: Tx, preferenceKey: string): Promise<Result<number>> {
    void tx;
    return await Promise.resolve(ok(this.instances.get(preferenceKey) ?? 0));
  }

  async isOwnerLocked(tx: Tx, preferenceKey: string): Promise<Result<boolean>> {
    void tx;
    return await Promise.resolve(ok(this.locked.has(preferenceKey)));
  }
}

export class StaticMergedPrCorpus implements MergedPrCorpus {
  prs: { prNumber: number; files: readonly ChangedFile[] }[] = [];

  async lastCleanMerged(
    ctx: UseCaseContext,
    input: { limit: number },
  ): Promise<Result<readonly { prNumber: number; files: readonly ChangedFile[] }[]>> {
    void ctx;
    return await Promise.resolve(ok(this.prs.slice(0, input.limit)));
  }
}

/** A syntax engine that reports no captures; enough for rules that do not use tree-sitter. */
export class EmptySyntaxEngineSource implements SyntaxEngineSource {
  async engine(): Promise<Result<SyntaxQueryEngine>> {
    return await Promise.resolve(ok({ query: () => ok([]) }));
  }
}

export class StaticGroundTruth implements GroundTruthSource {
  readonly shas = new Map<string, string>();

  async codeBlobSha(
    ctx: UseCaseContext,
    input: { repo: string; path: string; ref: 'HEAD' },
  ): Promise<Result<string>> {
    void ctx;
    return await this.lookup(`code:${input.repo}:${input.path}`);
  }

  async schemaDdlSha(ctx: UseCaseContext, input: { asset: string }): Promise<Result<string>> {
    void ctx;
    return await this.lookup(`schema:${input.asset}`);
  }

  async sourceSnapshotSha(
    ctx: UseCaseContext,
    input: { sourceId: string },
  ): Promise<Result<string>> {
    void ctx;
    return await this.lookup(`source:${input.sourceId}`);
  }

  private async lookup(key: string): Promise<Result<string>> {
    const sha = this.shas.get(key);
    if (sha === undefined) {
      return await Promise.resolve(err(appError('not_found', 'ground truth unavailable', { key })));
    }
    return await Promise.resolve(ok(sha));
  }
}

type MaterialSubject = {
  baseRev: number;
  payloadHash: string;
  text: string;
  anchors: readonly ClaimAnchor[];
};

export class StaticCockpitMaterial implements CockpitMaterial {
  readonly subjects = new Map<string, MaterialSubject>();
  readonly spans = new Map<
    string,
    { startLine: number; endLine: number; symbolExists: boolean; signature: string | null }
  >();
  readonly columns = new Map<
    string,
    { table: string; column: string; type: string; partition: boolean; grain: string | null }[]
  >();
  readonly quotes = new Map<string, { start: number; end: number }>();

  async subjectClaims(
    ctx: UseCaseContext,
    input: { mode: CockpitMode; subjectId: string },
  ): Promise<Result<MaterialSubject>> {
    void ctx;
    const subject = this.subjects.get(`${input.mode}:${input.subjectId}`);
    if (subject === undefined) {
      return await Promise.resolve(err(appError('not_found', 'subject not found')));
    }
    return await Promise.resolve(ok(subject));
  }

  async codeSpan(
    ctx: UseCaseContext,
    input: { repo: string; path: string; symbol?: string },
  ): Promise<
    Result<{
      startLine: number;
      endLine: number;
      symbolExists: boolean;
      signature: string | null;
    }>
  > {
    void ctx;
    const span = this.spans.get(`${input.repo}:${input.path}:${input.symbol ?? ''}`);
    if (span === undefined) {
      return await Promise.resolve(err(appError('not_found', 'code span not found')));
    }
    return await Promise.resolve(ok(span));
  }

  async schemaColumns(
    ctx: UseCaseContext,
    input: { asset: string },
  ): Promise<
    Result<
      readonly {
        table: string;
        column: string;
        type: string;
        partition: boolean;
        grain: string | null;
      }[]
    >
  > {
    void ctx;
    return await Promise.resolve(ok(this.columns.get(input.asset) ?? []));
  }

  async sourceQuote(
    ctx: UseCaseContext,
    input: { sourceId: string; quote: string },
  ): Promise<Result<{ start: number; end: number } | null>> {
    void ctx;
    return await Promise.resolve(ok(this.quotes.get(`${input.sourceId}:${input.quote}`) ?? null));
  }
}

export type RecordedVerdict = {
  readonly claimId: string;
  readonly action: VerdictAction;
  readonly verdict: string;
  readonly binding: ExactApprovalSubject;
  readonly liveGroundTruthSha: string;
  readonly correction: string | undefined;
};

export class RecordingVerdictWriter implements VerdictWriter {
  readonly written: RecordedVerdict[] = [];

  async write(
    ctx: UseCaseContext,
    tx: Tx,
    input: {
      verdict: { verdict: string };
      binding: ExactApprovalSubject;
      liveGroundTruthSha: string;
      claimId: string;
      action: VerdictAction;
      correction?: string;
    },
  ): Promise<Result<void>> {
    void ctx;
    void tx;
    this.written.push({
      claimId: input.claimId,
      action: input.action,
      verdict: input.verdict.verdict,
      binding: input.binding,
      liveGroundTruthSha: input.liveGroundTruthSha,
      correction: input.correction,
    });
    return await Promise.resolve(ok(undefined));
  }
}

export class ScriptedDebateTurns implements DebateTurns {
  authorScript: string[] = [];
  refuterScript: string[] = [];
  readonly requests: DebateTurnRequest[] = [];

  async author(input: DebateTurnRequest): Promise<Result<string>> {
    this.requests.push(input);
    return await Promise.resolve(ok(this.authorScript.shift() ?? 'The spec stands as written.'));
  }

  async refuter(input: DebateTurnRequest): Promise<Result<string>> {
    this.requests.push(input);
    return await Promise.resolve(ok(this.refuterScript.shift() ?? 'The spec misses a limit.'));
  }
}

export class StaticCriticSelector implements CriticSelector {
  family: ModelFamilyRef = { familyId: 'open-family', kind: 'open_weight' };
  banners: readonly string[] = [];

  async critic(
    ctx: UseCaseContext,
    author: ModelFamilyRef,
  ): Promise<Result<{ family: ModelFamilyRef; banners: readonly string[] }>> {
    void ctx;
    void author;
    return await Promise.resolve(ok({ family: this.family, banners: this.banners }));
  }
}

export class InMemoryDebateRepository implements DebateRepository {
  readonly rows = new Map<string, DebateRow>();

  async insert(tx: Tx, row: DebateRow): Promise<Result<void>> {
    void tx;
    this.rows.set(row.id, row);
    return await Promise.resolve(ok(undefined));
  }

  async update(tx: Tx, row: DebateRow, expectedVersion: number): Promise<Result<void>> {
    void tx;
    const stored = this.rows.get(row.id);
    if (stored === undefined) {
      return await Promise.resolve(err(appError('not_found', 'debate not found')));
    }
    if (stored.version !== expectedVersion) {
      return await Promise.resolve(err(appError('conflict', 'debate version changed')));
    }
    this.rows.set(row.id, row);
    return await Promise.resolve(ok(undefined));
  }

  async get(tx: Tx, id: string): Promise<Result<DebateRow | null>> {
    void tx;
    return await Promise.resolve(ok(this.rows.get(id) ?? null));
  }

  async dismissedCritiqueHashes(tx: Tx, specId: string): Promise<Result<ReadonlySet<string>>> {
    void tx;
    const hashes = new Set<string>();
    for (const row of this.rows.values()) {
      if (row.specId !== specId) {
        continue;
      }
      for (const critique of row.critiques) {
        if (critique.status === 'dismissed') {
          hashes.add(critique.hash);
        }
      }
    }
    return await Promise.resolve(ok(hashes));
  }
}

export class RecordingSpecAmendments implements SpecAmendments {
  readonly amendments: { specId: string; text: string; reason: string }[] = [];
  readonly constraints: { specId: string; constraint: string }[] = [];

  async amend(
    ctx: UseCaseContext,
    input: { specId: string; text: string; reason: string },
  ): Promise<Result<{ proposalId: string }>> {
    void ctx;
    this.amendments.push(input);
    return await Promise.resolve(ok({ proposalId: `amendment-${this.amendments.length}` }));
  }

  async addHardConstraint(
    ctx: UseCaseContext,
    input: { specId: string; constraint: string },
  ): Promise<Result<void>> {
    void ctx;
    this.constraints.push(input);
    return await Promise.resolve(ok(undefined));
  }
}
