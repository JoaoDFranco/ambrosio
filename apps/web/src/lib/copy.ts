// SPDX-License-Identifier: Apache-2.0
// Playful user-facing copy for the console (spec 6.9; Odysseus interaction brief).

export const COPY = {
  empty: {
    queue: 'The harbour is calm — no tickets waiting at the pier.',
    prs: 'No pull requests on the horizon. Push when you are ready.',
    brain: 'The chart room is empty. Teach me something new.',
    proposals: 'No proposals in the hold. Agents are thinking.',
    digests: 'No digests yet. Check back after the tide turns.',
    outbox: 'The outbox is dry. Nothing queued to send.',
    agents: 'No agents aboard. Invite one from settings.',
  },
  loading: {
    default: 'Hoisting the sails…',
    queue: 'Scanning the queue…',
    prs: 'Reading the manifest…',
    brain: 'Consulting the chart room…',
  },
  error: {
    default: 'Something went sideways. Try again in a moment.',
    network: 'Lost the signal. Check your connection and retry.',
    forbidden: 'That hatch is locked for your role.',
    notFound: 'Nothing here — maybe it sailed already.',
  },
  welcome: {
    tagline: 'Your local-first bridge between intent and ship-ready code.',
  },
  tips: [
    'Press the command palette to jump anywhere without leaving the wheel.',
    'Density settings let you pack more detail into the same viewport.',
    'Approvals stay human-in-the-loop — Ambrosio never merges for you.',
    'Rotate themes when the late-night watch needs gentler contrast.',
    'Empty states are temporary; the queue fills when work arrives.',
  ],
} as const;

export type CopyTree = typeof COPY;
