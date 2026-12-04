// SPDX-License-Identifier: Apache-2.0
/** Console UI primitives. Styled via design tokens only. */

import type { HTMLAttributes } from 'react';

export type BadgeTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger' | 'accent';

export type BadgeProps = {
  tone?: BadgeTone;
} & HTMLAttributes<HTMLSpanElement>;

function joinClassNames(...parts: (string | undefined)[]): string {
  return parts.filter((part) => part !== undefined && part.length > 0).join(' ');
}

export function Badge({
  tone = 'neutral',
  className,
  children,
  ...rest
}: BadgeProps): React.JSX.Element {
  return (
    <span className={joinClassNames('badge', className)} data-tone={tone} {...rest}>
      {children}
    </span>
  );
}
