// SPDX-License-Identifier: Apache-2.0
/** Promotion through an approval: the confirmation dialog binds the payload hash before the write runs. */

import { hashPayload } from '@ambrosio/kernel';
import type { PromotionBlockedItem, TeamOutboxItem } from '@ambrosio/schemas';
import { useCallback, useState } from 'react';

import { usePromoteBrain } from '../../api/hooks/federation-v2';
import { useApprovedWrite } from '../catalogue/approved-write';

export type PromoteWrite = {
  readonly requestPromote: (
    scope: string,
    items: readonly TeamOutboxItem[],
    baseRev: number,
  ) => void;
  readonly dialog: React.JSX.Element;
  readonly error: string | null;
  /** Items the service refused in the most recent promotion, with the reason. */
  readonly blocked: readonly PromotionBlockedItem[];
};

/** Opens the confirmation for promoting items into a scope and runs the promotion with the issued approval. */
export function usePromoteWrite(): PromoteWrite {
  const promote = usePromoteBrain();
  const approved = useApprovedWrite();
  const [localError, setLocalError] = useState<string | null>(null);
  const [blocked, setBlocked] = useState<readonly PromotionBlockedItem[]>([]);

  const requestPromote = useCallback(
    (scope: string, items: readonly TeamOutboxItem[], baseRev: number): void => {
      const entries = items.map((item) => ({
        unitKey: item.unitKey,
        fromScope: item.sourceScope,
        toScope: scope,
        baseRev,
        payloadHash: item.payloadHash,
      }));
      if (
        entries.some((entry) => entry.fromScope === undefined || entry.payloadHash === undefined)
      ) {
        setLocalError(
          'The staged item has no payload hash or source scope yet, so it cannot be signed off.',
        );
        return;
      }
      setLocalError(null);
      entries.sort((left, right) =>
        left.unitKey < right.unitKey ? -1 : left.unitKey > right.unitKey ? 1 : 0,
      );
      const payload = { entries };
      approved.request({
        action: 'brain.promote',
        destination: scope,
        summary: `Promote ${items.length} item${items.length === 1 ? '' : 's'} into ${scope}.`,
        payload,
        run: async (approvalId) => {
          const result = await promote.mutateAsync({
            scope,
            items: entries.map((entry) => entry.unitKey),
            baseRev,
            payloadHash: hashPayload(payload),
            approvalId,
          });
          setBlocked(result.blocked);
          return result;
        },
      });
    },
    [approved, promote],
  );

  return { requestPromote, dialog: approved.dialog, error: localError ?? approved.error, blocked };
}
