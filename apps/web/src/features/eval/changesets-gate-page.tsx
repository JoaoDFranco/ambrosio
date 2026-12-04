// SPDX-License-Identifier: Apache-2.0
/** Changeset gate: staged, published and reverted changesets with their gate outcome and controls. */

import { assertNever, hashPayload } from '@ambrosio/kernel';
import {
  APPROVAL_TTL_MINUTES,
  type Changeset,
  type ChangesetStatus,
  type GateOutcome,
} from '@ambrosio/schemas';
import { useCallback, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router';

import { isApiError } from '../../api/errors';
import {
  useChangesets,
  useGateChangeset,
  usePublishChangeset,
  useRevertChangeset,
} from '../../api/hooks/eval-v2';
import { useCreateApproval } from '../../api/hooks/platform';
import { ConfirmWriteDialog } from '../../components/ai/confirm-write-dialog';
import { Badge, type BadgeTone } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { EmptyState } from '../../components/ui/empty-state';
import { Skeleton } from '../../components/ui/skeleton';
import { Textarea } from '../../components/ui/textarea';

const SAFETY_BLOCK_TEXT = 'Safety blocks cannot be overridden.';
const CHANGED_MESSAGE = 'This changeset changed; review it again.';
const BASE_CHANGED_MESSAGE =
  'A unit changed after this changeset was staged; the list was refreshed, so review it again.';
const SUPPORT_WITHDRAWN_MESSAGE =
  'Support for a staged revision was withdrawn; the list was refreshed, so review it again.';

function statusTone(status: ChangesetStatus): BadgeTone {
  switch (status) {
    case 'staged':
      return 'info';
    case 'published':
      return 'success';
    case 'blocked':
      return 'danger';
    case 'reverted':
    case 'abandoned':
      return 'neutral';
    default:
      return assertNever(status);
  }
}

function gateLabel(outcome: GateOutcome | null): string {
  if (outcome === null) {
    return 'not gated';
  }
  switch (outcome) {
    case 'pass':
      return 'pass';
    case 'quality_block':
      return 'quality block';
    case 'safety_block':
      return 'safety block';
    default:
      return assertNever(outcome);
  }
}

function gateTone(outcome: GateOutcome | null): BadgeTone {
  if (outcome === null) {
    return 'neutral';
  }
  switch (outcome) {
    case 'pass':
      return 'success';
    case 'quality_block':
      return 'warning';
    case 'safety_block':
      return 'danger';
    default:
      return assertNever(outcome);
  }
}

type PendingOverride = {
  readonly changeset: Changeset;
  readonly reason: string;
  readonly payload: {
    readonly changesetId: string;
    readonly batchHash: string;
    readonly reason: string;
  };
  readonly payloadHash: string;
  readonly expiresAt: string;
};

type RowProps = {
  readonly changeset: Changeset;
  readonly workspaceSlug: string | undefined;
  readonly failingQuestions: readonly string[] | undefined;
  readonly busy: boolean;
  readonly onGate: (id: string) => void;
  readonly onPublish: (id: string) => void;
  readonly onOverride: (changeset: Changeset, reason: string) => void;
  readonly onRevert: (id: string) => void;
};

function ChangesetRow({
  changeset,
  workspaceSlug,
  failingQuestions,
  busy,
  onGate,
  onPublish,
  onOverride,
  onRevert,
}: RowProps): React.JSX.Element {
  const [reason, setReason] = useState('');
  const [confirmingRevert, setConfirmingRevert] = useState(false);
  const { id, status, gateOutcome } = changeset;
  const reportHref =
    workspaceSlug === undefined ? '/eval' : `/ws/${workspaceSlug}/eval?changeset=${id}`;
  const staged = status === 'staged';
  const overridable = (staged || status === 'blocked') && gateOutcome === 'quality_block';
  const trimmedReason = reason.trim();

  return (
    <li className="work-row stack" data-gap="3" data-testid={`changeset-${id}`}>
      <div className="cluster" data-gap="2" data-wrap="true">
        <Badge tone={statusTone(status)} data-testid={`changeset-status-${id}`}>
          {status}
        </Badge>
        <Badge tone={gateTone(gateOutcome)} data-testid={`changeset-gate-${id}`}>
          {gateLabel(gateOutcome)}
        </Badge>
        <span className="muted">
          {changeset.proposalIds.length} {changeset.proposalIds.length === 1 ? 'unit' : 'units'}
        </span>
        {gateOutcome === null ? null : (
          <Link to={reportHref} data-testid={`changeset-report-${id}`}>
            Gate report
          </Link>
        )}
      </div>

      <details>
        <summary>Details</summary>
        <dl className="stack" data-gap="1">
          <dt>Batch hash</dt>
          <dd>
            <code>{changeset.batchHash}</code>
          </dd>
          <dt>Created</dt>
          <dd>{changeset.createdAt}</dd>
          {changeset.publishedAt !== null ? (
            <>
              <dt>Published</dt>
              <dd>{changeset.publishedAt}</dd>
            </>
          ) : null}
        </dl>
      </details>

      {failingQuestions !== undefined && failingQuestions.length > 0 ? (
        <div data-testid={`changeset-failing-${id}`}>
          <p>Failing questions</p>
          <ul>
            {failingQuestions.map((question) => (
              <li key={question}>{question}</li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="cluster" data-gap="2" data-wrap="true">
        {staged && gateOutcome === null ? (
          <Button
            type="button"
            data-testid={`changeset-run-gate-${id}`}
            disabled={busy}
            onClick={() => {
              onGate(id);
            }}
          >
            Run gate
          </Button>
        ) : null}
        {staged && gateOutcome === 'pass' ? (
          <Button
            type="button"
            variant="primary"
            data-testid={`changeset-publish-${id}`}
            disabled={busy}
            onClick={() => {
              onPublish(id);
            }}
          >
            Publish
          </Button>
        ) : null}
        {status === 'published' ? (
          <Button
            type="button"
            data-testid={`changeset-revert-${id}`}
            disabled={busy}
            onClick={() => {
              setConfirmingRevert(true);
            }}
          >
            Revert
          </Button>
        ) : null}
      </div>

      {confirmingRevert ? (
        <div className="stack" data-gap="2" role="group" aria-label="Confirm revert">
          <p>
            Revert this changeset? This stages a new revert changeset that restores the earlier
            revisions. Nothing is deleted, and the revert changeset still has to pass the gate
            before it is published.
          </p>
          <div className="cluster" data-gap="2">
            <Button
              type="button"
              variant="primary"
              data-testid={`changeset-revert-confirm-${id}`}
              disabled={busy}
              onClick={() => {
                setConfirmingRevert(false);
                onRevert(id);
              }}
            >
              Confirm revert
            </Button>
            <Button
              type="button"
              data-testid={`changeset-revert-cancel-${id}`}
              onClick={() => {
                setConfirmingRevert(false);
              }}
            >
              Cancel
            </Button>
          </div>
        </div>
      ) : null}

      {overridable ? (
        <div className="stack" data-gap="2">
          <label className="stack" data-gap="1">
            <span>Reason for overriding the quality block</span>
            <Textarea
              data-testid={`changeset-reason-${id}`}
              value={reason}
              onChange={(event) => {
                setReason(event.target.value);
              }}
            />
          </label>
          <Button
            type="button"
            data-testid={`changeset-override-${id}`}
            disabled={busy || trimmedReason.length === 0}
            onClick={() => {
              onOverride(changeset, trimmedReason);
            }}
          >
            Publish with override
          </Button>
        </div>
      ) : null}

      {gateOutcome === 'safety_block' ? (
        <div className="stack" data-gap="1">
          <Button type="button" data-testid={`changeset-override-${id}`} disabled>
            Publish with override
          </Button>
          <p className="muted" data-testid={`changeset-safety-note-${id}`}>
            {SAFETY_BLOCK_TEXT}
          </p>
        </div>
      ) : null}
    </li>
  );
}

/** Lists changesets with gate outcomes and the publish, override and revert controls. */
export function ChangesetsGatePage(): React.JSX.Element {
  const params = useParams();
  const workspaceSlug = params['slug'];
  const changesets = useChangesets();
  const gate = useGateChangeset();
  const publish = usePublishChangeset();
  const revert = useRevertChangeset();
  const createApproval = useCreateApproval();

  const [notice, setNotice] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingOverride | null>(null);
  const [failing, setFailing] = useState<Readonly<Record<string, readonly string[]>>>({});

  const items = useMemo(() => changesets.data?.items ?? [], [changesets.data]);
  const blocked = items.filter(
    (item) => item.gateOutcome === 'quality_block' || item.gateOutcome === 'safety_block',
  ).length;
  const busy = gate.isPending || publish.isPending || revert.isPending || createApproval.isPending;

  const fail = useCallback(
    (error: unknown): void => {
      if (isApiError(error) && error.status === 409) {
        void changesets.refetch();
        if (error.code === 'base_revision_changed') {
          setNotice(BASE_CHANGED_MESSAGE);
        } else if (error.details?.['reason'] === 'support_withdrawn') {
          setNotice(SUPPORT_WITHDRAWN_MESSAGE);
        } else {
          setNotice(CHANGED_MESSAGE);
        }
        return;
      }
      setNotice(isApiError(error) ? error.title : 'The request failed.');
    },
    [changesets],
  );

  const handleGate = useCallback(
    (id: string): void => {
      setNotice(null);
      gate.mutate(id, {
        onSuccess: (response) => {
          setFailing((previous) => ({ ...previous, [id]: response.failingQuestions }));
          setNotice(`Gate finished: ${gateLabel(response.outcome)}.`);
        },
        onError: fail,
      });
    },
    [fail, gate],
  );

  const handlePublish = useCallback(
    (id: string): void => {
      setNotice(null);
      publish.mutate(
        { id, request: {} },
        {
          onSuccess: () => {
            setNotice('Changeset published.');
          },
          onError: fail,
        },
      );
    },
    [fail, publish],
  );

  const handleOverride = useCallback((changeset: Changeset, reason: string): void => {
    if (changeset.gateOutcome !== 'quality_block') {
      return;
    }
    const payload = { changesetId: changeset.id, batchHash: changeset.batchHash, reason };
    setPending({
      changeset,
      reason,
      payload,
      payloadHash: hashPayload(payload),
      expiresAt: new Date(Date.now() + APPROVAL_TTL_MINUTES * 60_000).toISOString(),
    });
  }, []);

  const handleConfirmOverride = useCallback((): void => {
    if (pending === null) {
      return;
    }
    const current = pending;
    void (async (): Promise<void> => {
      try {
        const approval = await createApproval.mutateAsync({
          action: 'changeset.override_quality',
          payload: current.payload,
          binding: {},
        });
        await publish.mutateAsync({
          id: current.changeset.id,
          request: { approvalId: approval.id, reason: current.reason },
        });
        setNotice('Changeset published with a quality override.');
      } catch (error: unknown) {
        fail(error);
      } finally {
        setPending(null);
      }
    })();
  }, [createApproval, fail, pending, publish]);

  const handleRevert = useCallback(
    (id: string): void => {
      setNotice(null);
      revert.mutate(id, {
        onSuccess: () => {
          setNotice('Revert changeset staged.');
        },
        onError: fail,
      });
    },
    [fail, revert],
  );

  return (
    <div className="stack" data-gap="4" data-testid="changesets-page">
      <header className="stack" data-gap="2">
        <h1>Changesets</h1>
        <p className="muted" data-testid="changesets-headline">
          {items.length} {items.length === 1 ? 'changeset' : 'changesets'}, {blocked} blocked by the
          gate.
        </p>
      </header>

      <p role="status" aria-live="polite" data-testid="changesets-status">
        {notice ?? ''}
      </p>

      {changesets.isLoading ? <Skeleton lines={4} /> : null}
      {changesets.isError ? <p role="alert">{changesets.error.title}</p> : null}
      {changesets.isSuccess && items.length === 0 ? (
        <EmptyState
          title="No changesets"
          description="Accepted proposals are grouped into changesets that wait here for the gate."
        />
      ) : null}

      <ul className="stack" data-gap="3">
        {items.map((changeset) => (
          <ChangesetRow
            key={changeset.id}
            changeset={changeset}
            workspaceSlug={workspaceSlug}
            failingQuestions={failing[changeset.id]}
            busy={busy}
            onGate={handleGate}
            onPublish={handlePublish}
            onOverride={handleOverride}
            onRevert={handleRevert}
          />
        ))}
      </ul>

      <ConfirmWriteDialog
        open={pending !== null}
        action="changeset.override_quality"
        destination={pending === null ? '' : `Knowledge base changeset ${pending.changeset.id}`}
        payload={pending?.payload ?? {}}
        payloadHash={pending?.payloadHash ?? ''}
        expiresAt={pending?.expiresAt ?? new Date().toISOString()}
        summary={
          pending === null
            ? ''
            : `Publish changeset ${pending.changeset.id} (${pending.changeset.batchHash}) despite a quality block. Reason: ${pending.reason}`
        }
        pending={createApproval.isPending || publish.isPending}
        onConfirm={handleConfirmOverride}
        onCancel={() => {
          setPending(null);
        }}
      />
    </div>
  );
}
