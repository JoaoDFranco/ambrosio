// SPDX-License-Identifier: Apache-2.0
import { hashPayload } from '@ambrosio/kernel';
import type { IntakeDossier, OrchestrationPlan, WorkItemResponse } from '@ambrosio/schemas';

import { buildIntakeDossier, buildOrchestrationPlan } from '../builders';

const ISO = '2026-03-28T12:00:00.000Z';
const UUID = '018f1234-5678-7890-abcd-ef1234567890';

export const workItemStudio: WorkItemResponse = {
  id: UUID,
  title: 'Studio-authored spike',
  origin: 'studio',
  importedVia: null,
  status: 'intake',
  ticketKey: 'DEMO-10',
  createdAt: ISO,
  updatedAt: ISO,
};

export const workItemImported: WorkItemResponse = {
  id: '018f1234-5678-7890-abcd-ef1234567891',
  title: 'Imported ticket task',
  origin: 'imported',
  importedVia: 'key',
  status: 'intake',
  ticketKey: 'DEMO-1',
  createdAt: ISO,
  updatedAt: ISO,
};

export const workItemLocal: WorkItemResponse = {
  id: '018f1234-5678-7890-abcd-ef1234567892',
  title: 'Local scratch item',
  origin: 'local',
  importedVia: null,
  status: 'planned',
  createdAt: ISO,
  updatedAt: ISO,
};

export const confirmedIntakeDossier: IntakeDossier = buildIntakeDossier({
  spec: {
    flavour: 'demo-apps/task@1.0.0',
    status: 'confirmed',
    sections: {
      background: { text: 'Confirmed background.', sources: ['ticket:DEMO-1#description'] },
    },
  },
  readiness: { definitionOfReady: 'passes', missing: [], blocking: [] },
});

export const staleIntakeDossier: IntakeDossier = buildIntakeDossier({
  inputs: {
    ticketSnapshot: 'snap_stale',
    snapshotHash: hashPayload({ snap: 'snap_stale' }),
    brainWatermark: 1,
    repos: { 'acme/app': 'a'.repeat(40) },
  },
  spec: {
    flavour: 'demo-apps/task@1.0.0',
    status: 'reconstructed',
    sections: {
      background: { text: 'Stale snapshot text.', sources: ['ticket:DEMO-1#description'] },
    },
  },
});

export const planBoundToStaleDossier: OrchestrationPlan = buildOrchestrationPlan({
  intake: {
    ...buildOrchestrationPlan().intake,
    dossierHash: staleIntakeDossier.hash,
  },
});

export const workFixtures = {
  workItemStudio,
  workItemImported,
  workItemLocal,
  confirmedIntakeDossier,
  staleIntakeDossier,
  planBoundToStaleDossier,
} as const;
