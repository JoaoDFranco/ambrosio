// SPDX-License-Identifier: Apache-2.0
/** Console UI primitives. Styled via design tokens only. */

import type { HTMLAttributes, ReactNode } from 'react';

export type CardProps = {
  as?: 'section' | 'article';
  heading?: string;
  children: ReactNode;
} & HTMLAttributes<HTMLElement>;

function joinClassNames(...parts: (string | undefined)[]): string {
  return parts.filter((part) => part !== undefined && part.length > 0).join(' ');
}

export function Card({
  as: Component = 'section',
  heading,
  children,
  className,
  ...rest
}: CardProps): React.JSX.Element {
  return (
    <Component className={joinClassNames('card', className)} {...rest}>
      {heading !== undefined ? <h2>{heading}</h2> : null}
      {children}
    </Component>
  );
}
