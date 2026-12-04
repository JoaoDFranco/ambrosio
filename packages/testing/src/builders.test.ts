// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { hashPayload, InvariantError } from '@ambrosio/kernel';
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
  validate,
} from '@ambrosio/schemas';

import {
  buildAgentPackageManifest,
  buildBlueprintManifest,
  buildColleagueReviewBrief,
  buildContextManifest,
  buildDreamProposal,
  buildDreamRunReport,
  buildEcosystemManifestEntry,
  buildEventEnvelope,
  buildExplainerDocument,
  buildIntakeDossier,
  buildKnowledgeReference,
  buildKnowledgeUnit,
  buildModelProfiles,
  buildOrchestrationPlan,
  buildPackManifest,
  buildPolicyBundle,
  buildPolicyRule,
  buildPostedReviewPayload,
  buildPrDependency,
  buildPrSnapshot,
  buildProposal,
  buildReviewCommentDraft,
  buildReviewFinding,
  buildSlackOutboxMessage,
  buildTicketFlavour,
  buildTicketSpec,
  buildUnitFlavour,
  buildWorkflowDefinition,
} from './builders';

const builderCases: ReadonlyArray<{
  readonly name: string;
  readonly schema: Parameters<typeof validate>[0];
  readonly build: () => unknown;
}> = [
  { name: 'KnowledgeUnit', schema: KnowledgeUnit, build: buildKnowledgeUnit },
  { name: 'TicketFlavour', schema: TicketFlavour, build: buildTicketFlavour },
  { name: 'TicketSpec', schema: TicketSpec, build: buildTicketSpec },
  { name: 'BlueprintManifest', schema: BlueprintManifest, build: buildBlueprintManifest },
  { name: 'WorkflowDefinition', schema: WorkflowDefinition, build: buildWorkflowDefinition },
  { name: 'ContextManifest', schema: ContextManifest, build: buildContextManifest },
  { name: 'ReviewFinding', schema: ReviewFinding, build: buildReviewFinding },
  { name: 'Proposal', schema: Proposal, build: buildProposal },
  { name: 'EventEnvelope', schema: EventEnvelope, build: buildEventEnvelope },
  { name: 'PackManifest', schema: PackManifest, build: buildPackManifest },
  { name: 'OrchestrationPlan', schema: OrchestrationPlan, build: buildOrchestrationPlan },
  { name: 'PrSnapshot', schema: PrSnapshot, build: buildPrSnapshot },
  { name: 'PrDependency', schema: PrDependency, build: buildPrDependency },
  { name: 'UnitFlavour', schema: UnitFlavour, build: buildUnitFlavour },
  { name: 'PolicyRule', schema: PolicyRule, build: buildPolicyRule },
  { name: 'PolicyBundle', schema: PolicyBundle, build: buildPolicyBundle },
  { name: 'DreamRunReport', schema: DreamRunReport, build: buildDreamRunReport },
  { name: 'DreamProposal', schema: DreamProposal, build: buildDreamProposal },
  { name: 'ModelProfiles', schema: ModelProfiles, build: buildModelProfiles },
  { name: 'SlackOutboxMessage', schema: SlackOutboxMessage, build: buildSlackOutboxMessage },
  { name: 'ExplainerDocument', schema: ExplainerDocument, build: buildExplainerDocument },
  {
    name: 'EcosystemManifestEntry',
    schema: EcosystemManifestEntry,
    build: buildEcosystemManifestEntry,
  },
  { name: 'IntakeDossier', schema: IntakeDossier, build: buildIntakeDossier },
  { name: 'AgentPackageManifest', schema: AgentPackageManifest, build: buildAgentPackageManifest },
  { name: 'KnowledgeReference', schema: KnowledgeReference, build: buildKnowledgeReference },
  { name: 'ColleagueReviewBrief', schema: ColleagueReviewBrief, build: buildColleagueReviewBrief },
  { name: 'ReviewCommentDraft', schema: ReviewCommentDraft, build: buildReviewCommentDraft },
  { name: 'PostedReviewPayload', schema: PostedReviewPayload, build: buildPostedReviewPayload },
];

describe('message builders', () => {
  it("every builder's default output passes Value.Check against its schema", () => {
    for (const entry of builderCases) {
      expect(validate(entry.schema, entry.build()).ok, entry.name).toBe(true);
    }
  });

  it('overrides are applied and an override that breaks the schema throws with the failing path', () => {
    const built = buildKnowledgeUnit({ statement: 'Overridden statement.' });
    expect(built.statement).toBe('Overridden statement.');
    expect(() => buildKnowledgeUnit({ dok: 9 })).toThrow(InvariantError);
    try {
      buildKnowledgeUnit({ dok: 9 });
    } catch (error) {
      expect(error).toBeInstanceOf(InvariantError);
      expect((error as InvariantError).message).toBe('/dok');
    }
  });

  it('default shapes follow safe review and outbox conventions', () => {
    const posted = buildPostedReviewPayload();
    expect(posted.event).toBe('COMMENT');

    const finding = buildReviewFinding();
    expect(finding.headSha).toHaveLength(40);
    expect(finding.policyVersion.length).toBeGreaterThan(0);

    const reference = buildKnowledgeReference();
    expect('author' in reference).toBe(false);

    const slack = buildSlackOutboxMessage();
    expect(slack.status).toBe('awaiting_approval');
    expect(slack.payloadHash).toBe(
      hashPayload({
        destination: slack.destination,
        text: slack.text,
        blocks: slack.blocks,
      }),
    );
  });

  it('computed hashes match hashPayload over the documented fields', () => {
    const context = buildContextManifest();
    const { hash: contextHash, ...contextBody } = context;
    void contextHash;
    expect(context.hash).toBe(hashPayload(contextBody));

    const dossier = buildIntakeDossier();
    const { hash: dossierHash, ...dossierBody } = dossier;
    void dossierHash;
    expect(dossier.hash).toBe(hashPayload(dossierBody));
    expect(dossier.inputs.snapshotHash).toBe(hashPayload({ snap: dossier.inputs.ticketSnapshot }));

    const bundle = buildPolicyBundle();
    const { bundleHash, ...bundleBody } = bundle;
    void bundleHash;
    expect(bundle.bundleHash).toBe(hashPayload(bundleBody));

    const plan = buildOrchestrationPlan();
    expect(plan.intake.dossierHash).toBe(dossier.hash);
    expect(plan.policyBundleHash).toBe(bundle.bundleHash);

    const finding = buildReviewFinding();
    expect(finding.fingerprint).toBe(
      hashPayload({
        dimension: finding.dimension,
        path: finding.location.path,
        class: finding.class,
      }),
    );

    const overridden = buildReviewFinding({ class: 'override-class' });
    expect(overridden.fingerprint).toBe(
      hashPayload({
        dimension: overridden.dimension,
        path: overridden.location.path,
        class: 'override-class',
      }),
    );
  });
});
