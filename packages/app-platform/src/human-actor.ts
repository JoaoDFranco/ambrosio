// SPDX-License-Identifier: Apache-2.0
// Positive check that an actor id names a person; machine actors carry a scheme prefix.

const MACHINE_ACTOR_PREFIXES = [
  'run:',
  'job:',
  'job.',
  'worker',
  'system',
  'machine',
  'connector',
] as const;

export function isHumanActor(actor: string): boolean {
  const trimmed = actor.trim();
  if (trimmed.length === 0) {
    return false;
  }
  const lower = trimmed.toLowerCase();
  for (const prefix of MACHINE_ACTOR_PREFIXES) {
    if (lower.startsWith(prefix)) {
      return false;
    }
  }
  return !trimmed.includes(':');
}
