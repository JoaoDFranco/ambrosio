// SPDX-License-Identifier: Apache-2.0
/** TanStack Query key factories aligned with API routes, one namespace per bounded context. */

import type { LintPacksQuery, ListPackagesQuery, PageQuery } from '@ambrosio/schemas';

type KeyPart = string | number | boolean | Readonly<Record<string, string | number | boolean>>;

function dropUndefined(
  params: Readonly<Record<string, string | number | boolean | undefined>>,
): Readonly<Record<string, string | number | boolean>> {
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

function withParams(
  prefix: readonly KeyPart[],
  params?: Readonly<Record<string, string | number | boolean | undefined>>,
): readonly KeyPart[] {
  if (params === undefined) {
    return prefix;
  }
  const cleaned = dropUndefined(params);
  if (Object.keys(cleaned).length === 0) {
    return prefix;
  }
  return [...prefix, cleaned];
}

export const queryKeys = {
  platform: {
    all: ['platform'] as const,
    events: () => [...queryKeys.platform.all, 'events'] as const,
    audit: (params?: PageQuery) => withParams([...queryKeys.platform.all, 'audit'], params),
    approvals: (params?: PageQuery) => withParams([...queryKeys.platform.all, 'approvals'], params),
    approval: (id: string) => [...queryKeys.platform.all, 'approval', id] as const,
    toggles: () => [...queryKeys.platform.all, 'toggles'] as const,
    settings: () => [...queryKeys.platform.all, 'settings'] as const,
    models: () => [...queryKeys.platform.all, 'models'] as const,
    modelBakeoffs: (params?: PageQuery) =>
      withParams([...queryKeys.platform.all, 'modelBakeoffs'], params),
    outbox: (params?: PageQuery) => withParams([...queryKeys.platform.all, 'outbox'], params),
    sqlQuestions: (params?: PageQuery) =>
      withParams([...queryKeys.platform.all, 'sqlQuestions'], params),
    sql: (id: string) => [...queryKeys.platform.all, 'sql', id] as const,
    ecosystemScans: (params?: PageQuery) =>
      withParams([...queryKeys.platform.all, 'ecosystemScans'], params),
    ecosystemScan: (id: string) => [...queryKeys.platform.all, 'ecosystemScan', id] as const,
    exports: (params?: PageQuery) => withParams([...queryKeys.platform.all, 'exports'], params),
    backups: (params?: PageQuery) => withParams([...queryKeys.platform.all, 'backups'], params),
    chats: (params?: PageQuery) => withParams([...queryKeys.platform.all, 'chats'], params),
    chat: (id: string) => [...queryKeys.platform.all, 'chat', id] as const,
    health: () => [...queryKeys.platform.all, 'health'] as const,
  },
  packs: {
    all: ['packs'] as const,
    list: (params?: PageQuery) => withParams([...queryKeys.packs.all, 'list'], params),
    lint: (params?: LintPacksQuery) => withParams([...queryKeys.packs.all, 'lint'], params),
    policyBundle: (key: string) => [...queryKeys.packs.all, 'policyBundle', key] as const,
    packages: (params?: ListPackagesQuery) =>
      withParams([...queryKeys.packs.all, 'packages'], params),
  },
  workspaces: {
    all: ['workspaces'] as const,
    list: () => [...queryKeys.workspaces.all, 'list'] as const,
    detail: (slug: string) => [...queryKeys.workspaces.all, 'detail', slug] as const,
  },
  projects: {
    all: ['projects'] as const,
    list: (params?: PageQuery) => withParams([...queryKeys.projects.all, 'list'], params),
    handoff: (slug: string) => [...queryKeys.projects.all, 'handoff', slug] as const,
    brains: (slug: string) => [...queryKeys.projects.all, 'brains', slug] as const,
    hub: (slug: string) => [...queryKeys.projects.all, 'hub', slug] as const,
    focus: () => [...queryKeys.projects.all, 'focus'] as const,
    studyTasks: (slug: string, params?: PageQuery & { readonly status?: string }) =>
      withParams([...queryKeys.projects.all, 'studyTasks', slug], params),
    egmJob: (id: string) => [...queryKeys.projects.all, 'egmJob', id] as const,
    egmDrift: (specSha: string) => [...queryKeys.projects.all, 'egmDrift', specSha] as const,
  },
  federation: {
    all: ['federation'] as const,
    mounts: (params?: PageQuery) => withParams([...queryKeys.federation.all, 'mounts'], params),
    outbox: (params?: PageQuery & { readonly status?: string }) =>
      withParams([...queryKeys.federation.all, 'outbox'], params),
    teamOutbox: (params?: PageQuery & { readonly status?: string }) =>
      withParams([...queryKeys.federation.all, 'teamOutbox'], params),
    admissionDecisions: (
      params?: PageQuery & { readonly horizon?: string; readonly stage?: number },
    ) => withParams([...queryKeys.federation.all, 'admissionDecisions'], params),
    transferBook: (id: string) => [...queryKeys.federation.all, 'transferBook', id] as const,
  },
  signals: {
    all: ['signals'] as const,
    list: (params?: PageQuery & { readonly status?: string; readonly priority?: string }) =>
      withParams([...queryKeys.signals.all, 'list'], params),
    rules: () => [...queryKeys.signals.all, 'rules'] as const,
  },
  collab: {
    all: ['collab'] as const,
    room: (id: string) => [...queryKeys.collab.all, 'room', id] as const,
    members: (id: string, params?: PageQuery) =>
      withParams([...queryKeys.collab.all, 'members', id], params),
    audit: (id: string, params?: PageQuery) =>
      withParams([...queryKeys.collab.all, 'audit', id], params),
  },
  admin: {
    all: ['admin'] as const,
    localModels: (hardwareTier?: string) =>
      withParams([...queryKeys.admin.all, 'localModels'], { hardwareTier }),
    harnesses: () => [...queryKeys.admin.all, 'harnesses'] as const,
    routingPolicy: () => [...queryKeys.admin.all, 'routingPolicy'] as const,
    selfImprovementMatrix: () => [...queryKeys.admin.all, 'selfImprovementMatrix'] as const,
  },
  tickets: {
    all: ['tickets'] as const,
    flavours: () => [...queryKeys.tickets.all, 'flavours'] as const,
    drafts: (params?: PageQuery) => withParams([...queryKeys.tickets.all, 'drafts'], params),
    draft: (id: string) => [...queryKeys.tickets.all, 'draft', id] as const,
    draftPreview: (id: string) => [...queryKeys.tickets.all, 'draftPreview', id] as const,
    draftValidation: (id: string) => [...queryKeys.tickets.all, 'draftValidation', id] as const,
    ticketProvider: (project?: string) =>
      withParams([...queryKeys.tickets.all, 'provider'], { project }),
    ticketBoards: (container?: string, params?: PageQuery) =>
      withParams([...queryKeys.tickets.all, 'boards'], { container, ...params }),
    ticketIterations: (boardId: string, params?: PageQuery) =>
      withParams([...queryKeys.tickets.all, 'iterations', boardId], params),
    linkDrift: (key: string) => [...queryKeys.tickets.all, 'linkDrift', key] as const,
  },
  blueprints: {
    all: ['blueprints'] as const,
    list: (params?: PageQuery) => withParams([...queryKeys.blueprints.all, 'list'], params),
    effective: (key: string, params?: { readonly repo?: string }) =>
      withParams([...queryKeys.blueprints.all, 'effective', key], params),
    agents: (params?: PageQuery) => withParams([...queryKeys.blueprints.all, 'agents'], params),
    agent: (key: string) => [...queryKeys.blueprints.all, 'agent', key] as const,
    catalogues: (params?: PageQuery) =>
      withParams([...queryKeys.blueprints.all, 'catalogues'], params),
    agentBag: (key: string, params?: { readonly layer?: string; readonly status?: string }) =>
      withParams([...queryKeys.blueprints.all, 'agentBag', key], params),
    agentBagReferences: (key: string, params?: PageQuery) =>
      withParams([...queryKeys.blueprints.all, 'agentBagReferences', key], params),
    referenceHistory: (id: string, params?: PageQuery) =>
      withParams([...queryKeys.blueprints.all, 'referenceHistory', id], params),
  },
  knowledge: {
    all: ['knowledge'] as const,
    units: (params?: {
      readonly q?: string;
      readonly flavour?: string;
      readonly scope?: string;
      readonly status?: string;
      readonly cursor?: string;
      readonly limit?: number;
    }) => withParams([...queryKeys.knowledge.all, 'units'], params),
    unit: (key: string) => [...queryKeys.knowledge.all, 'unit', key] as const,
    unitHistory: (key: string, params?: PageQuery) =>
      withParams([...queryKeys.knowledge.all, 'unitHistory', key], params),
    topic: (key: string) => [...queryKeys.knowledge.all, 'topic', key] as const,
    proposals: (params?: PageQuery) =>
      withParams([...queryKeys.knowledge.all, 'proposals'], params),
    ingestProposals: (id: string, params?: PageQuery) =>
      withParams([...queryKeys.knowledge.all, 'ingestProposals', id], params),
    bookShelves: () => [...queryKeys.knowledge.all, 'bookShelves'] as const,
    bookPage: (unitId: string) => [...queryKeys.knowledge.all, 'bookPage', unitId] as const,
    bookOutline: (key: string) => [...queryKeys.knowledge.all, 'bookOutline', key] as const,
    explainers: (params?: PageQuery) =>
      withParams([...queryKeys.knowledge.all, 'explainers'], params),
    explainer: (id: string) => [...queryKeys.knowledge.all, 'explainer', id] as const,
    claims: (params?: PageQuery & { readonly unit?: string }) =>
      withParams([...queryKeys.knowledge.all, 'claims'], params),
    sweeps: (params?: PageQuery) => withParams([...queryKeys.knowledge.all, 'sweeps'], params),
    maintenanceReports: (params?: PageQuery) =>
      withParams([...queryKeys.knowledge.all, 'maintenanceReports'], params),
    contests: (params?: PageQuery & { readonly status?: string }) =>
      withParams([...queryKeys.knowledge.all, 'contests'], params),
    contest: (id: string) => [...queryKeys.knowledge.all, 'contest', id] as const,
    useLedger: (unit: string) => [...queryKeys.knowledge.all, 'useLedger', unit] as const,
    dreamStatus: () => [...queryKeys.knowledge.all, 'dreamStatus'] as const,
    libraryBooks: (
      params?: PageQuery & {
        readonly shelf?: string;
        readonly collection?: string;
        readonly tag?: string;
        readonly facet?: string;
      },
    ) => withParams([...queryKeys.knowledge.all, 'libraryBooks'], params),
    libraryBook: (key: string) => [...queryKeys.knowledge.all, 'libraryBook', key] as const,
    libraryExport: (key: string, format: string, astHash: string) =>
      [...queryKeys.knowledge.all, 'libraryExport', key, astHash, format] as const,
  },
  work: {
    all: ['work'] as const,
    workItems: (params?: PageQuery) => withParams([...queryKeys.work.all, 'workItems'], params),
    workItem: (id: string) => [...queryKeys.work.all, 'workItem', id] as const,
    intake: (id: string) => [...queryKeys.work.all, 'intake', id] as const,
    intakeTools: (params?: PageQuery) => withParams([...queryKeys.work.all, 'intakeTools'], params),
    plans: (workItemId: string, params?: PageQuery) =>
      withParams([...queryKeys.work.all, 'plans', workItemId], params),
    plan: (id: string) => [...queryKeys.work.all, 'plan', id] as const,
    runs: (params?: PageQuery) => withParams([...queryKeys.work.all, 'runs'], params),
    run: (id: string) => [...queryKeys.work.all, 'run', id] as const,
  },
  reviews: {
    all: ['reviews'] as const,
    prs: (params?: PageQuery) => withParams([...queryKeys.reviews.all, 'prs'], params),
    pr: (id: string) => [...queryKeys.reviews.all, 'pr', id] as const,
    prGraph: (params?: PageQuery) => withParams([...queryKeys.reviews.all, 'prGraph'], params),
    prDependencies: (params?: PageQuery) =>
      withParams([...queryKeys.reviews.all, 'prDependencies'], params),
    review: (id: string) => [...queryKeys.reviews.all, 'review', id] as const,
    reviewFindings: (id: string, params?: PageQuery) =>
      withParams([...queryKeys.reviews.all, 'reviewFindings', id], params),
    externalReviews: (params?: PageQuery) =>
      withParams([...queryKeys.reviews.all, 'externalReviews'], params),
    externalReview: (id: string) => [...queryKeys.reviews.all, 'externalReview', id] as const,
    externalReviewDrafts: (id: string) =>
      [...queryKeys.reviews.all, 'externalReviewDrafts', id] as const,
    externalReviewFollowUps: (id: string, params?: PageQuery) =>
      withParams([...queryKeys.reviews.all, 'externalReviewFollowUps', id], params),
  },
  learning: {
    all: ['learning'] as const,
    retrospectives: (params?: PageQuery) =>
      withParams([...queryKeys.learning.all, 'retrospectives'], params),
    studyItems: (params?: PageQuery) =>
      withParams([...queryKeys.learning.all, 'studyItems'], params),
    topics: (params?: PageQuery) => withParams([...queryKeys.learning.all, 'topics'], params),
    digests: (kind: string, params?: PageQuery) =>
      withParams([...queryKeys.learning.all, 'digests', kind], params),
    dueCards: (params?: PageQuery) => withParams([...queryKeys.learning.all, 'dueCards'], params),
    dreamRuns: (params?: PageQuery) => withParams([...queryKeys.learning.all, 'dreamRuns'], params),
    metrics: (params?: PageQuery) => withParams([...queryKeys.learning.all, 'metrics'], params),
  },
  truth: {
    all: ['truth'] as const,
    changesets: (params?: PageQuery & { readonly status?: string }) =>
      withParams([...queryKeys.truth.all, 'changesets'], params),
  },
  eval: {
    all: ['eval'] as const,
    golden: (
      params?: PageQuery & {
        readonly split?: string;
        readonly stratum?: string;
        readonly status?: string;
      },
    ) => withParams([...queryKeys.eval.all, 'golden'], params),
    run: (id: string) => [...queryKeys.eval.all, 'run', id] as const,
    judgeQueue: (params?: PageQuery) => withParams([...queryKeys.eval.all, 'judgeQueue'], params),
    judgeMeasurements: () => [...queryKeys.eval.all, 'judgeMeasurements'] as const,
    calibration: () => [...queryKeys.eval.all, 'calibration'] as const,
  },
  validation: {
    all: ['validation'] as const,
    cockpitSession: (id: string, mode: string) =>
      [...queryKeys.validation.all, 'cockpitSession', id, mode] as const,
    debate: (id: string) => [...queryKeys.validation.all, 'debate', id] as const,
    hover: (
      repoSlug: string,
      filePath: string,
      blobSha: string,
      startByte: number,
      endByte: number,
    ) =>
      [
        ...queryKeys.validation.all,
        'hover',
        repoSlug,
        filePath,
        blobSha,
        startByte,
        endByte,
      ] as const,
  },
} as const;
