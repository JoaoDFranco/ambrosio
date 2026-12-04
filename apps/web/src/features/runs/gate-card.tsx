// SPDX-License-Identifier: Apache-2.0
/** Run gate rendered by kind; external writes and pull request opening approve through a hash-bound dialog. */

/* eslint-disable react-refresh/only-export-components -- gate kind parsing is shared with the run page */

import { assertNever, hashPayload } from '@ambrosio/kernel';
import {
  APPROVAL_ACTIONS,
  APPROVAL_TTL_MINUTES,
  type ApprovalAction,
  type RunResponse,
} from '@ambrosio/schemas';
import { useState } from 'react';
import { Link } from 'react-router';

import { isApiError } from '../../api/errors';
import { useCreateApproval } from '../../api/hooks/platform';
import { useDecideGate } from '../../api/hooks/work';
import { ConfirmWriteDialog } from '../../components/ai/confirm-write-dialog';
import { Badge, type BadgeTone } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';

export const GATE_KINDS = [
  'spec_confirmation',
  'plan_approval',
  'plan_amendment',
  'pr_open',
  'external_write',
  'learning_approval',
] as const;

export type GateKind = (typeof GATE_KINDS)[number] | 'unknown';

export type RunGate = RunResponse['gates'][number];

export type GateDetails = {
  readonly action?: string;
  readonly destination?: string;
  readonly payload?: unknown;
  readonly payloadHash?: string;
};

export type GateCardProps = {
  readonly runId: string;
  readonly gate: RunGate;
  readonly kind: GateKind;
  readonly details?: GateDetails | undefined;
  readonly workspaceSlug?: string | undefined;
  readonly planId?: string | undefined;
  readonly intakeId?: string | undefined;
  readonly onProblem?: ((title: string, recoverable: boolean) => void) | undefined;
};

const RECOVERABLE_CODES: readonly string[] = ['approval_used', 'approval_invalid', 'stale'];

export function parseGateKind(value: unknown): GateKind {
  return GATE_KINDS.find((kind) => kind === value) ?? 'unknown';
}

function isApprovalAction(value: string | undefined): value is ApprovalAction {
  return APPROVAL_ACTIONS.some((action) => action === value);
}

function gateKindLabel(kind: GateKind): string {
  switch (kind) {
    case 'spec_confirmation':
      return 'Spec confirmation';
    case 'plan_approval':
      return 'Plan approval';
    case 'plan_amendment':
      return 'Plan amendment';
    case 'pr_open':
      return 'Open pull request';
    case 'external_write':
      return 'External write';
    case 'learning_approval':
      return 'Learning approval';
    case 'unknown':
      return 'Gate';
    default:
      return assertNever(kind);
  }
}

function gateStatusTone(status: RunGate['status']): BadgeTone {
  switch (status) {
    case 'pending':
      return 'warning';
    case 'approved':
      return 'success';
    case 'rejected':
      return 'danger';
    case 'stale':
      return 'neutral';
    default:
      return assertNever(status);
  }
}

type WritePlan = {
  readonly action: ApprovalAction;
  readonly destination: string;
  readonly payload: unknown;
};

function resolveWritePlan(kind: GateKind, details: GateDetails | undefined): WritePlan | null {
  switch (kind) {
    case 'external_write':
    case 'pr_open': {
      if (
        details === undefined ||
        details.payload === undefined ||
        details.destination === undefined ||
        details.destination.length === 0
      ) {
        return null;
      }
      const action = kind === 'pr_open' ? 'github.pr.create' : details.action;
      if (!isApprovalAction(action)) {
        return null;
      }
      const computedHash = hashPayload(details.payload);
      if (details.payloadHash !== undefined && details.payloadHash !== computedHash) {
        return null;
      }
      return { action, destination: details.destination, payload: details.payload };
    }
    case 'spec_confirmation':
    case 'plan_approval':
    case 'plan_amendment':
    case 'learning_approval':
    case 'unknown':
      return null;
    default:
      return assertNever(kind);
  }
}

export function GateCard({
  runId,
  gate,
  kind,
  details,
  workspaceSlug,
  planId,
  intakeId,
  onProblem,
}: GateCardProps): React.JSX.Element {
  const createApproval = useCreateApproval();
  const decideGate = useDecideGate();
  const [expiresAt, setExpiresAt] = useState<string | null>(null);

  const prefix = workspaceSlug === undefined ? '' : `/ws/${workspaceSlug}`;
  const writePlan = resolveWritePlan(kind, details);
  const pendingDecision = gate.status === 'pending';

  const report = (error: unknown): void => {
    const title = isApiError(error) ? error.title : 'The request failed. Try again in a moment.';
    const recoverable = isApiError(error) && RECOVERABLE_CODES.includes(error.code);
    onProblem?.(title, recoverable);
  };

  const approve = async (): Promise<void> => {
    if (writePlan === null) {
      return;
    }
    try {
      const approval = await createApproval.mutateAsync({
        action: writePlan.action,
        payload: writePlan.payload,
        ...(writePlan.destination.length > 0
          ? { binding: { destination: writePlan.destination } }
          : {}),
      });
      await decideGate.mutateAsync({
        id: runId,
        gateId: gate.id,
        decision: 'approved',
        approvalId: approval.id,
      });
      setExpiresAt(null);
    } catch (error: unknown) {
      setExpiresAt(null);
      report(error);
    }
  };

  const reject = async (): Promise<void> => {
    try {
      await decideGate.mutateAsync({ id: runId, gateId: gate.id, decision: 'rejected' });
    } catch (error: unknown) {
      report(error);
    }
  };

  const body = ((): React.JSX.Element | null => {
    switch (kind) {
      case 'external_write':
        return (
          <dl className="stack" data-gap="1">
            <div>
              <dt className="muted">Action</dt>
              <dd data-testid={`gate-card-${gate.id}-action`}>{details?.action ?? 'unknown'}</dd>
            </div>
            <div>
              <dt className="muted">Destination</dt>
              <dd>{details?.destination ?? 'unknown'}</dd>
            </div>
            <div>
              <dt className="muted">Payload hash</dt>
              <dd data-testid={`gate-card-${gate.id}-hash`}>
                {details?.payloadHash ??
                  (details?.payload === undefined ? 'unknown' : hashPayload(details.payload))}
              </dd>
            </div>
          </dl>
        );
      case 'pr_open':
        return writePlan === null ? (
          <p className="muted" data-testid={`gate-card-${gate.id}-read-only`}>
            The stored payload is missing or does not match its hash, so this gate is read-only.
          </p>
        ) : (
          <p className="muted">Opens the pull request after you confirm the exact payload.</p>
        );
      case 'plan_approval':
      case 'plan_amendment':
        return planId === undefined ? null : (
          <Link to={`${prefix}/plans/${planId}`} data-testid={`gate-card-${gate.id}-link`}>
            Review the plan
          </Link>
        );
      case 'spec_confirmation':
        return intakeId === undefined ? null : (
          <Link to={`${prefix}/intake/${intakeId}`} data-testid={`gate-card-${gate.id}-link`}>
            Review the intake
          </Link>
        );
      case 'learning_approval':
      case 'unknown':
        return null;
      default:
        return assertNever(kind);
    }
  })();

  return (
    <article className="work-row stack" data-gap="2" data-testid={`gate-card-${gate.id}`}>
      <div className="cluster" data-gap="2">
        <strong>{gate.label}</strong>
        <Badge>{gateKindLabel(kind)}</Badge>
        <Badge tone={gateStatusTone(gate.status)}>{gate.status}</Badge>
      </div>
      {body}
      {writePlan !== null && pendingDecision ? (
        <div className="cluster" data-gap="2">
          <Button
            size="sm"
            variant="primary"
            disabled={decideGate.isPending}
            data-testid={`gate-card-${gate.id}-approve`}
            onClick={() => {
              setExpiresAt(new Date(Date.now() + APPROVAL_TTL_MINUTES * 60_000).toISOString());
            }}
          >
            Review and approve
          </Button>
          <Button
            size="sm"
            disabled={decideGate.isPending}
            data-testid={`gate-card-${gate.id}-reject`}
            onClick={() => {
              void reject();
            }}
          >
            Reject
          </Button>
        </div>
      ) : null}
      {writePlan !== null ? (
        <ConfirmWriteDialog
          open={expiresAt !== null}
          action={writePlan.action}
          destination={writePlan.destination}
          payload={writePlan.payload}
          payloadHash={hashPayload(writePlan.payload)}
          expiresAt={expiresAt ?? new Date().toISOString()}
          summary={`Approve "${gate.label}" for this run.`}
          pending={createApproval.isPending || decideGate.isPending}
          onConfirm={() => {
            void approve();
          }}
          onCancel={() => {
            setExpiresAt(null);
          }}
        />
      ) : null}
    </article>
  );
}
