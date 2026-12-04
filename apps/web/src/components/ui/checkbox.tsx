// SPDX-License-Identifier: Apache-2.0
/** Console UI primitives. Styled via design tokens only. */

import * as CheckboxPrimitive from '@radix-ui/react-checkbox';
import { Check } from 'lucide-react';

export type CheckboxCheckedState = boolean | 'indeterminate';

export type CheckboxProps = {
  label: string;
  checked?: CheckboxCheckedState;
  defaultChecked?: CheckboxCheckedState;
  onCheckedChange?: (checked: CheckboxCheckedState) => void;
  disabled?: boolean;
  className?: string;
  id?: string;
  'data-testid'?: string;
};

function joinClassNames(...parts: (string | undefined)[]): string {
  return parts.filter((part) => part !== undefined && part.length > 0).join(' ');
}

export function Checkbox({
  label,
  checked,
  defaultChecked,
  onCheckedChange,
  disabled = false,
  className,
  id,
  'data-testid': dataTestId,
}: CheckboxProps): React.JSX.Element {
  return (
    <label className={joinClassNames(className)} data-testid={dataTestId}>
      <CheckboxPrimitive.Root
        id={id}
        className="checkbox"
        checked={checked}
        defaultChecked={defaultChecked}
        onCheckedChange={onCheckedChange}
        disabled={disabled}
        aria-label={label}
      >
        <CheckboxPrimitive.Indicator className="checkbox-indicator">
          <Check aria-hidden="true" focusable="false" />
        </CheckboxPrimitive.Indicator>
      </CheckboxPrimitive.Root>
      <span>{label}</span>
    </label>
  );
}
