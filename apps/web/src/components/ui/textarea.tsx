// SPDX-License-Identifier: Apache-2.0
/** Console UI primitives. Styled via design tokens only. */

import { forwardRef, type TextareaHTMLAttributes } from 'react';

import { useOptionalFieldControl } from './field.js';

export type TextareaProps = TextareaHTMLAttributes<HTMLTextAreaElement>;

function joinClassNames(...parts: (string | undefined)[]): string {
  return parts.filter((part) => part !== undefined && part.length > 0).join(' ');
}

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(function Textarea(
  {
    className,
    rows = 3,
    id,
    'aria-describedby': ariaDescribedBy,
    'aria-invalid': ariaInvalid,
    'aria-required': ariaRequired,
    ...rest
  },
  ref,
): React.JSX.Element {
  const field = useOptionalFieldControl();

  return (
    <textarea
      ref={ref}
      id={id ?? field?.id}
      rows={rows}
      className={joinClassNames('textarea', className)}
      aria-describedby={ariaDescribedBy ?? field?.['aria-describedby']}
      aria-invalid={ariaInvalid ?? field?.['aria-invalid']}
      aria-required={ariaRequired ?? field?.['aria-required']}
      {...rest}
    />
  );
});
