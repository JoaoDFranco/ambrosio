// SPDX-License-Identifier: Apache-2.0
// Deterministic stage engine: code owns stage order, retries and hash-chained receipts.

import { Value } from '@sinclair/typebox/value';
import type { TSchema } from '@sinclair/typebox';

import { appError, err, hashPayload, ok, type Result } from '@ambrosio/kernel';

export const COMPLETE_STAGE = 'complete' as const;

export interface StageDefinition<I = unknown, O = unknown> {
  readonly id: string;
  readonly inputSchema: TSchema;
  readonly outputSchema: TSchema;
  readonly maxRetries: number;
  /** Every stage id this stage may hand over to, plus `complete`; the engine rejects other results. */
  readonly targets: readonly string[];
  /** Deterministic branch: only this function decides the next stage. */
  next(output: O): string;
  /** Marker for the input type; never called by the engine. */
  readonly inputType?: I;
}

export interface WorkflowDefinitionSpec {
  readonly id: string;
  /** The first stage in the list is the entry stage. */
  readonly stages: readonly StageDefinition[];
}

export interface StageReceipt {
  readonly workflowId: string;
  readonly stageId: string;
  readonly sequence: number;
  readonly inputSha256: string;
  readonly outputSha256: string;
  readonly previousReceiptSha256: string | null;
  readonly receiptSha256: string;
}

export interface StageEngineState {
  readonly workflowId: string;
  readonly currentStageId: string;
  readonly startInputSha256: string;
  readonly receipts: readonly StageReceipt[];
  readonly attempts: Readonly<Record<string, number>>;
  readonly halted: boolean;
  readonly haltReason?: string;
}

export interface StageEngine {
  start(workflowId: string, input: unknown): Result<StageEngineState>;
  complete(
    state: StageEngineState,
    stageId: string,
    output: unknown,
  ): Result<{ state: StageEngineState; receipt: StageReceipt }>;
  fail(state: StageEngineState, stageId: string, reason: string): Result<StageEngineState>;
}

function invalidDefinition(reason: string, message: string): Result<never> {
  return err(appError('validation_failed', message, { reason }));
}

function validateDefinition(definition: WorkflowDefinitionSpec): Result<void> {
  const first = definition.stages[0];
  if (first === undefined) {
    return invalidDefinition('empty_workflow', 'A workflow needs at least one stage.');
  }
  const byId = new Map<string, StageDefinition>();
  for (const stage of definition.stages) {
    if (stage.id === COMPLETE_STAGE || stage.id.length === 0) {
      return invalidDefinition('invalid_stage_id', `Stage id "${stage.id}" is not allowed.`);
    }
    if (byId.has(stage.id)) {
      return invalidDefinition('duplicate_stage_id', `Stage id "${stage.id}" is used twice.`);
    }
    if (!Number.isInteger(stage.maxRetries) || stage.maxRetries < 0) {
      return invalidDefinition(
        'invalid_retry_budget',
        `Stage "${stage.id}" has an invalid retry budget.`,
      );
    }
    byId.set(stage.id, stage);
  }
  for (const stage of definition.stages) {
    if (stage.targets.length === 0) {
      return invalidDefinition('no_targets', `Stage "${stage.id}" has no next target.`);
    }
    for (const target of stage.targets) {
      if (target !== COMPLETE_STAGE && !byId.has(target)) {
        return invalidDefinition(
          'unknown_target',
          `Stage "${stage.id}" points at unknown stage "${target}".`,
        );
      }
    }
  }

  const state = new Map<string, 'visiting' | 'done'>();
  const hasCycle = (id: string): boolean => {
    state.set(id, 'visiting');
    const stage = byId.get(id);
    for (const target of stage?.targets ?? []) {
      if (target === COMPLETE_STAGE || target === id) continue;
      const mark = state.get(target);
      if (mark === 'visiting') return true;
      if (mark === undefined && hasCycle(target)) return true;
    }
    state.set(id, 'done');
    return false;
  };
  if (hasCycle(first.id)) {
    return invalidDefinition('cycle', 'Stages may only loop back to themselves as a retry.');
  }

  const reachable = new Set<string>();
  const queue = [first.id];
  let completes = false;
  while (queue.length > 0) {
    const id = queue.shift();
    if (id === undefined || reachable.has(id)) continue;
    reachable.add(id);
    for (const target of byId.get(id)?.targets ?? []) {
      if (target === COMPLETE_STAGE) completes = true;
      else queue.push(target);
    }
  }
  if (!completes) {
    return invalidDefinition('complete_unreachable', 'No stage path reaches completion.');
  }
  return ok(undefined);
}

function receiptBody(
  receipt: Omit<StageReceipt, 'receiptSha256'>,
): Omit<StageReceipt, 'receiptSha256'> {
  return {
    workflowId: receipt.workflowId,
    stageId: receipt.stageId,
    sequence: receipt.sequence,
    inputSha256: receipt.inputSha256,
    outputSha256: receipt.outputSha256,
    previousReceiptSha256: receipt.previousReceiptSha256,
  };
}

function conflict(
  reason: string,
  message: string,
  details: Record<string, unknown> = {},
): Result<never> {
  return err(appError('conflict', message, { reason, ...details }));
}

/** Validates the definition and returns an engine that owns all workflow state transitions. */
export function createStageEngine(definition: WorkflowDefinitionSpec): Result<StageEngine> {
  const valid = validateDefinition(definition);
  if (!valid.ok) return valid;
  const first = definition.stages[0];
  if (first === undefined)
    return invalidDefinition('empty_workflow', 'A workflow needs at least one stage.');
  const byId = new Map(definition.stages.map((stage) => [stage.id, stage] as const));

  const engine: StageEngine = {
    start(workflowId, input) {
      if (!Value.Check(first.inputSchema, input)) {
        return err(
          appError('validation_failed', 'The workflow input does not match the first stage.', {
            reason: 'stage_input_invalid',
            stageId: first.id,
          }),
        );
      }
      return ok({
        workflowId,
        currentStageId: first.id,
        startInputSha256: hashPayload(input),
        receipts: [],
        attempts: {},
        halted: false,
      });
    },

    complete(state, stageId, output) {
      if (state.halted) return conflict('workflow_halted', 'The workflow is halted.');
      if (state.currentStageId === COMPLETE_STAGE) {
        return conflict('workflow_complete', 'The workflow already completed.');
      }
      if (stageId !== state.currentStageId) {
        return conflict('stage_out_of_order', `Stage "${stageId}" is not the current stage.`, {
          expected: state.currentStageId,
          received: stageId,
        });
      }
      const stage = byId.get(stageId);
      if (stage === undefined) {
        return conflict('unknown_stage', `Stage "${stageId}" is not part of this workflow.`);
      }
      if (!Value.Check(stage.outputSchema, output)) {
        return err(
          appError('validation_failed', `Output of stage "${stageId}" does not match its schema.`, {
            reason: 'stage_output_invalid',
            stageId,
          }),
        );
      }
      const next = stage.next(output);
      if (!stage.targets.includes(next)) {
        return err(
          appError('invariant_violated', `Stage "${stageId}" chose an undeclared next stage.`, {
            reason: 'undeclared_next_stage',
            stageId,
            next,
          }),
        );
      }
      const previous = state.receipts[state.receipts.length - 1];
      const body = receiptBody({
        workflowId: state.workflowId,
        stageId,
        sequence: state.receipts.length,
        inputSha256: previous?.outputSha256 ?? state.startInputSha256,
        outputSha256: hashPayload(output),
        previousReceiptSha256: previous?.receiptSha256 ?? null,
      });
      const receipt: StageReceipt = { ...body, receiptSha256: hashPayload(body) };
      return ok({
        state: {
          ...state,
          currentStageId: next,
          receipts: [...state.receipts, receipt],
        },
        receipt,
      });
    },

    fail(state, stageId, reason) {
      if (state.halted) return conflict('workflow_halted', 'The workflow is halted.');
      if (stageId !== state.currentStageId) {
        return conflict('stage_out_of_order', `Stage "${stageId}" is not the current stage.`, {
          expected: state.currentStageId,
          received: stageId,
        });
      }
      const stage = byId.get(stageId);
      if (stage === undefined) {
        return conflict('unknown_stage', `Stage "${stageId}" is not part of this workflow.`);
      }
      const used = (state.attempts[stageId] ?? 0) + 1;
      const attempts = { ...state.attempts, [stageId]: used };
      if (used > stage.maxRetries) {
        return ok({ ...state, attempts, halted: true, haltReason: reason });
      }
      return ok({ ...state, attempts });
    },
  };
  return ok(engine);
}

/** Recomputes every receipt hash, link and sequence number and checks the stage path. */
export function verifyReceiptChain(
  receipts: readonly StageReceipt[],
  definition: WorkflowDefinitionSpec,
): Result<void> {
  const byId = new Map(definition.stages.map((stage) => [stage.id, stage] as const));
  const first = definition.stages[0];
  let previous: StageReceipt | undefined;
  for (const [index, receipt] of receipts.entries()) {
    const fail = (reason: string): Result<never> =>
      err(
        appError('invariant_violated', `Receipt ${index} fails verification.`, {
          reason,
          sequence: index,
        }),
      );
    if (receipt.sequence !== index) return fail('sequence_mismatch');
    if (receipt.previousReceiptSha256 !== (previous?.receiptSha256 ?? null)) {
      return fail('previous_link_mismatch');
    }
    if (hashPayload(receiptBody(receipt)) !== receipt.receiptSha256)
      return fail('receipt_hash_mismatch');
    if (previous !== undefined) {
      if (receipt.workflowId !== previous.workflowId) return fail('workflow_mismatch');
      if (receipt.inputSha256 !== previous.outputSha256) return fail('input_link_mismatch');
      const from = byId.get(previous.stageId);
      if (from === undefined || !from.targets.includes(receipt.stageId))
        return fail('stage_path_invalid');
    } else if (first === undefined || receipt.stageId !== first.id) {
      return fail('first_stage_mismatch');
    }
    if (!byId.has(receipt.stageId)) return fail('unknown_stage');
    previous = receipt;
  }
  return ok(undefined);
}
