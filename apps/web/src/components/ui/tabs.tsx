// SPDX-License-Identifier: Apache-2.0
/** Console UI primitives. Styled via design tokens only. */

import * as TabsPrimitive from '@radix-ui/react-tabs';
import { forwardRef, type ComponentPropsWithoutRef } from 'react';

export const Tabs = TabsPrimitive.Root;

function joinClassNames(...parts: (string | undefined)[]): string {
  return parts.filter((part) => part !== undefined && part.length > 0).join(' ');
}

export type TabsListProps = ComponentPropsWithoutRef<typeof TabsPrimitive.List> & {
  testId?: string;
};

export const TabsList = forwardRef<HTMLDivElement, TabsListProps>(function TabsList(
  { className, testId, ...rest },
  ref,
): React.JSX.Element {
  return (
    <TabsPrimitive.List
      ref={ref}
      className={joinClassNames('cluster', className)}
      data-gap="2"
      data-testid={testId}
      {...rest}
    />
  );
});

export type TabsTriggerProps = ComponentPropsWithoutRef<typeof TabsPrimitive.Trigger> & {
  testId?: string;
};

export const TabsTrigger = forwardRef<HTMLButtonElement, TabsTriggerProps>(function TabsTrigger(
  { className, testId, ...rest },
  ref,
): React.JSX.Element {
  return (
    <TabsPrimitive.Trigger
      ref={ref}
      className={joinClassNames('btn', className)}
      data-variant="ghost"
      data-size="sm"
      data-testid={testId}
      {...rest}
    />
  );
});

export type TabsContentProps = ComponentPropsWithoutRef<typeof TabsPrimitive.Content> & {
  testId?: string;
};

export const TabsContent = forwardRef<HTMLDivElement, TabsContentProps>(function TabsContent(
  { className, testId, ...rest },
  ref,
): React.JSX.Element {
  return (
    <TabsPrimitive.Content
      ref={ref}
      className={joinClassNames('stack', className)}
      data-gap="4"
      data-testid={testId}
      {...rest}
    />
  );
});
