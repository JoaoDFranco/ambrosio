// SPDX-License-Identifier: Apache-2.0
import type { AgentEvent, AgentTurnRequest } from '@ambrosio/schemas';

/** Streams agent turn events for Ticket Studio writer interviews. */
export interface AgentTurns {
  turn(req: AgentTurnRequest): AsyncIterable<AgentEvent>;
}
