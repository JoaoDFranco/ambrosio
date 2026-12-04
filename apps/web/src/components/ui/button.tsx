// SPDX-License-Identifier: Apache-2.0
/** Console UI primitives. Styled via design tokens only. */

import { forwardRef, type ButtonHTMLAttributes, type MouseEvent } from 'react';

import { Spinner } from './spinner.js';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
export type ButtonSize = 'sm' | 'md';

export type ButtonProps = {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
} & ButtonHTMLAttributes<HTMLButtonElement>;

function joinClassNames(...parts: (string | undefined)[]): string {
  return parts.filter((part) => part !== undefined && part.length > 0).join(' ');
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  {
    variant = 'secondary',
    size = 'md',
    loading = false,
    disabled = false,
    type = 'button',
    className,
    onClick,
    children,
    ...rest
  },
  ref,
): React.JSX.Element {
  const isDisabled = disabled || loading;
  const loadingAriaLabel =
    loading && typeof children === 'string' && children.length > 0 ? children : undefined;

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
      className={joinClassNames('btn', className)}
      data-variant={variant}
      data-size={size}
      disabled={isDisabled}
      aria-busy={loading ? true : undefined}
      aria-label={loadingAriaLabel}
      onClick={handleClick}
      {...rest}
    >
      {loading ? <Spinner /> : null}
      {children}
    </button>
  );
});
