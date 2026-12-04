// SPDX-License-Identifier: Apache-2.0
/** Console UI primitives. Styled via design tokens only. */

import * as SwitchPrimitive from '@radix-ui/react-switch';

export type SwitchProps = {
  label: string;
  checked?: boolean;
  defaultChecked?: boolean;
  onCheckedChange?: (checked: boolean) => void;
  disabled?: boolean;
  className?: string;
  id?: string;
  'data-testid'?: string;
};

function joinClassNames(...parts: (string | undefined)[]): string {
  return parts.filter((part) => part !== undefined && part.length > 0).join(' ');
}

export function Switch({
  label,
  checked,
  defaultChecked,
  onCheckedChange,
  disabled = false,
  className,
  id,
  'data-testid': dataTestId,
}: SwitchProps): React.JSX.Element {
  const controlId = id;

  return (
    <label className={joinClassNames(className)} data-testid={dataTestId}>
      <SwitchPrimitive.Root
        id={controlId}
        className="switch"
        checked={checked}
        defaultChecked={defaultChecked}
        onCheckedChange={onCheckedChange}
        disabled={disabled}
        aria-label={label}
      >
        <SwitchPrimitive.Thumb className="switch-thumb" />
      </SwitchPrimitive.Root>
      <span>{label}</span>
    </label>
  );
}
