// SPDX-License-Identifier: Apache-2.0
/** Console UI primitives. Styled via design tokens only. */

import * as DropdownMenuPrimitive from '@radix-ui/react-dropdown-menu';
import type { ComponentPropsWithoutRef } from 'react';

export const DropdownMenu = DropdownMenuPrimitive.Root;
export const DropdownMenuTrigger = DropdownMenuPrimitive.Trigger;

function joinClassNames(...parts: (string | undefined)[]): string {
  return parts.filter((part) => part !== undefined && part.length > 0).join(' ');
}

export type DropdownMenuContentProps = ComponentPropsWithoutRef<
  typeof DropdownMenuPrimitive.Content
> & {
  testId?: string;
};

export function DropdownMenuContent({
  className,
  testId,
  ...rest
}: DropdownMenuContentProps): React.JSX.Element {
  return (
    <DropdownMenuPrimitive.Portal>
      <DropdownMenuPrimitive.Content
        className={joinClassNames('menu-content', className)}
        data-testid={testId}
        {...rest}
      />
    </DropdownMenuPrimitive.Portal>
  );
}

export type DropdownMenuItemProps = ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Item> & {
  testId?: string;
};

export function DropdownMenuItem({
  className,
  testId,
  ...rest
}: DropdownMenuItemProps): React.JSX.Element {
  return (
    <DropdownMenuPrimitive.Item
      className={joinClassNames('select-item', className)}
      data-testid={testId}
      {...rest}
    />
  );
}

export type DropdownMenuLabelProps = ComponentPropsWithoutRef<
  typeof DropdownMenuPrimitive.Label
> & {
  testId?: string;
};

export function DropdownMenuLabel({
  className,
  testId,
  ...rest
}: DropdownMenuLabelProps): React.JSX.Element {
  return (
    <DropdownMenuPrimitive.Label
      className={joinClassNames('sidebar-section-label', className)}
      data-testid={testId}
      {...rest}
    />
  );
}

export type DropdownMenuSeparatorProps = ComponentPropsWithoutRef<
  typeof DropdownMenuPrimitive.Separator
>;

export function DropdownMenuSeparator({
  className,
  ...rest
}: DropdownMenuSeparatorProps): React.JSX.Element {
  return (
    <DropdownMenuPrimitive.Separator
      className={className}
      style={{
        height: 'var(--bw)',
        margin: 'var(--sp-2) var(--sp-0)',
        backgroundColor: 'var(--c-border-subtle)',
      }}
      {...rest}
    />
  );
}
