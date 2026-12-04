// SPDX-License-Identifier: Apache-2.0
// Actor classification for human-only cockpit and debate actions.

const MACHINE_ACTOR_PREFIXES = ['run:', 'job:'] as const;
const HUMAN_ACTOR_PREFIXES = ['user:'] as const;

/** True when the actor string names a human principal, not a run or job. */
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
  for (const prefix of HUMAN_ACTOR_PREFIXES) {
    if (lower.startsWith(prefix)) {
      return true;
    }
  }
  if (trimmed.includes(':')) {
    return false;
  }
  return true;
}