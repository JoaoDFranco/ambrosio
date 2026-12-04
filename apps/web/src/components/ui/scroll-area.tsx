// SPDX-License-Identifier: Apache-2.0
/** Console UI primitives. Styled via design tokens only. */

import * as ScrollAreaPrimitive from '@radix-ui/react-scroll-area';
import type { ReactNode } from 'react';

export type ScrollAreaProps = {
  children: ReactNode;
  className?: string;
  testId?: string;
};

function joinClassNames(...parts: (string | undefined)[]): string {
  return parts.filter((part) => part !== undefined && part.length > 0).join(' ');
}

export function ScrollArea({ children, className, testId }: ScrollAreaProps): React.JSX.Element {
  return (
    <ScrollAreaPrimitive.Root className={joinClassNames('panel', className)} data-testid={testId}>
      <ScrollAreaPrimitive.Viewport
        style={{
          width: '100%',
          height: '100%',
          maxHeight: 'inherit',
        }}
      >
        {children}
      </ScrollAreaPrimitive.Viewport>
      <ScrollAreaPrimitive.Scrollbar orientation="vertical">
        <ScrollAreaPrimitive.Thumb />
      </ScrollAreaPrimitive.Scrollbar>
    </ScrollAreaPrimitive.Root>
  );
}
