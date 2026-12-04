// SPDX-License-Identifier: Apache-2.0
import { act, renderHook } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it } from 'vitest';

import { WorkspaceSlugProvider } from '../../api/workspace';
import {
  BadgeQueue,
  badgeQueueFor,
  focusStorageKey,
  resetFocusCache,
  useFocusMode,
} from './focus-mode';

function wrapper({ children }: { children: ReactNode }) {
  return createElement(WorkspaceSlugProvider, { slug: 'ws-focus-test' }, children);
}

beforeEach(() => {
  window.localStorage.clear();
  resetFocusCache();
  badgeQueueFor('ws-focus-test').release();
});

describe('BadgeQueue', () => {
  it('shows every badge while no project is focused', () => {
    const queue = new BadgeQueue();
    expect(queue.offer({ id: 'a', category: 'alpha' }, null)).toBe('shown');
    expect(queue.count()).toBe(0);
  });

  it('holds badges whose category differs from the focused project and shows matching ones', () => {
    const queue = new BadgeQueue();
    expect(queue.offer({ id: 'a', category: 'alpha' }, 'beta')).toBe('held');
    expect(queue.offer({ id: 'b', category: 'beta' }, 'beta')).toBe('shown');
    expect(queue.count()).toBe(1);
  });

  it('counts a repeated badge id once', () => {
    const queue = new BadgeQueue();
    queue.offer({ id: 'a', category: 'alpha' }, 'beta');
    queue.offer({ id: 'a', category: 'alpha' }, 'beta');
    expect(queue.count()).toBe(1);
  });

  it('releases the held badges and notifies subscribers', () => {
    const queue = new BadgeQueue();
    let notified = 0;
    queue.subscribe(() => {
      notified += 1;
    });
    queue.offer({ id: 'a', category: 'alpha' }, 'beta');
    expect(queue.release()).toEqual([{ id: 'a', category: 'alpha' }]);
    expect(queue.count()).toBe(0);
    expect(notified).toBe(2);
  });
});

describe('useFocusMode', () => {
  it('stores the focused slug under the workspace key', () => {
    const { result } = renderHook(() => useFocusMode('alpha'), { wrapper });
    expect(result.current.focused).toBe(false);
    act(() => {
      result.current.enter();
    });
    expect(window.localStorage.getItem(focusStorageKey('ws-focus-test'))).toBe('alpha');
    expect(window.localStorage.getItem('ambrosio.focus.ws-focus-test')).toBe('alpha');
    expect(result.current.focused).toBe(true);
  });

  it('restores the focused slug from storage', () => {
    window.localStorage.setItem(focusStorageKey('ws-focus-test'), 'beta');
    const { result } = renderHook(() => useFocusMode('alpha'), { wrapper });
    expect(result.current.focusedSlug).toBe('beta');
    expect(result.current.focused).toBe(false);
  });

  it('holds badges from other projects while focused and releases them on leave', () => {
    const { result } = renderHook(() => useFocusMode('alpha'), { wrapper });
    act(() => {
      result.current.enter();
    });
    act(() => {
      result.current.offer({ id: 'n1', category: 'beta' });
      result.current.offer({ id: 'n2', category: 'alpha' });
    });
    expect(result.current.queuedCount).toBe(1);
    let released: readonly { id: string }[] = [];
    act(() => {
      released = result.current.leave();
    });
    expect(released.map((badge) => badge.id)).toEqual(['n1']);
    expect(result.current.queuedCount).toBe(0);
    expect(window.localStorage.getItem(focusStorageKey('ws-focus-test'))).toBeNull();
  });

  it('shares focus between hook instances so another component holds badges', () => {
    const first = renderHook(() => useFocusMode('alpha'), { wrapper });
    const second = renderHook(() => useFocusMode(), { wrapper });
    act(() => {
      first.result.current.enter();
    });
    expect(second.result.current.focusedSlug).toBe('alpha');
    let offered = 'shown';
    act(() => {
      offered = second.result.current.offer({ id: 'n9', category: 'beta' });
    });
    expect(offered).toBe('held');
    expect(first.result.current.queuedCount).toBe(1);
  });
});
