// SPDX-License-Identifier: Apache-2.0
/** Draggable floating workspace window with snap and keyboard controls. */

/* eslint-disable react-refresh/only-export-components -- snap helpers and constants are part of the public API */

import {
  useCallback,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';

export const SNAP_THRESHOLD_PX = 24;
export const KEYBOARD_MOVE_STEP_PX = 16;

/** Matches the design token default for `--z-window`. */
export const FLOATING_WINDOW_Z_BASE = 300;

/** Stays below `--z-pop` so floating windows never cover popovers. */
export const FLOATING_WINDOW_Z_MAX = 899;

export type WindowRect = {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
};

export type ViewportSize = {
  readonly width: number;
  readonly height: number;
};

export type SnapSide = 'left' | 'right' | 'top';

export type SnapResult = {
  readonly rect: WindowRect;
  readonly snapped: SnapSide | null;
};

export type FloatingWindowProps = {
  readonly id: string;
  readonly title: string;
  readonly initialRect: WindowRect;
  readonly onClose: () => void;
  readonly onMinimise: () => void;
  readonly children: React.ReactNode;
};

const zIndexSetters = new Map<string, (z: number) => void>();
const windowOrder: string[] = [];

function applyWindowZIndices(): void {
  const count = windowOrder.length;
  if (count === 0) {
    return;
  }
  let base = FLOATING_WINDOW_Z_BASE;
  if (base + count - 1 > FLOATING_WINDOW_Z_MAX) {
    base = FLOATING_WINDOW_Z_MAX - count + 1;
  }
  windowOrder.forEach((windowId, index) => {
    zIndexSetters.get(windowId)?.(base + index);
  });
}

function raiseFloatingWindow(windowId: string): void {
  const index = windowOrder.indexOf(windowId);
  if (index < 0 || index === windowOrder.length - 1) {
    return;
  }
  windowOrder.splice(index, 1);
  windowOrder.push(windowId);
  applyWindowZIndices();
}

function registerFloatingWindow(windowId: string, setZIndex: (z: number) => void): void {
  zIndexSetters.set(windowId, setZIndex);
  if (!windowOrder.includes(windowId)) {
    windowOrder.push(windowId);
  }
  applyWindowZIndices();
}

function unregisterFloatingWindow(windowId: string): void {
  zIndexSetters.delete(windowId);
  const index = windowOrder.indexOf(windowId);
  if (index >= 0) {
    windowOrder.splice(index, 1);
  }
  applyWindowZIndices();
}

/** Clears stacking state between unit tests. */
export function resetFloatingWindowStackForTests(): void {
  zIndexSetters.clear();
  windowOrder.length = 0;
}

function clampRect(rect: WindowRect, viewport: ViewportSize): WindowRect {
  const maxLeft = Math.max(0, viewport.width - rect.width);
  const maxTop = Math.max(0, viewport.height - rect.height);
  return {
    ...rect,
    left: Math.min(Math.max(0, rect.left), maxLeft),
    top: Math.min(Math.max(0, rect.top), maxTop),
  };
}

export function snapRect(rect: WindowRect, viewport: ViewportSize, threshold: number): SnapResult {
  const clamped = clampRect(rect, viewport);
  if (clamped.top <= threshold) {
    return { rect: clamped, snapped: 'top' };
  }
  if (clamped.left <= threshold) {
    return { rect: clamped, snapped: 'left' };
  }
  if (viewport.width - (clamped.left + clamped.width) <= threshold) {
    return { rect: clamped, snapped: 'right' };
  }
  return { rect: clamped, snapped: null };
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  if (target.isContentEditable) {
    return true;
  }
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

function viewportSize(): ViewportSize {
  if (typeof window === 'undefined') {
    return { width: 1024, height: 768 };
  }
  return { width: window.innerWidth, height: window.innerHeight };
}

export function FloatingWindow({
  id,
  title,
  initialRect,
  onClose,
  onMinimise,
  children,
}: FloatingWindowProps): React.JSX.Element {
  const titleId = useId();
  const [rect, setRect] = useState<WindowRect>(initialRect);
  const [snapped, setSnapped] = useState<SnapSide | 'maximised' | null>(null);
  const [minimised, setMinimised] = useState(false);
  const [zIndex, setZIndex] = useState(FLOATING_WINDOW_Z_BASE);
  const dragOffset = useRef<{ x: number; y: number } | null>(null);
  const rectBeforeMaximise = useRef<WindowRect | null>(null);

  useLayoutEffect(() => {
    registerFloatingWindow(id, setZIndex);
    return () => {
      unregisterFloatingWindow(id);
    };
  }, [id]);

  const bringToFront = useCallback((): void => {
    raiseFloatingWindow(id);
  }, [id]);

  const handleDialogKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') {
      if (event.defaultPrevented || isEditableTarget(event.target)) {
        return;
      }
      event.preventDefault();
      onClose();
      return;
    }
    if (!event.altKey || isEditableTarget(event.target)) {
      return;
    }
    const delta =
      event.key === 'ArrowLeft'
        ? { left: -KEYBOARD_MOVE_STEP_PX, top: 0 }
        : event.key === 'ArrowRight'
          ? { left: KEYBOARD_MOVE_STEP_PX, top: 0 }
          : event.key === 'ArrowUp'
            ? { left: 0, top: -KEYBOARD_MOVE_STEP_PX }
            : event.key === 'ArrowDown'
              ? { left: 0, top: KEYBOARD_MOVE_STEP_PX }
              : null;
    if (delta === null) {
      return;
    }
    event.preventDefault();
    setSnapped(null);
    setRect((current) => {
      const next = clampRect(
        {
          ...current,
          left: current.left + delta.left,
          top: current.top + delta.top,
        },
        viewportSize(),
      );
      return next;
    });
  };

  const clearDrag = useCallback((): void => {
    dragOffset.current = null;
  }, []);

  const handlePointerDownHeader = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) {
      return;
    }
    const target = event.target;
    if (target instanceof Element && target.closest('button') !== null) {
      return;
    }
    bringToFront();
    const dialog = event.currentTarget.closest('.floating-window');
    const box = dialog instanceof HTMLElement ? dialog.getBoundingClientRect() : null;
    let originLeft = rect.left;
    let originTop = rect.top;
    let originWidth = rect.width;
    let originHeight = rect.height;
    if (snapped !== null && box !== null) {
      originLeft = box.left;
      originTop = box.top;
      originWidth = box.width;
      originHeight = box.height;
      setRect({
        left: originLeft,
        top: originTop,
        width: originWidth,
        height: originHeight,
      });
      setSnapped(null);
    }
    dragOffset.current = {
      x: event.clientX - originLeft,
      y: event.clientY - originTop,
    };
    if (typeof event.currentTarget.setPointerCapture === 'function') {
      event.currentTarget.setPointerCapture(event.pointerId);
    }
  };

  const handlePointerMoveHeader = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (dragOffset.current === null) {
      return;
    }
    const viewport = viewportSize();
    const nextRect = clampRect(
      {
        ...rect,
        left: event.clientX - dragOffset.current.x,
        top: event.clientY - dragOffset.current.y,
      },
      viewport,
    );
    const snap = snapRect(nextRect, viewport, SNAP_THRESHOLD_PX);
    setRect(snap.rect);
    setSnapped(snap.snapped);
  };

  const handlePointerUpHeader = (event: ReactPointerEvent<HTMLDivElement>): void => {
    clearDrag();
    if (typeof event.currentTarget.releasePointerCapture === 'function') {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const geometryStyle: CSSProperties =
    snapped === null
      ? {
          left: rect.left,
          top: rect.top,
          width: rect.width,
          height: rect.height,
          ['--z-window' as string]: zIndex,
        }
      : {
          ['--z-window' as string]: zIndex,
        };

  return (
    <div
      id={id}
      role="dialog"
      aria-modal="false"
      aria-labelledby={titleId}
      className="floating-window"
      data-snapped={snapped ?? undefined}
      data-minimised={minimised ? 'true' : undefined}
      style={geometryStyle}
      tabIndex={0}
      onFocus={() => {
        bringToFront();
        setMinimised(false);
      }}
      onPointerDown={bringToFront}
      onKeyDown={handleDialogKeyDown}
    >
      <div
        className="floating-window-header"
        onPointerDown={handlePointerDownHeader}
        onPointerMove={handlePointerMoveHeader}
        onPointerUp={handlePointerUpHeader}
        onPointerCancel={clearDrag}
        onLostPointerCapture={clearDrag}
      >
        <span id={titleId}>{title}</span>
        <div className="cluster" data-gap="2">
          <button
            type="button"
            aria-label="Minimise"
            onClick={() => {
              setMinimised(true);
              onMinimise();
            }}
          >
            Minimise
          </button>
          <button
            type="button"
            aria-label="Maximise"
            onClick={() => {
              if (snapped === 'maximised') {
                const restore = rectBeforeMaximise.current;
                if (restore !== null) {
                  setRect(restore);
                }
                setSnapped(null);
                rectBeforeMaximise.current = null;
              } else {
                rectBeforeMaximise.current = rect;
                setSnapped('maximised');
              }
              bringToFront();
            }}
          >
            Maximise
          </button>
          <button type="button" aria-label="Close" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
      <div className="floating-window-body">{children}</div>
    </div>
  );
}
