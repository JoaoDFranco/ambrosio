// SPDX-License-Identifier: Apache-2.0
/** Console UI primitives. Styled via design tokens only. */

import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';

export type EmptyStateProps = {
  title: string;
  description?: string;
  icon?: LucideIcon;
  action?: ReactNode;
  testId?: string;
};

export function EmptyState({
  title,
  description,
  icon: Icon,
  action,
  testId,
}: EmptyStateProps): React.JSX.Element {
  return (
    <div className="chat-empty" data-testid={testId}>
      {Icon !== undefined ? <Icon aria-hidden="true" focusable="false" /> : null}
      <h2 className="chat-empty-title">{title}</h2>
      {description !== undefined ? <p className="muted">{description}</p> : null}
      {action !== undefined ? (
        <div className="cluster" data-gap="4">
          {action}
        </div>
      ) : null}
    </div>
  );
}
