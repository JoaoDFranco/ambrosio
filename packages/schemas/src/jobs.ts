// SPDX-License-Identifier: Apache-2.0
// Background job kinds known to the scheduler and the job queue.

import { Type, type TLiteral, type TUnion } from '@sinclair/typebox';

function literalUnion<const V extends readonly string[]>(values: V): TUnion<TLiteral<V[number]>[]> {
  return Type.Union(values.map((value) => Type.Literal(value)));
}

export const JOB_KINDS = [
  'prsync.poll',
  'sweep.daily',
  'dream.wake_catchup',
  'digest.overnight',
  'digest.daily',
  'digest.weekly',
  'curation.weekly',
  'ecosystem.rescan',
  'intake.staleness',
  'improver.weekly',
  'work.retention',
  'catalogue.sync',
  'signal.consume',
  'ingest.priority',
  'reindex.shadow',
  'federation.sync',
  't3.retirement',
  'calibration.recompute',
  'changeset.gate',
  'changeset.mirror',
] as const;
export type JobKind = (typeof JOB_KINDS)[number];
export const JobKindSchema = literalUnion(JOB_KINDS);
