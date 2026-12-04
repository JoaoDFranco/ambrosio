// SPDX-License-Identifier: Apache-2.0
/** Focus mode: remembers the focused project per workspace and holds notification badges from other projects. */

import { useCallback, useMemo, useSyncExternalStore } from 'react';

import { useWorkspaceSlug } from '../../api/workspace';

export type NotificationBadge = {
  readonly id: string;
  /** The project slug the server attaches to the notification. */
  readonly category: string;
};

export type BadgeOffer = 'shown' | 'held';

type Listener = () => void;

/** In-memory queue of badges that arrived while a different project had the focus. */
export class BadgeQueue {
  private held: readonly NotificationBadge[] = [];
  private readonly listeners = new Set<Listener>();

  /** Holds the badge when another project is focused; shows it when focus is off or matches. */
  offer(badge: NotificationBadge, focusedSlug: string | null): BadgeOffer {
    if (focusedSlug === null || badge.category === focusedSlug) {
      return 'shown';
    }
    if (!this.held.some((entry) => entry.id === badge.id)) {
      this.held = [...this.held, badge];
      this.emit();
    }
    return 'held';
  }

  /** Returns the badges held right now. */
  snapshot(): readonly NotificationBadge[] {
    return this.held;
  }

  count(): number {
    return this.held.length;
  }

  /** Empties the queue and returns what it held so the caller can show it. */
  release(): readonly NotificationBadge[] {
    const released = this.held;
    if (released.length > 0) {
      this.held = [];
      this.emit();
    }
    return released;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}

const queues = new Map<string, BadgeQueue>();

/** Returns the queue of one workspace; queues live for the lifetime of the page. */
export function badgeQueueFor(workspaceSlug: string): BadgeQueue {
  const existing = queues.get(workspaceSlug);
  if (existing !== undefined) {
    return existing;
  }
  const created = new BadgeQueue();
  queues.set(workspaceSlug, created);
  return created;
}

export function focusStorageKey(workspaceSlug: string): string {
  return `ambrosio.focus.${workspaceSlug}`;
}

function readFocused(workspaceSlug: string): string | null {
  try {
    const value = window.localStorage.getItem(focusStorageKey(workspaceSlug));
    return value === null || value.length === 0 ? null : value;
  } catch {
    return null;
  }
}

function writeFocused(workspaceSlug: string, slug: string | null): void {
  try {
    if (slug === null) {
      window.localStorage.removeItem(focusStorageKey(workspaceSlug));
    } else {
      window.localStorage.setItem(focusStorageKey(workspaceSlug), slug);
    }
  } catch {
    // Storage can be unavailable (private mode); focus then lasts only for this page view.
  }
}

const focusListeners = new Map<string, Set<Listener>>();
const focusCache = new Map<string, string | null>();

function focusedFor(workspaceSlug: string): string | null {
  if (!focusCache.has(workspaceSlug)) {
    focusCache.set(workspaceSlug, readFocused(workspaceSlug));
  }
  return focusCache.get(workspaceSlug) ?? null;
}

function setFocusedFor(workspaceSlug: string, slug: string | null): void {
  writeFocused(workspaceSlug, slug);
  focusCache.set(workspaceSlug, slug);
  for (const listener of focusListeners.get(workspaceSlug) ?? []) {
    listener();
  }
}

function subscribeFocus(workspaceSlug: string, listener: Listener): () => void {
  const listeners = focusListeners.get(workspaceSlug) ?? new Set<Listener>();
  listeners.add(listener);
  focusListeners.set(workspaceSlug, listeners);
  return () => {
    listeners.delete(listener);
  };
}

/** Forgets the in-memory focus of a workspace so the next read comes from storage. */
export function resetFocusCache(workspaceSlug?: string): void {
  if (workspaceSlug === undefined) {
    focusCache.clear();
  } else {
    focusCache.delete(workspaceSlug);
  }
}

export type FocusMode = {
  readonly focusedSlug: string | null;
  /** True when the project this hook was called for is the focused one. */
  readonly focused: boolean;
  readonly queuedCount: number;
  readonly enter: (slug?: string) => void;
  /** Ends focus and returns the badges that were held. */
  readonly leave: () => readonly NotificationBadge[];
  readonly offer: (badge: NotificationBadge) => BadgeOffer;
};

/** Tracks the focused project of the current workspace and the notification badges held meanwhile. */
export function useFocusMode(projectSlug?: string): FocusMode {
  const workspaceSlug = useWorkspaceSlug();
  const queue = useMemo(() => badgeQueueFor(workspaceSlug), [workspaceSlug]);
  const focusedSlug = useSyncExternalStore(
    (listener) => subscribeFocus(workspaceSlug, listener),
    () => focusedFor(workspaceSlug),
  );
  const queuedCount = useSyncExternalStore(
    (listener) => queue.subscribe(listener),
    () => queue.count(),
  );

  const enter = useCallback(
    (slug?: string): void => {
      const target = slug ?? projectSlug;
      if (target === undefined) {
        return;
      }
      setFocusedFor(workspaceSlug, target);
    },
    [projectSlug, workspaceSlug],
  );

  const leave = useCallback((): readonly NotificationBadge[] => {
    setFocusedFor(workspaceSlug, null);
    return queue.release();
  }, [queue, workspaceSlug]);

  const offer = useCallback(
    (badge: NotificationBadge): BadgeOffer => queue.offer(badge, focusedSlug),
    [queue, focusedSlug],
  );

  return {
    focusedSlug,
    focused: projectSlug !== undefined && focusedSlug === projectSlug,
    queuedCount,
    enter,
    leave,
    offer,
  };
}
