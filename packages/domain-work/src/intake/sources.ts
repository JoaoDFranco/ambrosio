// SPDX-License-Identifier: Apache-2.0
// Intake source provenance and classification rules.

import { toIso, type Iso8601 } from '@ambrosio/kernel';

export const INTAKE_SOURCE_STATUSES = ['read', 'skipped', 'failed'] as const;
export type IntakeSourceStatus = (typeof INTAKE_SOURCE_STATUSES)[number];

export type SourceClassification = 'public' | 'internal' | 'confidential' | 'restricted';

export type IntakeSource = {
  readonly intakeRunId: string;
  readonly kind: string;
  readonly ref: string;
  readonly tool: string | null;
  readonly query: string | null;
  readonly resultHash: string | null;
  readonly classification: SourceClassification | null;
  readonly status: IntakeSourceStatus;
  readonly fetchedAt: Iso8601;
};

export type RecordToolCallSourceInput = {
  readonly intakeRunId: string;
  readonly server: string;
  readonly tool: string;
  readonly args: unknown;
  readonly resultHash: string;
  readonly ref: string;
  readonly at: Date;
};

export type ClassifySourceInput = IntakeSource & {
  readonly content?: string;
  readonly summary?: string;
  readonly excerpt?: string;
  readonly failureReason?: string;
};

export type ClassifiedIntakeSource = IntakeSource & {
  readonly failureReason?: string;
};

function stableArgsQuery(server: string, args: unknown): string {
  return JSON.stringify({ server, args });
}

export function recordToolCallSource(input: RecordToolCallSourceInput): IntakeSource {
  return {
    intakeRunId: input.intakeRunId,
    kind: 'tool_call',
    ref: input.ref,
    tool: input.tool,
    query: stableArgsQuery(input.server, input.args),
    resultHash: input.resultHash,
    classification: null,
    status: 'read',
    fetchedAt: toIso(input.at),
  };
}

export function classifySourceResult(input: ClassifySourceInput): ClassifiedIntakeSource {
  if (input.classification === 'restricted') {
    const { content, summary, excerpt, failureReason, ...rest } = input;
    void content;
    void summary;
    void excerpt;
    void failureReason;
    return {
      intakeRunId: rest.intakeRunId,
      kind: rest.kind,
      ref: rest.ref,
      tool: rest.tool,
      query: rest.query,
      resultHash: rest.resultHash,
      classification: rest.classification,
      status: 'skipped',
      fetchedAt: rest.fetchedAt,
    };
  }
  if (input.status === 'failed' || input.failureReason !== undefined) {
    return {
      intakeRunId: input.intakeRunId,
      kind: input.kind,
      ref: input.ref,
      tool: input.tool,
      query: input.query,
      resultHash: input.resultHash,
      classification: input.classification,
      status: 'failed',
      fetchedAt: input.fetchedAt,
      failureReason: input.failureReason ?? 'read failed',
    };
  }
  const { content, summary, excerpt, failureReason, ...rest } = input;
  void content;
  void summary;
  void excerpt;
  void failureReason;
  return rest;
}
