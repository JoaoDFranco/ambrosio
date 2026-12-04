// SPDX-License-Identifier: Apache-2.0
/** Shared flow that binds one external write to a payload-hash approval before it runs. */

import { hashPayload } from '@ambrosio/kernel';
import { APPROVAL_TTL_MINUTES, type ApprovalAction, type ApprovalBinding } from '@ambrosio/schemas';
import { useCallback, useState } from 'react';

import { isApiError } from '../../api/errors';
import { useCreateApproval } from '../../api/hooks/platform';
import { ConfirmWriteDialog } from '../../components/ai/confirm-write-dialog';

export type ApprovedWrite = {
  readonly action: ApprovalAction;
  readonly destination: string;
  readonly summary: string;
  readonly payload: unknown;
  readonly binding?: ApprovalBinding;
  readonly run: (approvalId: string) => Promise<unknown>;
};

type PendingWrite = ApprovedWrite & {
  readonly payloadHash: string;
  readonly expiresAt: string;
};

export type ApprovedWriteControls = {
  readonly request: (write: ApprovedWrite) => void;
  readonly dialog: React.JSX.Element;
  readonly error: string | null;
};

function messageOf(error: unknown): string {
  if (isApiError(error)) {
    return error.detail ?? error.title;
  }
  return error instanceof Error && error.message.length > 0
    ? error.message
    : 'The write could not be completed.';
}

/** Opens the confirmation dialog for a write and runs it with the issued approval id on confirm. */
export function useApprovedWrite(): ApprovedWriteControls {
  const createApproval = useCreateApproval();
  const [pending, setPending] = useState<PendingWrite | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const request = useCallback((write: ApprovedWrite): void => {
    setError(null);
    setPending({
      ...write,
      payloadHash: hashPayload(write.payload),
      expiresAt: new Date(Date.now() + APPROVAL_TTL_MINUTES * 60_000).toISOString(),
    });
  }, []);

  const confirm = useCallback((): void => {
    if (pending === null) {
      return;
    }
    setBusy(true);
    void (async (): Promise<void> => {
      try {
        const approval = await createApproval.mutateAsync({
          action: pending.action,
          payload: pending.payload,
          ...(pending.binding === undefined ? {} : { binding: pending.binding }),
        });
        await pending.run(approval.id);
        setError(null);
      } catch (cause) {
        setError(messageOf(cause));
      } finally {
        setBusy(false);
        setPending(null);
      }
    })();
  }, [createApproval, pending]);

  const dialog = (
    <ConfirmWriteDialog
      open={pending !== null}
      action={pending?.action ?? 'agent.trust'}
      destination={pending?.destination ?? ''}
      payload={pending?.payload ?? {}}
      payloadHash={pending?.payloadHash ?? ''}
      expiresAt={pending?.expiresAt ?? new Date(0).toISOString()}
      summary={pending?.summary ?? ''}
      pending={busy}
      onConfirm={confirm}
      onCancel={() => {
        setPending(null);
      }}
    />
  );

  return { request, dialog, error };
}
