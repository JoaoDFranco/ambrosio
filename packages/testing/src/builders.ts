// SPDX-License-Identifier: Apache-2.0
import { hashPayload, invariant } from '@ambrosio/kernel';
import {
  AgentPackageManifest,
  BlueprintManifest,
  ColleagueReviewBrief,
  ContextManifest,
  DreamProposal,
  DreamRunReport,
  EcosystemManifestEntry,
  EventEnvelope,
  ExplainerDocument,
  IntakeDossier,
  KnowledgeReference,
  KnowledgeUnit,
  ModelProfiles,
  OrchestrationPlan,
  PackManifest,
  PolicyBundle,
  PolicyRule,
  PostedReviewPayload,
  PrDependency,
  PrSnapshot,
  Proposal,
  ReviewCommentDraft,
  ReviewFinding,
  SlackOutboxMessage,
  TicketFlavour,
  TicketSpec,
  UnitFlavour,
  WorkflowDefinition,
  type AgentPackageManifest as AgentPackageManifestType,
  type BlueprintManifest as BlueprintManifestType,
  type ColleagueReviewBrief as ColleagueReviewBriefType,
  type ContextManifest as ContextManifestType,
  type DreamProposal as DreamProposalType,
  type DreamRunReport as DreamRunReportType,
  type EcosystemManifestEntry as EcosystemManifestEntryType,
  type EventEnvelope as EventEnvelopeType,
  type ExplainerDocument as ExplainerDocumentType,
  type IntakeDossier as IntakeDossierType,
  type KnowledgeReference as KnowledgeReferenceType,
  type KnowledgeUnit as KnowledgeUnitType,
  type ModelProfiles as ModelProfilesType,
  type OrchestrationPlan as OrchestrationPlanType,
  type PackManifest as PackManifestType,
  type PolicyBundle as PolicyBundleType,
  type PolicyRule as PolicyRuleType,
  type PostedReviewPayload as PostedReviewPayloadType,
  type PrDependency as PrDependencyType,
  type PrSnapshot as PrSnapshotType,
  type Proposal as ProposalType,
  type ReviewCommentDraft as ReviewCommentDraftType,
  type ReviewFinding as ReviewFindingType,
  type SlackOutboxMessage as SlackOutboxMessageType,
  type TicketFlavour as TicketFlavourType,
  type TicketSpec as TicketSpecType,
  type UnitFlavour as UnitFlavourType,
  type WorkflowDefinition as WorkflowDefinitionType,
  validate,
  type ValidationIssue,
} from '@ambrosio/schemas';

const BUILDER_DEFAULTS = {
  knowledgeUnit: {
    schema: 'ambrosio.ku/business-rule@1',
    key: 'acme/analytics/example-rule',
    rev: 1,
    workspace: 'demo',
    flavour: 'business-rule',
    status: 'accepted',
    dok: 1,
    confidence: 'supported',
    humanConfirmed: true,
    classification: 'internal',
    halfLife: 'medium',
    scope: {
      domains: ['analytics'],
      concepts: ['acme/metrics/example'],
      repos: [],
    },
    statement: 'Example rule for tests.',
    body: {
      rule: 'Use the legacy path when the flag is off.',
    },
    tracks: {
      human: null,
      machine: null,
    },
    evidence: [
      {
        source: 'ticket:DEMO-1',
        locator: {
          section: 'Background',
        },
        quote: 'legacy',
        stance: 'supports',
      },
    ],
    validity: {
      observedAt: '2026-01-01',
      validFrom: null,
      validTo: null,
      lastVerifiedAt: '2026-01-01',
    },
    relations: [],
    provenance: {
      createdBy: 'run:018f1234-5678-7890-abcd-ef1234567890',
      acceptedBy: 'demo.user',
      acceptedAt: '2026-03-28T12:00:00Z',
    },
  },
  ticketFlavour: {
    apiVersion: 'ambrosio/v1',
    kind: 'TicketFlavour',
    metadata: {
      key: 'spike',
      version: '1.0.0',
      extends: 'base-ticket',
      description: 'Spike flavour for tests',
    },
    spec: {
      target: {
        kind: 'Spike',
        requiredFields: ['components'],
      },
      title: {
        style: 'imperative',
        prefix: '[Spike] ',
        maxLength: 120,
      },
      sections: [
        {
          key: 'goal',
          heading: 'Goal',
          required: true,
          format: 'paragraph',
        },
      ],
      rules: ['title-is-imperative'],
      writer: {
        blueprint: 'ticket-writer',
      },
      workflow: 'spike',
    },
  },
  ticketSpec: {
    schema: 'ambrosio.ticket/spike@1',
    draftId: '018f1234-5678-7890-abcd-ef1234567890',
    origin: 'studio',
    flavour: {
      key: 'spike',
      version: '1.0.0',
    },
    target: {
      provider: 'local_md',
      container: 'DEMO',
      kind: 'Spike',
    },
    title: '[Spike] Example spike ticket',
    sections: {
      goal: 'Investigate the example integration.',
    },
    references: [
      {
        kind: 'ku',
        ref: 'example-rule@r1',
      },
    ],
    classification: 'internal',
  },
  blueprintManifest: {
    apiVersion: 'ambrosio/v1',
    kind: 'Blueprint',
    metadata: {
      key: 'reviewer-example',
      version: '0.3.0',
      role: 'reviewer',
      description: 'Example reviewer blueprint',
    },
    spec: {
      lane: 'interactive',
      modelClass: 'reviewer',
      thinking: 'medium',
      runtime: ['cursor-sdk-local'],
      instructions: 'instructions.md',
      skills: [],
      rubrics: [],
      context: {
        knowledgeFlavours: ['business-rule'],
        scope: 'from-diff',
        maxTokens: 1200,
      },
      tools: {
        shell: {
          allow: ['rg'],
          deny: [],
        },
        mcp: [],
        network: false,
      },
      inputs: {
        schema: 'schemas/review-bundle.json',
      },
      outputs: [
        {
          path: 'findings.json',
          schema: 'schemas/findings.json',
        },
      ],
      budgets: {
        maxTurns: 40,
        timeoutSec: 900,
      },
      evals: 'evals/',
    },
  },
  workflowDefinition: {
    apiVersion: 'ambrosio/v1',
    kind: 'Workflow',
    metadata: {
      key: 'feature-task',
      version: '1.0.0',
    },
    spec: {
      steps: [
        {
          id: 'refresh-spec',
          kind: 'deterministic',
          action: 'ticket.sync-spec',
        },
      ],
    },
  },
  proposal: {
    kind: 'skill_delta',
    target: 'skill:pr-writer@1.2.0',
    rationale: 'Add rollback guidance to the skill.',
    evidence: [
      {
        kind: 'finding-verdicts',
        refs: ['f1'],
      },
    ],
    status: 'open',
  },
  eventEnvelope: {
    id: '018f1234-5678-7890-abcd-ef1234567890',
    type: 'ticket.validated',
    aggregate: 'ticket_draft',
    aggregateId: '018f1234-5678-7890-abcd-ef1234567890',
    occurredAt: '2026-03-28T12:00:00Z',
    actor: 'demo.user',
    payload: {
      draftId: '018f1234-5678-7890-abcd-ef1234567890',
    },
  },
  packManifest: {
    apiVersion: 'ambrosio/v1',
    kind: 'Pack',
    metadata: {
      id: 'demo-org',
      version: '0.1.0',
      visibility: 'private',
    },
    spec: {
      requires: {
        ambrosio: '>=1.0.0',
      },
      dependsOn: ['core@^1'],
      layer: 'org',
      locked: ['policies.externalWrites.requireApproval'],
      contents: ['tickets'],
    },
  },
  orchestrationPlan: {
    planId: 'pl_01',
    workItem: 'DEMO-1',
    profile: 'demo-apps',
    variant: 'standard',
    intake: {
      id: 'in_01',
      origin: 'imported',
      depth: 'deep',
      openBlockingQuestions: 0,
      assumptions: ['a1'],
    },
    steps: [
      {
        id: 's1',
        role: 'researcher',
        blueprint: 'researcher@3',
        modelClass: 'fast-coder',
        dependsOn: [],
      },
    ],
    expectedPrs: [],
    prEdges: [],
    risks: [],
    questions: [],
    estimate: {
      minutes: 45,
      cursorUsage: 'medium',
    },
  },
  prSnapshot: {
    pr: {
      repo: 'acme/app',
      number: 101,
      state: 'OPEN',
      draft: false,
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN',
      reviewDecision: null,
      ci: {
        state: 'passing',
        failing: [],
      },
      unresolvedThreads: 0,
      ticketKeys: ['DEMO-1'],
      workItemExternalKey: 'DEMO-1',
      title: 'Example change',
      createdAt: '2026-03-28T12:00:00.000Z',
      authoredByAgent: false,
    },
    dependencies: [],
    blockedBy: [],
  },
  prDependency: {
    kind: 'deploy_after',
    to: 'acme/platform#45',
    source: 'body_marker',
    status: 'open',
  },
  unitFlavour: {
    key: 'core/feature-flag',
    memoryType: 'semantic',
    schema: {
      required: ['flagName'],
      properties: {
        flagName: {
          type: 'string',
        },
      },
    },
    verification: {
      method: 'code-anchor',
      anchor: 'FeatureFlag.ts',
    },
    halfLifeDays: 60,
    authority: {
      code: 1,
      tests: 0.9,
      doc: 0.5,
      meeting: 0.4,
      slack: 0.3,
    },
    dok: [1],
    template: 'book/feature-flag',
    extractors: ['pr-diff'],
  },
  policyRule: {
    id: 'ff-003',
    title: 'Never rename an existing feature flag',
    source: 'brainlift/feature-flags',
    appliesWhen: 'diff.touches("**/FeatureFlag.ts")',
    check: {
      deterministic: 'no renames in the same diff',
      agentic: null,
    },
    severity: 'blocker',
    evidenceRequired: ['diff-hunk'],
  },
  dreamRunReport: {
    dreamRun: 'dr_test',
    watermark: 0,
    budget: {
      usd: 0,
      minutes: 120,
    },
    spent: {
      usd: 0,
      minutes: 54,
    },
    phases: {
      snapshot: 'done',
      replay: 'done',
      integrate: 'done',
      verify: 'done',
      forget: 'done',
      rehearse: 'done',
    },
    proposals: [
      {
        id: 'p1',
        op: 'MERGE',
        riskClass: 'C',
        units: ['ku_a'],
        evidence: ['e1'],
        confidence: 0.82,
      },
    ],
    deferred: 0,
  },
  dreamProposal: {
    id: 'p1',
    op: 'MERGE',
    riskClass: 'C',
    units: ['ku_a'],
    evidence: ['e1'],
    confidence: 0.82,
  },
  modelProfiles: {
    jobs: {
      decision: {
        provider: 'local',
        model: 'small-local-model',
        fallback: 'cursor',
      },
      extraction: {
        provider: 'local',
        model: 'mid-local-model',
        fallback: 'cursor',
      },
      summary: {
        provider: 'local',
        model: 'mid-local-model',
        fallback: 'cursor',
      },
      judge: {
        provider: 'cursor',
        modelClass: 'deep-reasoner',
      },
      embedding: {
        provider: 'local',
        model: 'local-embedding-model',
        enabled: false,
      },
    },
    dataPolicy: {
      allowCode: true,
      allowedClassifications: ['internal', 'confidential'],
      neverSend: ['restricted', 'customer-data'],
    },
    providers: {
      local: {
        baseUrl: 'http://127.0.0.1:11434/v1',
      },
    },
  },
  explainerDocument: {
    explainerId: 'ex_1',
    subject: {
      kind: 'pr',
      ref: 'acme/app#101',
    },
    blocks: [
      {
        type: 'summary',
        text: 'Summary for tests.',
        cites: ['ku_1'],
      },
    ],
    freeform: false,
  },
  ecosystemManifestEntry: {
    path: '~/.cursor/skills/demo/SKILL.md',
    kind: 'skill',
    tool: 'cursor',
    scope: 'global',
    owner: 'me',
    bytes: 100,
    alwaysOnTokens: 0,
    onDemandTokens: 0,
    duplicateGroup: null,
    mcpWriteTools: null,
    lastModified: '2026-09-30',
    decision: 'merge',
  },
  intakeDossier: {
    schema: 'ambrosio.intake-dossier@1',
    intakeId: 'in_01',
    workItem: 'DEMO-1',
    origin: 'imported',
    depth: 'deep',
    depthReasons: ['not created by Ticket Studio', 'no acceptance criteria'],
    inputs: {
      ticketSnapshot: 'snap_01',
      brainWatermark: 1,
      repos: {
        'acme/app': 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      },
    },
    spec: {
      flavour: 'demo-apps/task@1.0.0',
      status: 'reconstructed',
      sections: {
        background: {
          text: 'Background text.',
          sources: ['ticket:DEMO-1#description'],
        },
      },
    },
    facts: [
      {
        id: 'f1',
        claim: 'ExampleFlag gates the read path',
        type: 'code-behaviour',
        confidence: 'verified',
        sources: ['gh:acme/app@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:src/example.ts#L1-L2'],
      },
    ],
    conflicts: [],
    relatedWork: [],
    gaps: [],
    readiness: {
      definitionOfReady: 'fails',
      missing: ['acceptance criteria'],
      blocking: ['acceptance criteria'],
    },
    questions: [
      {
        id: 'q1',
        blocking: true,
        audience: 'me',
        status: 'answered',
      },
    ],
    assumptions: [
      {
        id: 'a1',
        text: 'No backfill needed',
        acceptedBy: 'me',
      },
    ],
    recommendation: {
      workKind: 'ticket-implementation',
      profiles: ['demo-apps'],
      repos: ['acme/app'],
    },
    usage: {
      toolCalls: 0,
      minutes: 0,
    },
  },
  agentPackageManifest: {
    apiVersion: 'ambrosio/v1',
    kind: 'AgentPackage',
    metadata: {
      key: 'reviewer-example',
      version: '0.4.0',
      description: 'Example reviewer package.',
      license: 'Apache-2.0',
      source: {
        kind: 'git',
        url: 'https://example.com/repo.git',
        commit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      },
    },
    spec: {
      blueprint: 'blueprint.yaml',
      card: {
        whenToUse: ['metrics'],
        notFor: ['docs'],
        inputs: ['review-bundle'],
        outputs: ['findings.json'],
        typicalCost: {
          minutes: 6,
          cursorUsage: 'low',
        },
      },
      permissions: {
        shell: ['rg'],
        mcp: [],
        network: false,
        scripts: [],
      },
      knowledgeBag: {
        required: false,
        layers: ['public'],
        tokenBudget: 1500,
      },
      compat: {
        ambrosio: '>=1.1.0',
      },
    },
  },
  knowledgeReference: {
    key: 'implementer-backend/ref/example@r1',
    agents: ['implementer-backend'],
    layer: 'team',
    kind: 'exemplar',
    body: 'Follow the exemplar pattern for flag-gated changes.',
    pointers: [],
    appliesWhen: {},
    origin: 'human',
    source: {
      kind: 'manual',
    },
    status: 'active',
    weight: 0.5,
    usage: {
      injected: 0,
      cited: 0,
    },
  },
  colleagueReviewBrief: {
    focus: ['rollback plan'],
    depth: 'standard',
    tone: 'direct and kind',
    commentBudget: 5,
    execution: 'off',
  },
  reviewCommentDraft: {
    kind: 'comment',
    finding: 'f_1',
    decision: 'post',
    path: 'src/example.ts',
    line: 10,
    side: 'RIGHT',
    body: 'Could the legacy path stay untouched here?',
  },
  postedReviewPayload: {
    event: 'COMMENT',
    commit_id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    body: 'Review summary for tests.',
    comments: [
      {
        path: 'src/example.ts',
        line: 10,
        side: 'RIGHT',
        body: 'nit',
      },
    ],
  },
  contextManifest: {
    stepId: 'step-1',
    budgetTokens: 20000,
    usedTokens: 220,
    items: [
      {
        type: 'ku',
        ref: 'example-rule@r1',
        tokens: 220,
      },
    ],
  },
  reviewFinding: {
    round: 1,
    headSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    policyVersion: 'acme-rubrics@1.0.0',
    dimension: 'correctness',
    severity: 'important',
    class: 'example-class',
    location: {
      path: 'src/example.ts',
      startLine: 1,
      endLine: 2,
    },
    claim: 'Example claim.',
    scenario: 'Example scenario.',
    references: [
      {
        kind: 'ku',
        ref: 'example-rule@r1',
      },
    ],
    status: 'open',
    humanVerdict: null,
  },
  policyBundle: {
    rules: ['ff-003'],
    brainlifts: ['example-rule@r1'],
    conventions: ['src/**'],
  },
  slackOutboxMessage: {
    id: 'ob_1',
    destination: {
      type: 'dm',
      to: 'self',
    },
    text: 'Digest summary for tests.',
    blocks: null,
    source: {
      kind: 'digest',
      id: 'dg_1',
    },
    scan: {
      secrets: 0,
      pii: 0,
      customerIds: 0,
    },
    status: 'awaiting_approval',
  },
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mergeDeep<T>(base: T, overrides: Partial<T> | undefined): T {
  if (overrides === undefined) {
    return structuredClone(base);
  }
  if (Array.isArray(overrides)) {
    return structuredClone(overrides) as T;
  }
  if (!isPlainObject(base) || !isPlainObject(overrides)) {
    return overrides as T;
  }
  const result: Record<string, unknown> = { ...base };
  for (const key of Object.keys(overrides)) {
    const overrideValue = overrides[key as keyof T];
    if (overrideValue === undefined) {
      continue;
    }
    const baseValue = result[key];
    if (Array.isArray(overrideValue)) {
      result[key] = structuredClone(overrideValue);
    } else if (isPlainObject(baseValue) && isPlainObject(overrideValue)) {
      result[key] = mergeDeep(baseValue, overrideValue as Partial<typeof baseValue>);
    } else {
      result[key] = overrideValue;
    }
  }
  return result as T;
}

function firstIssuePath(details: Record<string, unknown> | undefined): string {
  const issues = details?.['issues'];
  if (!Array.isArray(issues) || issues.length === 0) {
    return '/';
  }
  const first = issues[0] as ValidationIssue;
  return first.path.length > 0 ? first.path : '/';
}

function assertValid<T>(schema: Parameters<typeof validate>[0], value: unknown): T {
  const result = validate(schema, value);
  if (result.ok) {
    return result.value as T;
  }
  invariant(false, firstIssuePath(result.error.details));
}

function buildMessage<T>(
  schema: Parameters<typeof validate>[0],
  defaults: T,
  overrides?: Partial<T>,
): T {
  return assertValid<T>(schema, mergeDeep(defaults, overrides));
}

function payloadWithoutHash<T extends { hash: string }>(value: T): Omit<T, 'hash'> {
  const { hash, ...body } = value;
  void hash;
  return body;
}

function withContextHash(manifest: ContextManifestType): ContextManifestType {
  return { ...manifest, hash: hashPayload(payloadWithoutHash(manifest)) };
}

function withDossierHash(dossier: IntakeDossierType): IntakeDossierType {
  return { ...dossier, hash: hashPayload(payloadWithoutHash(dossier)) };
}

function withIntakeInputHashes(dossier: IntakeDossierType): IntakeDossierType {
  const snapshotHash = hashPayload({ snap: dossier.inputs.ticketSnapshot });
  return withDossierHash({
    ...dossier,
    inputs: {
      ...dossier.inputs,
      snapshotHash,
    },
  });
}

function agentPackageContentBody(manifest: AgentPackageManifestType): {
  readonly key: string;
  readonly version: string;
  readonly commit: string;
} {
  const source = manifest.metadata.source;
  invariant(source.kind === 'git', 'agent package fixture source must be git');
  return {
    key: manifest.metadata.key,
    version: manifest.metadata.version,
    commit: source.commit,
  };
}

function withAgentContentHash(manifest: AgentPackageManifestType): AgentPackageManifestType {
  return {
    ...manifest,
    metadata: {
      ...manifest.metadata,
      contentHash: hashPayload(agentPackageContentBody(manifest)),
    },
  };
}

function defaultOrchestrationPlanBase(): OrchestrationPlanType {
  const dossier = buildIntakeDossier();
  const bundle = buildPolicyBundle();
  const defaults = structuredClone(
    BUILDER_DEFAULTS.orchestrationPlan,
  ) as unknown as OrchestrationPlanType;
  return {
    ...defaults,
    intake: {
      ...defaults.intake,
      dossierHash: dossier.hash,
    },
    policyBundleHash: bundle.bundleHash,
  };
}

function withBundleHash(bundle: PolicyBundleType): PolicyBundleType {
  const { bundleHash, ...body } = bundle;
  void bundleHash;
  return { ...bundle, bundleHash: hashPayload(body) };
}

function withSlackHash(message: SlackOutboxMessageType): SlackOutboxMessageType {
  const payload = {
    destination: message.destination,
    text: message.text,
    blocks: message.blocks,
  };
  return { ...message, payloadHash: hashPayload(payload) };
}

function withFindingFingerprint(finding: ReviewFindingType): ReviewFindingType {
  const fingerprint = hashPayload({
    dimension: finding.dimension,
    path: finding.location.path,
    class: finding.class,
  });
  return { ...finding, fingerprint };
}

export function buildKnowledgeUnit(overrides?: Partial<KnowledgeUnitType>): KnowledgeUnitType {
  return buildMessage(
    KnowledgeUnit,
    structuredClone(BUILDER_DEFAULTS.knowledgeUnit) as KnowledgeUnitType,
    overrides,
  );
}

export function buildTicketFlavour(overrides?: Partial<TicketFlavourType>): TicketFlavourType {
  return buildMessage(
    TicketFlavour,
    structuredClone(BUILDER_DEFAULTS.ticketFlavour) as TicketFlavourType,
    overrides,
  );
}

export function buildTicketSpec(overrides?: Partial<TicketSpecType>): TicketSpecType {
  return buildMessage(
    TicketSpec,
    structuredClone(BUILDER_DEFAULTS.ticketSpec) as TicketSpecType,
    overrides,
  );
}

export function buildBlueprintManifest(
  overrides?: Partial<BlueprintManifestType>,
): BlueprintManifestType {
  return buildMessage(
    BlueprintManifest,
    structuredClone(BUILDER_DEFAULTS.blueprintManifest) as BlueprintManifestType,
    overrides,
  );
}

export function buildWorkflowDefinition(
  overrides?: Partial<WorkflowDefinitionType>,
): WorkflowDefinitionType {
  return buildMessage(
    WorkflowDefinition,
    structuredClone(BUILDER_DEFAULTS.workflowDefinition) as WorkflowDefinitionType,
    overrides,
  );
}

export function buildContextManifest(
  overrides?: Partial<ContextManifestType>,
): ContextManifestType {
  const merged = mergeDeep(
    structuredClone(BUILDER_DEFAULTS.contextManifest) as ContextManifestType,
    overrides,
  );
  return assertValid(ContextManifest, withContextHash(merged));
}

export function buildReviewFinding(overrides?: Partial<ReviewFindingType>): ReviewFindingType {
  const merged = mergeDeep(
    structuredClone(BUILDER_DEFAULTS.reviewFinding) as ReviewFindingType,
    overrides,
  );
  return assertValid(ReviewFinding, withFindingFingerprint(merged));
}

export function buildProposal(overrides?: Partial<ProposalType>): ProposalType {
  return buildMessage(
    Proposal,
    structuredClone(BUILDER_DEFAULTS.proposal) as ProposalType,
    overrides,
  );
}

export function buildEventEnvelope(overrides?: Partial<EventEnvelopeType>): EventEnvelopeType {
  return buildMessage(
    EventEnvelope,
    structuredClone(BUILDER_DEFAULTS.eventEnvelope) as EventEnvelopeType,
    overrides,
  );
}

export function buildPackManifest(overrides?: Partial<PackManifestType>): PackManifestType {
  return buildMessage(
    PackManifest,
    structuredClone(BUILDER_DEFAULTS.packManifest) as PackManifestType,
    overrides,
  );
}

export function buildOrchestrationPlan(
  overrides?: Partial<OrchestrationPlanType>,
): OrchestrationPlanType {
  return assertValid(OrchestrationPlan, mergeDeep(defaultOrchestrationPlanBase(), overrides));
}

export function buildPrSnapshot(overrides?: Partial<PrSnapshotType>): PrSnapshotType {
  return buildMessage(
    PrSnapshot,
    structuredClone(BUILDER_DEFAULTS.prSnapshot) as PrSnapshotType,
    overrides,
  );
}

export function buildPrDependency(overrides?: Partial<PrDependencyType>): PrDependencyType {
  return buildMessage(
    PrDependency,
    structuredClone(BUILDER_DEFAULTS.prDependency) as PrDependencyType,
    overrides,
  );
}

export function buildUnitFlavour(overrides?: Partial<UnitFlavourType>): UnitFlavourType {
  return buildMessage(
    UnitFlavour,
    structuredClone(BUILDER_DEFAULTS.unitFlavour) as UnitFlavourType,
    overrides,
  );
}

export function buildPolicyRule(overrides?: Partial<PolicyRuleType>): PolicyRuleType {
  return buildMessage(
    PolicyRule,
    structuredClone(BUILDER_DEFAULTS.policyRule) as PolicyRuleType,
    overrides,
  );
}

export function buildPolicyBundle(overrides?: Partial<PolicyBundleType>): PolicyBundleType {
  const merged = mergeDeep(
    structuredClone(BUILDER_DEFAULTS.policyBundle) as unknown as PolicyBundleType,
    overrides,
  );
  return assertValid<PolicyBundleType>(PolicyBundle, withBundleHash(merged));
}

export function buildDreamRunReport(overrides?: Partial<DreamRunReportType>): DreamRunReportType {
  return buildMessage(
    DreamRunReport,
    structuredClone(BUILDER_DEFAULTS.dreamRunReport) as DreamRunReportType,
    overrides,
  );
}

export function buildDreamProposal(overrides?: Partial<DreamProposalType>): DreamProposalType {
  return buildMessage(
    DreamProposal,
    structuredClone(BUILDER_DEFAULTS.dreamProposal) as DreamProposalType,
    overrides,
  );
}

export function buildModelProfiles(overrides?: Partial<ModelProfilesType>): ModelProfilesType {
  return buildMessage(
    ModelProfiles,
    structuredClone(BUILDER_DEFAULTS.modelProfiles) as ModelProfilesType,
    overrides,
  );
}

export function buildSlackOutboxMessage(
  overrides?: Partial<SlackOutboxMessageType>,
): SlackOutboxMessageType {
  const merged = mergeDeep(
    structuredClone(BUILDER_DEFAULTS.slackOutboxMessage) as SlackOutboxMessageType,
    overrides,
  );
  return assertValid(SlackOutboxMessage, withSlackHash(merged));
}

export function buildExplainerDocument(
  overrides?: Partial<ExplainerDocumentType>,
): ExplainerDocumentType {
  return buildMessage(
    ExplainerDocument,
    structuredClone(BUILDER_DEFAULTS.explainerDocument) as ExplainerDocumentType,
    overrides,
  );
}

export function buildEcosystemManifestEntry(
  overrides?: Partial<EcosystemManifestEntryType>,
): EcosystemManifestEntryType {
  return buildMessage(
    EcosystemManifestEntry,
    structuredClone(BUILDER_DEFAULTS.ecosystemManifestEntry) as EcosystemManifestEntryType,
    overrides,
  );
}

export function buildIntakeDossier(overrides?: Partial<IntakeDossierType>): IntakeDossierType {
  const merged = mergeDeep(
    structuredClone(BUILDER_DEFAULTS.intakeDossier) as unknown as IntakeDossierType,
    overrides,
  );
  return assertValid(IntakeDossier, withIntakeInputHashes(merged));
}

export function buildAgentPackageManifest(
  overrides?: Partial<AgentPackageManifestType>,
): AgentPackageManifestType {
  const merged = mergeDeep(
    structuredClone(BUILDER_DEFAULTS.agentPackageManifest) as unknown as AgentPackageManifestType,
    overrides,
  );
  return assertValid(AgentPackageManifest, withAgentContentHash(merged));
}

export function buildKnowledgeReference(
  overrides?: Partial<KnowledgeReferenceType>,
): KnowledgeReferenceType {
  return buildMessage(
    KnowledgeReference,
    structuredClone(BUILDER_DEFAULTS.knowledgeReference) as KnowledgeReferenceType,
    overrides,
  );
}

export function buildColleagueReviewBrief(
  overrides?: Partial<ColleagueReviewBriefType>,
): ColleagueReviewBriefType {
  return buildMessage(
    ColleagueReviewBrief,
    structuredClone(BUILDER_DEFAULTS.colleagueReviewBrief) as ColleagueReviewBriefType,
    overrides,
  );
}

export function buildReviewCommentDraft(
  overrides?: Partial<ReviewCommentDraftType>,
): ReviewCommentDraftType {
  return buildMessage(
    ReviewCommentDraft,
    structuredClone(BUILDER_DEFAULTS.reviewCommentDraft) as ReviewCommentDraftType,
    overrides,
  );
}

export function buildPostedReviewPayload(
  overrides?: Partial<PostedReviewPayloadType>,
): PostedReviewPayloadType {
  return buildMessage(
    PostedReviewPayload,
    structuredClone(BUILDER_DEFAULTS.postedReviewPayload) as PostedReviewPayloadType,
    overrides,
  );
}
