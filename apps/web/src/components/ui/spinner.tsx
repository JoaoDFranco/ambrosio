// SPDX-License-Identifier: Apache-2.0
/** Console UI primitives. Styled via design tokens only. */

import type { HTMLAttributes } from 'react';

export type SpinnerProps = {
  label?: string;
} & HTMLAttributes<HTMLSpanElement>;

function joinClassNames(...parts: (string | undefined)[]): string {
  return parts.filter((part) => part !== undefined && part.length > 0).join(' ');
}

export function Spinner({
  label = 'Loading',
  className,
  ...rest
}: SpinnerProps): React.JSX.Element {
  return (
    <span
      role="status"
      className={joinClassNames('spinner', className)}
      aria-label={label}
      {...rest}
    >
      <span className="sr-only" aria-hidden="true">
        {label}
      </span>
    </span>
  );
}
