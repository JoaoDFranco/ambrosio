// SPDX-License-Identifier: Apache-2.0
/** Console UI primitives. Styled via design tokens only. */

import * as TooltipPrimitive from '@radix-ui/react-tooltip';
import { isValidElement, type ReactNode } from 'react';

export const TooltipProvider = TooltipPrimitive.Provider;

export type TooltipProps = {
  content: ReactNode;
  children: ReactNode;
  testId?: string;
};

export function Tooltip({ content, children, testId }: TooltipProps): React.JSX.Element {
  const trigger = isValidElement(children) ? children : <span>{children}</span>;

  return (
    <TooltipPrimitive.Root>
      <TooltipPrimitive.Trigger asChild>{trigger}</TooltipPrimitive.Trigger>
      <TooltipPrimitive.Portal>
        <TooltipPrimitive.Content className="tooltip-content" data-testid={testId}>
          {content}
        </TooltipPrimitive.Content>
      </TooltipPrimitive.Portal>
    </TooltipPrimitive.Root>
  );
}
