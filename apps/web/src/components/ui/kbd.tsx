// SPDX-License-Identifier: Apache-2.0
/** Console UI primitives. Styled via design tokens only. */

/* eslint-disable react-refresh/only-export-components -- platform helper is part of the public API */

import type { HTMLAttributes, ReactNode } from 'react';

export function getPlatformModifierKey(): 'Cmd' | 'Ctrl' {
  if (typeof navigator === 'undefined') {
    return 'Ctrl';
  }
  const platform = navigator.platform ?? '';
  const userAgent = navigator.userAgent ?? '';
  if (/Mac|iPhone|iPad|iPod/.test(platform) || /Mac OS/.test(userAgent)) {
    return 'Cmd';
  }
  return 'Ctrl';
}

export type KbdProps = {
  children: ReactNode;
  showModifier?: boolean;
} & HTMLAttributes<HTMLElement>;

function joinClassNames(...parts: (string | undefined)[]): string {
  return parts.filter((part) => part !== undefined && part.length > 0).join(' ');
}

export function Kbd({
  children,
  showModifier = false,
  className,
  ...rest
}: KbdProps): React.JSX.Element {
  const modifier = showModifier ? getPlatformModifierKey() : null;

  return (
    <kbd className={joinClassNames('kbd', className)} {...rest}>
      {modifier !== null ? `${modifier}+` : null}
      {children}
    </kbd>
  );
}
