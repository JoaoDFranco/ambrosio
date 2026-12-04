// SPDX-License-Identifier: Apache-2.0
/** Console UI primitives. Styled via design tokens only. */

import * as DialogPrimitive from '@radix-ui/react-dialog';
import type { ComponentPropsWithoutRef, ReactNode } from 'react';

export const Dialog = DialogPrimitive.Root;
export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogClose = DialogPrimitive.Close;

function joinClassNames(...parts: (string | undefined)[]): string {
  return parts.filter((part) => part !== undefined && part.length > 0).join(' ');
}

export type DialogContentProps = {
  title: string;
  description?: string;
  testId?: string;
  children?: ReactNode;
} & Omit<ComponentPropsWithoutRef<typeof DialogPrimitive.Content>, 'title'>;

export function DialogContent({
  title,
  description,
  testId,
  children,
  className,
  ...rest
}: DialogContentProps): React.JSX.Element {
  return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay className="dialog-overlay" />
      <DialogPrimitive.Content
        className={joinClassNames('dialog-content', className)}
        data-testid={testId}
        {...rest}
      >
        <DialogHeader>
          <DialogPrimitive.Title>{title}</DialogPrimitive.Title>
          {description !== undefined ? (
            <DialogPrimitive.Description className="muted">
              {description}
            </DialogPrimitive.Description>
          ) : null}
        </DialogHeader>
        {children}
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  );
}

export type DialogHeaderProps = {
  children: ReactNode;
  className?: string;
};

export function DialogHeader({ children, className }: DialogHeaderProps): React.JSX.Element {
  return (
    <div className={joinClassNames('stack', className)} data-gap="2">
      {children}
    </div>
  );
}

export type DialogFooterProps = {
  children: ReactNode;
  className?: string;
};

export function DialogFooter({ children, className }: DialogFooterProps): React.JSX.Element {
  return (
    <div className={joinClassNames('cluster', className)} data-gap="4">
      {children}
    </div>
  );
}
