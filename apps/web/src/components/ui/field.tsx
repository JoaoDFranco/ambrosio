// SPDX-License-Identifier: Apache-2.0
/** Console UI primitives. Styled via design tokens only. */

/* eslint-disable react-refresh/only-export-components -- field control hooks are part of the public API */

import { createContext, useContext, useId, type ReactNode } from 'react';

export type FieldControlProps = {
  id: string;
  'aria-describedby': string | undefined;
  'aria-invalid': boolean | undefined;
  'aria-required': boolean | undefined;
};

const FieldContext = createContext<FieldControlProps | null>(null);

export function useFieldControl(): FieldControlProps {
  const context = useContext(FieldContext);
  if (context === null) {
    throw new Error('useFieldControl must be used within a Field');
  }
  return context;
}

export function useOptionalFieldControl(): FieldControlProps | null {
  return useContext(FieldContext);
}

export type FieldProps = {
  label: string;
  hint?: string;
  error?: string;
  required?: boolean;
  children: ReactNode;
  className?: string;
  'data-testid'?: string;
};

function joinClassNames(...parts: (string | undefined)[]): string {
  return parts.filter((part) => part !== undefined && part.length > 0).join(' ');
}

export function Field({
  label,
  hint,
  error,
  required = false,
  children,
  className,
  'data-testid': dataTestId,
}: FieldProps): React.JSX.Element {
  const baseId = useId();
  const controlId = `${baseId}-control`;
  const hintId = hint !== undefined ? `${baseId}-hint` : undefined;
  const errorId = error !== undefined ? `${baseId}-error` : undefined;
  const describedBy =
    [hintId, errorId].filter((id): id is string => id !== undefined).join(' ') || undefined;

  const controlProps: FieldControlProps = {
    id: controlId,
    'aria-describedby': describedBy,
    'aria-invalid': error !== undefined ? true : undefined,
    'aria-required': required ? true : undefined,
  };

  return (
    <FieldContext.Provider value={controlProps}>
      <div className={joinClassNames('field', className)} data-testid={dataTestId}>
        <label className="field-label" htmlFor={controlId}>
          {label}
          {required ? (
            <span className="field-required" aria-hidden="true">
              *
            </span>
          ) : null}
        </label>
        {children}
        {hint !== undefined ? (
          <p className="field-hint" id={hintId}>
            {hint}
          </p>
        ) : null}
        {error !== undefined ? (
          <p className="field-error" id={errorId} role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </FieldContext.Provider>
  );
}
