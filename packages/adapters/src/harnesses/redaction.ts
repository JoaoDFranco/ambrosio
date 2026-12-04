// SPDX-License-Identifier: Apache-2.0
// Scrubs known secret values and token shapes from turn output.

import { redactDeep, redactText } from '../secrets/redact.js';

import type { RunEventRedaction } from './cursor/stream-json.js';

export type TurnRedaction = {
  text(value: string): string;
  readonly run: RunEventRedaction;
};

/** Builds a scrubber that also removes the exact secret values handed to the child. */
export function createSecretRedactorFor(knownSecrets: readonly string[]): TurnRedaction {
  const text = (value: string): string => redactText(value, knownSecrets);
  return {
    text,
    run: { text, value: (value: unknown): unknown => redactDeep(value, knownSecrets) },
  };
}
