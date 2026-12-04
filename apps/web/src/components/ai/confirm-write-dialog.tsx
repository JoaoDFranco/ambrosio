// SPDX-License-Identifier: Apache-2.0
/** External write confirmation dialog. */

import { canonicalJson, hashPayload } from '@ambrosio/kernel';
import { APPROVAL_TTL_MINUTES, requiredBinding, type ApprovalAction } from '@ambrosio/schemas';
import { Copy } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { Button } from '../ui/button.js';
import { Dialog, DialogContent, DialogFooter } from '../ui/dialog.js';
import { IconButton } from '../ui/icon-button.js';

export type ConfirmWriteDialogProps = {
  open: boolean;
  action: ApprovalAction;
  destination: string;
  payload: unknown;
  payloadHash: string;
  expiresAt: string;
  headSha?: string;
  summary: string;
  onConfirm: (input: { payloadHash: string }) => void;
  onCancel: () => void;
  pending: boolean;
  now?: () => number;
};

function formatPayload(payload: unknown): string {
  try {
    const canonical = canonicalJson(payload);
    return JSON.stringify(JSON.parse(canonical) as unknown, null, 2);
  } catch {
    return String(payload);
  }
}

function formatCountdown(expiresAtMs: number, nowMs: number): string {
  const remainingMs = expiresAtMs - nowMs;
  if (remainingMs <= 0) {
    return 'Expired';
  }
  const totalSeconds = Math.ceil(remainingMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds.toString().padStart(2, '0')} remaining`;
}

function bindingMissing(action: ApprovalAction, destination: string, headSha?: string): boolean {
  const binding = requiredBinding(action);
  if (binding === 'destination') {
    return destination.trim().length === 0;
  }
  if (binding === 'headSha') {
    return headSha === undefined || headSha.trim().length === 0;
  }
  return false;
}

export function ConfirmWriteDialog({
  open,
  action,
  destination,
  payload,
  payloadHash,
  expiresAt,
  headSha,
  summary,
  onConfirm,
  onCancel,
  pending,
  now = Date.now,
}: ConfirmWriteDialogProps): React.JSX.Element {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmedRef = useRef(false);
  const [nowMs, setNowMs] = useState(() => now());
  const [copyError, setCopyError] = useState<string | null>(null);

  const payloadText = useMemo(() => formatPayload(payload), [payload]);

  const computedHash = useMemo((): string | null => {
    try {
      return hashPayload(payload);
    } catch {
      return null;
    }
  }, [payload]);

  const expiresAtMs = useMemo((): number => {
    const parsed = Date.parse(expiresAt);
    return Number.isNaN(parsed) ? 0 : parsed;
  }, [expiresAt]);

  useEffect(() => {
    if (!open) {
      return undefined;
    }
    setNowMs(now());
    const timer = window.setInterval(() => {
      setNowMs(now());
    }, 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, [open, expiresAt, now]);

  const hashMismatch = computedHash === null || computedHash !== payloadHash;
  const expired = nowMs >= expiresAtMs;
  const missingBinding = bindingMissing(action, destination, headSha);
  const confirmDisabled = hashMismatch || expired || pending || missingBinding;

  const handleCopyPayload = useCallback(async (): Promise<void> => {
    setCopyError(null);
    if (navigator.clipboard?.writeText === undefined) {
      setCopyError('Copy failed');
      return;
    }
    try {
      await navigator.clipboard.writeText(payloadText);
    } catch {
      setCopyError('Copy failed');
    }
  }, [payloadText]);

  const handleConfirm = useCallback((): void => {
    if (confirmDisabled || confirmedRef.current) {
      return;
    }
    confirmedRef.current = true;
    onConfirm({ payloadHash });
  }, [confirmDisabled, onConfirm, payloadHash]);

  useEffect(() => {
    if (!open) {
      confirmedRef.current = false;
    }
  }, [open]);

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          onCancel();
        }
      }}
    >
      <DialogContent
        title="Confirm external write"
        description={summary}
        testId="confirm-write-dialog"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          cancelRef.current?.focus();
        }}
      >
        <div className="confirm-write">
          <p className="confirm-write-destination">
            <strong>Action:</strong> {action}
          </p>
          <p className="confirm-write-destination">
            <strong>Destination:</strong> {destination}
          </p>
          {headSha !== undefined ? (
            <p className="confirm-write-destination">
              <strong>Head SHA:</strong> {headSha}
            </p>
          ) : null}
          <p className="confirm-write-hash">
            <strong>Payload hash:</strong> {payloadHash}
          </p>
          <p className="muted">
            Approval expires in {APPROVAL_TTL_MINUTES} minutes (
            {formatCountdown(expiresAtMs, nowMs)})
          </p>
          {action === 'github.review.colleague' ? (
            <p className="muted">Review event: COMMENT, bound to head {headSha ?? 'unknown'}</p>
          ) : null}
          {action === 'slack.post' ? (
            <p className="muted">Bound to destination {destination}</p>
          ) : null}
          {hashMismatch ? (
            <p role="alert">
              The payload changed and must be re-approved before you can confirm this write.
            </p>
          ) : null}
          <pre className="confirm-write-payload">{payloadText}</pre>
          <IconButton label="Copy payload" icon={Copy} onClick={() => void handleCopyPayload()} />
          {copyError !== null ? (
            <span className="muted" role="status">
              {copyError}
            </span>
          ) : null}
        </div>
        <DialogFooter>
          <Button type="button" ref={cancelRef} onClick={onCancel}>
            Cancel
          </Button>
          <Button
            type="button"
            variant="primary"
            disabled={confirmDisabled}
            onClick={handleConfirm}
          >
            Confirm
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
