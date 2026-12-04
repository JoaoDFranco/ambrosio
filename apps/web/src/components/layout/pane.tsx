// SPDX-License-Identifier: Apache-2.0
import type { ReactNode } from 'react';

import { COPY } from '../../lib/copy.js';
import { Button } from '../ui/button.js';
import { EmptyState } from '../ui/empty-state.js';
import { ScrollArea } from '../ui/scroll-area.js';
import { Skeleton } from '../ui/skeleton.js';

export type PaneStatus = 'loading' | 'empty' | 'error' | 'ready';

export type PaneProps = {
  title: string;
  actions?: ReactNode;
  status: PaneStatus;
  empty?: {
    title: string;
    description?: string;
  };
  error?: {
    message: string;
  };
  onRetry?: () => void;
  children?: ReactNode;
};

export function Pane({
  title,
  actions,
  status,
  empty,
  error,
  onRetry,
  children,
}: PaneProps): React.JSX.Element {
  const emptyTitle = empty?.title ?? COPY.error.notFound;
  const emptyDescription = empty?.description ?? COPY.empty.queue;
  const errorMessage = error?.message ?? COPY.error.default;

  return (
    <>
      <header className="pane-header">
        <h1>{title}</h1>
        {actions !== undefined ? (
          <div className="cluster" data-gap="2">
            {actions}
          </div>
        ) : null}
      </header>
      <div className="pane-body">
        {status === 'loading' ? <Skeleton lines={4} testId="pane-loading" /> : null}
        {status === 'empty' ? (
          <EmptyState title={emptyTitle} description={emptyDescription} testId="pane-empty" />
        ) : null}
        {status === 'error' ? (
          <div role="alert" data-testid="pane-error">
            <p>{errorMessage}</p>
            {onRetry !== undefined ? (
              <Button type="button" variant="secondary" onClick={onRetry}>
                Retry
              </Button>
            ) : null}
          </div>
        ) : null}
        {status === 'ready' ? <ScrollArea testId="pane-scroll">{children}</ScrollArea> : null}
      </div>
    </>
  );
}
