// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL admission audit and the team outbox.
 *
 * The audit table has no text column: a row holds the candidate hash, its categories, the numeric
 * scores and the verdict, so a rejected candidate leaves no content behind. The admitted flags are
 * derived from the scores with the same thresholds the admission policy applies. The outbox holds
 * minimised proposals for a team or company brain; a target outside team and company scopes is
 * refused before any statement runs, a payload whose hash does not match its content is refused,
 * and staging the same payload for the same brain twice leaves one row.
 */

import type { Tx } from '@ambrosio/app-kit';
import type { TeamOutboxPort, TeamOutboxProposal } from '@ambrosio/app-federation';
import type {
  AdmissionAuditRepository,
  AdmissionAuditRow,
  TeamOutboxRepository,
  TeamOutboxRow,
} from '@ambrosio/app-knowledge';
import { promotionPayloadHash } from '@ambrosio/domain-federation';
import { PERSONAL_ADMISSION_THRESHOLD, TEAM_ADMISSION_THRESHOLD } from '@ambrosio/domain-knowledge';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { sql } from 'kysely';

import { txOf } from '../unit-of-work.js';
import { isUuid } from './knowledge-rows.js';
import { errOf, jsonbOf } from './repository-support.js';

const TEAM_SCOPE = /^(team|company):[a-z0-9][a-z0-9-]{1,30}$/;
const SHA256_REF = /^sha256:[0-9a-f]{64}$/;

function outsideEnvelope(message: string, brainId: string): Result<never> {
  return err(appError('forbidden', message, { reason: 'envelope_scope_violation', brainId }));
}

export class PgAdmissionAuditRepository implements AdmissionAuditRepository {
  async insert(tx: Tx, row: AdmissionAuditRow): Promise<Result<void>> {
    if (!isUuid(row.id) || !SHA256_REF.test(row.candidateSha256)) {
      return err(appError('validation_failed', 'an audit row needs a UUID and a candidate hash'));
    }
    const passed = row.stage0Verdict === 'pass';
    const admittedPersonal = passed && row.scorePersonal >= PERSONAL_ADMISSION_THRESHOLD;
    const admittedTeams = admittedPersonal
      ? Object.entries(row.scoresTeam)
          .filter(([, score]) => score >= TEAM_ADMISSION_THRESHOLD)
          .map(([brainId]) => brainId)
          .sort()
      : [];
    const scores = jsonbOf({ ...row.scoresTeam });
    if (!scores.ok) {
      return scores;
    }
    try {
      await sql`
        INSERT INTO work.admission_audit (
          id, candidate_sha256, content_category, stage0_verdict, stage0_category, score_personal,
          scores_team, admitted_personal, admitted_teams, recorded_at
        ) VALUES (
          ${row.id}::uuid, ${row.candidateSha256.slice('sha256:'.length)}, ${row.contentCategory},
          ${row.stage0Verdict}, ${row.stage0Category ?? null}, ${row.scorePersonal}::numeric,
          ${scores.value}, ${admittedPersonal}, ${admittedTeams}::text[], ${row.createdAt}::timestamptz
        )
      `.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }
}

export class PgTeamOutboxPort implements TeamOutboxPort {
  async stage(tx: Tx, proposal: TeamOutboxProposal): Promise<Result<void>> {
    if (!TEAM_SCOPE.test(proposal.targetBrainId)) {
      return outsideEnvelope(
        'proposals can only target a team or company brain',
        proposal.targetBrainId,
      );
    }
    if (proposal.sourceBrainId === proposal.targetBrainId) {
      return outsideEnvelope('a brain cannot promote into itself', proposal.targetBrainId);
    }
    if (
      !isUuid(proposal.id) ||
      proposal.unitKey === '' ||
      !Number.isInteger(proposal.baseRev) ||
      proposal.baseRev < 0 ||
      (proposal.approvalId !== null && !isUuid(proposal.approvalId))
    ) {
      return err(
        appError(
          'validation_failed',
          'a staged proposal needs ids, a unit key and a base revision',
        ),
      );
    }
    if (promotionPayloadHash(proposal.payload) !== proposal.payloadHash) {
      return err(
        appError('validation_failed', 'the payload hash does not describe the payload', {
          reason: 'payload_hash_mismatch',
        }),
      );
    }
    const payload = jsonbOf({
      sourceBrainId: proposal.sourceBrainId,
      baseRev: proposal.baseRev,
      stagedBy: proposal.stagedBy,
      payload: {
        statement: proposal.payload.statement,
        body: proposal.payload.body,
        tags: [...proposal.payload.tags],
      },
    });
    if (!payload.ok) {
      return payload;
    }
    try {
      await sql`
        INSERT INTO work.team_outbox_proposal (
          id, target_brain, unit_key, payload, payload_hash, approval_id, status, staged_at
        ) VALUES (
          ${proposal.id}::uuid, ${proposal.targetBrainId}, ${proposal.unitKey}, ${payload.value},
          ${proposal.payloadHash}, ${proposal.approvalId}::uuid, 'staged', ${proposal.stagedAt}::timestamptz
        )
        ON CONFLICT (target_brain, payload_hash) DO NOTHING
      `.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }
}

export class PgTeamOutboxRepository implements TeamOutboxRepository {
  async insert(tx: Tx, row: TeamOutboxRow): Promise<Result<void>> {
    if (!TEAM_SCOPE.test(row.targetBrainId)) {
      return outsideEnvelope(
        'proposals can only target a team or company brain',
        row.targetBrainId,
      );
    }
    if (
      !isUuid(row.id) ||
      !SHA256_REF.test(row.payloadHash) ||
      !SHA256_REF.test(row.candidateSha256)
    ) {
      return err(appError('validation_failed', 'an outbox row needs a UUID and sha256 references'));
    }
    const payload = jsonbOf({
      candidateSha256: row.candidateSha256,
      workspaceId: row.workspaceId,
      statement: row.statement,
    });
    if (!payload.ok) {
      return payload;
    }
    try {
      await sql`
        INSERT INTO work.team_outbox_proposal (
          id, target_brain, unit_key, payload, payload_hash, status, staged_at
        ) VALUES (
          ${row.id}::uuid, ${row.targetBrainId}, NULL, ${payload.value}, ${row.payloadHash},
          'staged', ${row.stagedAt}::timestamptz
        )
        ON CONFLICT (target_brain, payload_hash) DO NOTHING
      `.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }
}
