// SPDX-License-Identifier: Apache-2.0
/** Plan review screen: agent graph, agent requests, amendments and hash-bound approval. */

import { assertNever, hashPayload } from '@ambrosio/kernel';
import {
  APPROVAL_TTL_MINUTES,
  OrchestrationPlan as OrchestrationPlanSchema,
  parseJson,
  type AgentRequestResponse,
  type AmendPlanResponse,
  type PlanResponse,
} from '@ambrosio/schemas';
import { useState } from 'react';
import { Link, useParams } from 'react-router';

import { isApiError } from '../../api/errors';
import { useCreateApproval } from '../../api/hooks/platform';
import {
  useAmendPlan,
  useApprovePlan,
  useCreateAgentRequest,
  useIntake,
  usePlan,
} from '../../api/hooks/work';
import { ConfirmWriteDialog } from '../../components/ai/confirm-write-dialog';
import { DiffView } from '../../components/ai/diff-view';
import { parseUnifiedDiff } from '../../components/ai/unified-diff';
import { PlanGraph } from '../../components/graph/plan-graph';
import { Badge, type BadgeTone } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { EmptyState } from '../../components/ui/empty-state';
import { Field } from '../../components/ui/field';
import { Input } from '../../components/ui/input';
import { Skeleton } from '../../components/ui/skeleton';
import { Textarea } from '../../components/ui/textarea';

import { AgentRequests, countAgentRequestViolations } from './agent-requests';

const RECOVERABLE_CODES: readonly string[] = ['approval_used', 'approval_invalid', 'stale'];

type PlanStatus = PlanResponse['status'];

function planStatusLabel(status: PlanStatus): string {
  switch (status) {
    case 'proposed':
      return 'Proposed';
    case 'approved':
      return 'Approved';
    case 'rejected':
      return 'Rejected';
    case 'stale':
      return 'Stale';
    case 'superseded':
      return 'Superseded';
    default:
      return assertNever(status);
  }
}

function planStatusTone(status: PlanStatus): BadgeTone {
  switch (status) {
    case 'proposed':
      return 'info';
    case 'approved':
      return 'success';
    case 'rejected':
      return 'danger';
    case 'stale':
      return 'warning';
    case 'superseded':
      return 'neutral';
    default:
      return assertNever(status);
  }
}

function problemTitle(error: unknown): string {
  return isApiError(error) ? error.title : 'The request failed. Try again in a moment.';
}

export function PlanPage(): React.JSX.Element {
  const params = useParams();
  const planId = params['id'];
  const slug = params['slug'];

  const planQuery = usePlan(planId);
  const planResponse = planQuery.data;
  const intakeQuery = useIntake(planResponse?.intakeRunId);
  const amendPlan = useAmendPlan();
  const approvePlan = useApprovePlan();
  const createAgentRequest = useCreateAgentRequest();
  const createApproval = useCreateApproval();

  const [selectedStepId, setSelectedStepId] = useState<string | null>(null);
  const [requests, setRequests] = useState<readonly AgentRequestResponse[]>([]);
  const [amendText, setAmendText] = useState<string | null>(null);
  const [amendReason, setAmendReason] = useState('');
  const [amended, setAmended] = useState<AmendPlanResponse | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmExpiry, setConfirmExpiry] = useState<string | null>(null);

  if (planQuery.isLoading) {
    return (
      <div className="stack" data-gap="4" data-testid="plan-page">
        <Skeleton lines={4} />
      </div>
    );
  }
  if (planResponse === undefined) {
    return (
      <div data-testid="plan-page">
        <EmptyState
          title="Plan not available"
          description={planQuery.isError ? problemTitle(planQuery.error) : 'No plan selected.'}
        />
      </div>
    );
  }

  const { plan } = planResponse;
  const workItemId = intakeQuery.data?.workItemId;
  const intakePath =
    slug === undefined
      ? `/intake/${planResponse.intakeRunId}`
      : `/ws/${slug}/intake/${planResponse.intakeRunId}`;
  const violations = countAgentRequestViolations(requests, plan);
  const blockingFindings = plan.intake.openBlockingQuestions;
  const approveBlockers: string[] = [];
  if (planResponse.status !== 'proposed') {
    approveBlockers.push(`the plan is ${planStatusLabel(planResponse.status).toLowerCase()}`);
  }
  if (planResponse.stale) {
    approveBlockers.push('the dossier changed after this plan was proposed');
  }
  if (blockingFindings > 0) {
    approveBlockers.push(
      `${blockingFindings} blocking finding${blockingFindings === 1 ? '' : 's'}`,
    );
  }
  if (violations > 0) {
    approveBlockers.push(
      `${violations} required agent${violations === 1 ? ' is' : 's are'} missing`,
    );
  }
  const approvalPayload = {
    planHash: planResponse.planHash,
    dossierHash: planResponse.dossierHash,
  };
  const agentKeyOptions = (plan.consideredAgents ?? []).map((entry) => entry.agent);

  const reportFailure = (error: unknown): void => {
    setActionError(problemTitle(error));
    if (isApiError(error) && RECOVERABLE_CODES.includes(error.code)) {
      void planQuery.refetch();
    }
  };

  const runApproval = async (): Promise<void> => {
    try {
      const approval = await createApproval.mutateAsync({
        action: 'plan.approve',
        payload: approvalPayload,
      });
      await approvePlan.mutateAsync({
        id: planResponse.id,
        planHash: planResponse.planHash,
        approvalId: approval.id,
      });
      setConfirmExpiry(null);
    } catch (error: unknown) {
      setConfirmExpiry(null);
      reportFailure(error);
    }
  };

  const submitAmend = async (): Promise<void> => {
    setFormError(null);
    setActionError(null);
    const text = amendText ?? JSON.stringify(plan, null, 2);
    const parsed = parseJson(OrchestrationPlanSchema, text);
    if (!parsed.ok) {
      setFormError(`The amended plan is not valid: ${parsed.error.message}`);
      return;
    }
    if (amendReason.trim().length === 0) {
      setFormError('Say why the plan is being amended.');
      return;
    }
    try {
      const result = await amendPlan.mutateAsync({
        id: planResponse.id,
        plan: parsed.value,
        reason: amendReason.trim(),
      });
      setAmended(result);
      setAmendText(null);
      setAmendReason('');
    } catch (error: unknown) {
      reportFailure(error);
    }
  };

  const addRequest = async (input: {
    readonly agentKey: string;
    readonly mode: AgentRequestResponse['mode'];
  }): Promise<void> => {
    if (workItemId === undefined) {
      setActionError('The work item for this plan is still loading.');
      return;
    }
    setActionError(null);
    try {
      const created = await createAgentRequest.mutateAsync({
        workItemId,
        agentKey: input.agentKey,
        mode: input.mode,
        scope: 'work_item',
      });
      setRequests((previous) => [...previous, created]);
    } catch (error: unknown) {
      reportFailure(error);
    }
  };

  const parsedDiff = amended === null ? null : parseUnifiedDiff(amended.diff);

  return (
    <div className="stack work-screen" data-gap="4" data-testid="plan-page">
      <header className="stack" data-gap="2">
        <div className="cluster" data-gap="2">
          <h2>Plan review</h2>
          <Badge tone={planStatusTone(planResponse.status)} data-testid="plan-status">
            {planStatusLabel(planResponse.status)}
          </Badge>
        </div>
        <p className="muted">
          Plan hash <code data-testid="plan-hash">{planResponse.planHash}</code>
        </p>
        <p className="muted">
          Built from dossier <code data-testid="plan-dossier-hash">{planResponse.dossierHash}</code>
        </p>
      </header>

      {planResponse.stale ? (
        <p role="alert" className="work-banner" data-tone="warning" data-testid="plan-stale-banner">
          The dossier changed after this plan was proposed. Rebuild the plan before approving.
        </p>
      ) : null}
      {actionError !== null ? (
        <p role="alert" className="work-banner" data-tone="danger" data-testid="plan-error">
          {actionError}
        </p>
      ) : null}

      <Card as="article" heading="Intake summary" data-testid="plan-intake-summary">
        <p>
          <Link to={intakePath}>Open intake</Link> · depth {plan.intake.depth} ·{' '}
          {plan.intake.openBlockingQuestions} open blocking question
          {plan.intake.openBlockingQuestions === 1 ? '' : 's'}
        </p>
        {plan.intake.assumptions.length > 0 ? (
          <ul>
            {plan.intake.assumptions.map((assumption) => (
              <li key={assumption}>{assumption}</li>
            ))}
          </ul>
        ) : null}
      </Card>

      <section className="stack" data-gap="3" aria-label="Agent graph">
        <h3>Agent graph</h3>
        <PlanGraph plan={plan} selectedStepId={selectedStepId} onSelectStep={setSelectedStepId} />
        <ol className="stack work-list" data-gap="2" aria-label="Plan steps">
          {plan.steps.map((step, index) => (
            <li
              key={step.id}
              className="work-row stack"
              data-gap="1"
              data-testid={`plan-step-${index}`}
            >
              <div className="cluster" data-gap="2">
                <strong>{step.role}</strong>
                <span className="muted">{step.blueprint}</span>
                <Badge>{step.harness ?? 'default harness'}</Badge>
                <Badge tone="info">{step.modelClass}</Badge>
              </div>
              <span className="muted">
                {step.dependsOn.length === 0
                  ? 'No dependencies'
                  : `Depends on ${step.dependsOn.join(', ')}`}
              </span>
            </li>
          ))}
        </ol>
      </section>

      <AgentRequests
        requests={requests}
        plan={plan}
        agentKeyOptions={agentKeyOptions}
        adding={createAgentRequest.isPending}
        onAdd={(input) => {
          void addRequest(input);
        }}
      />

      <section className="stack" data-gap="3" aria-label="Amend plan">
        <h3>Amend</h3>
        <Field label="Plan JSON">
          <Textarea
            rows={10}
            value={amendText ?? JSON.stringify(plan, null, 2)}
            data-testid="plan-amend-input"
            onChange={(event) => {
              setAmendText(event.target.value);
            }}
          />
        </Field>
        <Field label="Reason for the amendment">
          <Input
            value={amendReason}
            data-testid="plan-amend-reason"
            onChange={(event) => {
              setAmendReason(event.target.value);
            }}
          />
        </Field>
        {formError !== null ? (
          <p role="alert" data-testid="plan-amend-error">
            {formError}
          </p>
        ) : null}
        <div>
          <Button
            disabled={amendPlan.isPending}
            data-testid="plan-amend-submit"
            onClick={() => {
              void submitAmend();
            }}
          >
            Amend plan
          </Button>
        </div>
        {amended !== null ? (
          <div className="stack" data-gap="2" data-testid="plan-amend-diff">
            <p>
              New plan hash <code data-testid="plan-amend-hash">{amended.plan.planHash}</code>
            </p>
            {parsedDiff !== null && parsedDiff.ok ? (
              <DiffView
                diff={parsedDiff.value}
                headSha={amended.plan.planHash}
                findings={[]}
                onSelectFinding={() => undefined}
              />
            ) : (
              <pre>{amended.diff}</pre>
            )}
          </div>
        ) : null}
      </section>

      <div className="stack" data-gap="2">
        <div className="cluster" data-gap="2">
          <Button
            variant="primary"
            disabled={approveBlockers.length > 0 || approvePlan.isPending}
            data-testid="plan-approve"
            onClick={() => {
              setActionError(null);
              setConfirmExpiry(new Date(Date.now() + APPROVAL_TTL_MINUTES * 60_000).toISOString());
            }}
          >
            Approve plan
          </Button>
        </div>
        {approveBlockers.length > 0 ? (
          <p className="muted" data-testid="plan-approve-blockers">
            Approval is blocked: {approveBlockers.join('; ')}.
          </p>
        ) : null}
      </div>

      <ConfirmWriteDialog
        open={confirmExpiry !== null}
        action="plan.approve"
        destination=""
        payload={approvalPayload}
        payloadHash={hashPayload(approvalPayload)}
        expiresAt={confirmExpiry ?? new Date().toISOString()}
        summary={`Approve plan ${planResponse.planHash} built from dossier ${planResponse.dossierHash}.`}
        pending={createApproval.isPending || approvePlan.isPending}
        onConfirm={() => {
          void runApproval();
        }}
        onCancel={() => {
          setConfirmExpiry(null);
        }}
      />
    </div>
  );
}
