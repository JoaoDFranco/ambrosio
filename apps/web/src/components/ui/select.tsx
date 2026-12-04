// SPDX-License-Identifier: Apache-2.0
/** Console UI primitives. Styled via design tokens only. */

import * as SelectPrimitive from '@radix-ui/react-select';
import { ChevronDown } from 'lucide-react';

import { useOptionalFieldControl } from './field.js';

export type SelectOption = {
  value: string;
  label: string;
  disabled?: boolean;
};

export type SelectProps = {
  options: SelectOption[];
  value?: string;
  onValueChange?: (value: string) => void;
  placeholder?: string;
  label?: string;
  disabled?: boolean;
  className?: string;
  triggerClassName?: string;
  'data-testid'?: string;
};

function joinClassNames(...parts: (string | undefined)[]): string {
  return parts.filter((part) => part !== undefined && part.length > 0).join(' ');
}

export function Select({
  options,
  value,
  onValueChange,
  placeholder = 'Select…',
  label,
  disabled = false,
  className,
  triggerClassName,
  'data-testid': dataTestId,
}: SelectProps): React.JSX.Element {
  const field = useOptionalFieldControl();
  const triggerId = field?.id;

  return (
    <div className={className} data-testid={dataTestId}>
      {label !== undefined ? (
        <span
          className="field-label"
          id={triggerId !== undefined ? `${triggerId}-label` : undefined}
        >
          {label}
        </span>
      ) : null}
      <SelectPrimitive.Root value={value} onValueChange={onValueChange} disabled={disabled}>
        <SelectPrimitive.Trigger
          id={triggerId}
          className={joinClassNames('select-trigger', triggerClassName)}
          aria-invalid={field?.['aria-invalid']}
          aria-required={field?.['aria-required']}
          aria-describedby={field?.['aria-describedby']}
          aria-labelledby={
            label !== undefined && triggerId !== undefined ? `${triggerId}-label` : undefined
          }
        >
          <SelectPrimitive.Value placeholder={placeholder} />
          <SelectPrimitive.Icon aria-hidden="true">
            <ChevronDown focusable="false" />
          </SelectPrimitive.Icon>
        </SelectPrimitive.Trigger>
        <SelectPrimitive.Portal>
          <SelectPrimitive.Content className="select-content" position="popper">
            <SelectPrimitive.Viewport>
              {options.map((option) => (
                <SelectPrimitive.Item
                  key={option.value}
                  value={option.value}
                  disabled={option.disabled}
                  className="select-item"
                >
                  <SelectPrimitive.ItemText>{option.label}</SelectPrimitive.ItemText>
                </SelectPrimitive.Item>
              ))}
            </SelectPrimitive.Viewport>
          </SelectPrimitive.Content>
        </SelectPrimitive.Portal>
      </SelectPrimitive.Root>
    </div>
  );
}
