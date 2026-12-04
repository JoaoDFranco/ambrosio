// SPDX-License-Identifier: Apache-2.0
/** Console UI primitives. Styled via design tokens only. */

/* eslint-disable react-refresh/only-export-components -- toast hook and timing constants are part of the public API */

import { invariant } from '@ambrosio/kernel';
import * as ToastPrimitive from '@radix-ui/react-toast';
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

import { Button } from './button.js';

export type ToastVariant = 'info' | 'success' | 'warning' | 'error';

export type ToastInput = {
  title: string;
  description?: string;
  variant: ToastVariant;
  action?: { label: string; onSelect: () => void };
};

// Default chosen: five seconds for non-error toast visibility.
export const TOAST_DURATION_MS = 5000;

// Default chosen: three simultaneous toasts in the viewport.
export const TOAST_MAX_VISIBLE = 3;

type ToastRecord = ToastInput & {
  id: string;
};

type ToastContextValue = {
  toast(input: ToastInput): string;
  dismiss(id: string): void;
};

const ToastContext = createContext<ToastContextValue | null>(null);

function toneForVariant(variant: ToastVariant): string {
  if (variant === 'error') {
    return 'danger';
  }
  return variant;
}

function createToastId(): string {
  return `toast-${Math.random().toString(36).slice(2, 11)}`;
}

export function useToast(): ToastContextValue {
  const context = useContext(ToastContext);
  invariant(context !== null, 'useToast must be used within ToastProvider');
  return context;
}

export type ToastProviderProps = {
  children: ReactNode;
};

export function ToastProvider({ children }: ToastProviderProps): React.JSX.Element {
  const [toasts, setToasts] = useState<ToastRecord[]>([]);
  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  const dismiss = useCallback((id: string): void => {
    const timer = timersRef.current.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      timersRef.current.delete(id);
    }
    setToasts((current) => current.filter((toast) => toast.id !== id));
  }, []);

  const toast = useCallback(
    (input: ToastInput): string => {
      const id = createToastId();
      setToasts((current) => {
        const next = [...current, { ...input, id }];
        if (next.length > TOAST_MAX_VISIBLE) {
          const removed = next.slice(0, next.length - TOAST_MAX_VISIBLE);
          for (const removedToast of removed) {
            const timer = timersRef.current.get(removedToast.id);
            if (timer !== undefined) {
              clearTimeout(timer);
              timersRef.current.delete(removedToast.id);
            }
          }
          return next.slice(-TOAST_MAX_VISIBLE);
        }
        return next;
      });

      if (input.variant !== 'error') {
        const timer = setTimeout(() => {
          dismiss(id);
        }, TOAST_DURATION_MS);
        timersRef.current.set(id, timer);
      }

      return id;
    },
    [dismiss],
  );

  const value = useMemo((): ToastContextValue => ({ toast, dismiss }), [toast, dismiss]);

  return (
    <ToastContext.Provider value={value}>
      <ToastPrimitive.Provider swipeDirection="right">
        {children}
        {toasts.map((record) => {
          const isError = record.variant === 'error';
          return (
            <ToastPrimitive.Root
              key={record.id}
              className="toast"
              data-tone={toneForVariant(record.variant)}
              role={isError ? 'alert' : 'status'}
              aria-live={isError ? 'assertive' : 'polite'}
              duration={isError ? Infinity : TOAST_DURATION_MS}
              onOpenChange={(open) => {
                if (!open) {
                  dismiss(record.id);
                }
              }}
            >
              <div className="stack" data-gap="1">
                <ToastPrimitive.Title>{record.title}</ToastPrimitive.Title>
                {record.description !== undefined ? (
                  <ToastPrimitive.Description className="muted">
                    {record.description}
                  </ToastPrimitive.Description>
                ) : null}
              </div>
              {record.action !== undefined ? (
                <ToastPrimitive.Action altText={record.action.label} asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={(): void => {
                      record.action?.onSelect();
                    }}
                  >
                    {record.action.label}
                  </Button>
                </ToastPrimitive.Action>
              ) : null}
              <ToastPrimitive.Close asChild>
                <Button type="button" variant="ghost" size="sm" aria-label="Dismiss notification">
                  Dismiss notification
                </Button>
              </ToastPrimitive.Close>
            </ToastPrimitive.Root>
          );
        })}
        <ToastPrimitive.Viewport className="toast-viewport" />
      </ToastPrimitive.Provider>
    </ToastContext.Provider>
  );
}
