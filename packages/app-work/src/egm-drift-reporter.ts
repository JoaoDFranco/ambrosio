// SPDX-License-Identifier: Apache-2.0
// Drift report for a locked spec: clauses without code and public code without a clause.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  computeSpecDrift,
  transitionEgm,
  type AstSymbol,
  type EgmDriftReport,
} from '@ambrosio/domain-work';
import { appError, err, ok, toIso, type Result } from '@ambrosio/kernel';

import { runAtomic } from './atomic';
import type { EgmSessionRepository } from './egm-orchestrator-service';

export interface AstSymbolSource {
  symbols(input: {
    readonly worktreePath: string;
    readonly paths: readonly string[];
  }): Promise<Result<readonly AstSymbol[]>>;
}

/** Deterministic: it reads symbols and compares them with the locked clauses, no model involved. */
export class EgmDriftReporter {
  private readonly clock: AppDeps['clock'];
  private readonly uow: AppDeps['uow'];
  private readonly ports: { sessions: EgmSessionRepository; ast: AstSymbolSource };

  constructor(deps: AppDeps, ports: { sessions: EgmSessionRepository; ast: AstSymbolSource }) {
    this.clock = deps.clock;
    this.uow = deps.uow;
    this.ports = ports;
  }

  async report(
    ctx: UseCaseContext,
    sessionId: string,
    input: { worktreePath: string; paths: readonly string[] },
  ): Promise<Result<EgmDriftReport>> {
    const loaded = await this.uow.read((tx) => this.ports.sessions.get(tx, sessionId));
    if (!loaded.ok) {
      return loaded;
    }
    const row = loaded.value;
    if (row === null || row.workspaceId !== ctx.workspaceId) {
      return err(appError('not_found', 'EGM session not found'));
    }
    const { phase, lockedSpecSha256 } = row.state;
    if (lockedSpecSha256 === undefined || (phase !== 'implementing' && phase !== 'drift_report')) {
      return err(appError('precondition_failed', 'a drift report needs a locked spec'));
    }
    const symbols = await this.ports.ast.symbols(input);
    if (!symbols.ok) {
      return symbols;
    }
    const report = computeSpecDrift({
      lockedClauses: row.clauses,
      implementedSymbols: symbols.value,
    });
    let state = row.state;
    if (phase === 'implementing') {
      const moved = transitionEgm(state, { kind: 'implementation_finished' });
      if (!moved.ok) {
        return moved;
      }
      state = moved.value;
    }
    const stored = await runAtomic(this.uow, (tx) =>
      this.ports.sessions.update(
        tx,
        {
          ...row,
          state,
          driftReport: report,
          updatedAt: toIso(this.clock.now()),
          version: row.version + 1,
        },
        row.version,
      ),
    );
    if (!stored.ok) {
      return stored;
    }
    return ok(report);
  }
}
