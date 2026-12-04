// SPDX-License-Identifier: Apache-2.0
/** Registers single-key commands on the window while a page is mounted and enabled. */

import { useEffect } from 'react';

import { createKeyMapHandler } from './shortcuts';

/** Binds `commands` to window keydown; the listener is replaced whenever the commands change. */
export function useKeyMap(
  commands: Readonly<Record<string, () => void>>,
  enabled: boolean = true,
): void {
  useEffect(() => {
    if (!enabled) {
      return undefined;
    }
    const handler = createKeyMapHandler(commands);
    window.addEventListener('keydown', handler);
    return () => {
      window.removeEventListener('keydown', handler);
    };
  }, [commands, enabled]);
}
