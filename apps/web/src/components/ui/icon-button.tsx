// SPDX-License-Identifier: Apache-2.0
/** Console UI primitives. Styled via design tokens only. */

import type { LucideIcon } from 'lucide-react';
import { forwardRef, type ButtonHTMLAttributes, type MouseEvent } from 'react';

import type { ButtonSize, ButtonVariant } from './button.js';
import { Spinner } from './spinner.js';

export type IconButtonProps = {
  label: string;
  icon: LucideIcon;
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'aria-label'>;

function joinClassNames(...parts: (string | undefined)[]): string {
  return parts.filter((part) => part !== undefined && part.length > 0).join(' ');
}

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  {
    label,
    icon: Icon,
    variant = 'secondary',
    size = 'md',
    loading = false,
    disabled = false,
    type = 'button',
    className,
    onClick,
    ...rest
  },
  ref,
): React.JSX.Element {
  const isDisabled = disabled || loading;

  const handleClick = (event: MouseEvent<HTMLButtonElement>): void => {
    if (isDisabled) {
      return;
    }
    onClick?.(event);
  };

  return (
    <button
      ref={ref}
      type={type}
      className={joinClassNames('icon-btn', className)}
      data-variant={variant}
      data-size={size}
      aria-label={label}
      disabled={isDisabled}
      aria-busy={loading ? true : undefined}
      onClick={handleClick}
      {...rest}
    >
      {loading ? <Spinner /> : <Icon aria-hidden="true" focusable="false" />}
    </button>
  );
});
