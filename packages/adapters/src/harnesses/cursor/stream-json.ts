// SPDX-License-Identifier: Apache-2.0
// Parses the structured output stream of a coding CLI into run events and gateway events.

import { appError, err, ok, type Clock, type Result } from '@ambrosio/kernel';
import type { AgentEvent, RunEvent } from '@ambrosio/schemas';
import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

const textPart = Type.Object({ type: Type.Literal('text'), text: Type.String() });

// SPIKE(POC-11): the stream-json line shapes below are unverified against the installed CLI
const StreamJsonLineSchema = Type.Union([
  Type.Object({
    type: Type.Literal('system'),
    subtype: Type.Optional(Type.String()),
    session_id: Type.Optional(Type.String({ minLength: 1 })),
  }),
  Type.Object({
    type: Type.Literal('assistant'),
    message: Type.Object({ content: Type.Array(Type.Union([textPart, Type.Object({})])) }),
  }),
  Type.Object({
    type: Type.Literal('tool_call'),
    subtype: Type.Union([Type.Literal('started'), Type.Literal('completed')]),
    tool_call: Type.Object({
      name: Type.String({ minLength: 1 }),
      args: Type.Optional(Type.Unknown()),
      result: Type.Optional(Type.Unknown()),
    }),
  }),
  Type.Object({ type: Type.Literal('file_edit'), path: Type.String({ minLength: 1 }) }),
  Type.Object({
    type: Type.Literal('usage'),
    input_tokens: Type.Optional(Type.Integer({ minimum: 0 })),
    output_tokens: Type.Optional(Type.Integer({ minimum: 0 })),
  }),
  Type.Object({ type: Type.Literal('error'), message: Type.String() }),
  Type.Object({
    type: Type.Literal('result'),
    is_error: Type.Optional(Type.Boolean()),
    result: Type.Optional(Type.String()),
    total_cost_usd: Type.Optional(Type.Number({ minimum: 0 })),
    session_id: Type.Optional(Type.String({ minLength: 1 })),
  }),
]);

const KNOWN_LINE_TYPES: ReadonlySet<string> = new Set([
  'system',
  'assistant',
  'tool_call',
  'file_edit',
  'usage',
  'error',
  'result',
]);

export type CursorStreamLine =
  | { readonly kind: 'ignored' }
  | { readonly kind: 'started'; readonly sessionId?: string }
  | { readonly kind: 'delta'; readonly text: string }
  | { readonly kind: 'tool_call'; readonly tool: string; readonly args: unknown }
  | { readonly kind: 'tool_result'; readonly tool: string; readonly result: unknown }
  | { readonly kind: 'file_edit'; readonly path: string }
  | { readonly kind: 'usage'; readonly inputTokens?: number; readonly outputTokens?: number }
  | { readonly kind: 'error'; readonly message: string }
  | { readonly kind: 'completed'; readonly isError: boolean; readonly costUsd: number | null };

type StreamJsonLine = Static<typeof StreamJsonLineSchema>;

function normalise(line: StreamJsonLine): CursorStreamLine {
  switch (line.type) {
    case 'system':
      return line.subtype === undefined || line.subtype === 'init'
        ? line.session_id === undefined
          ? { kind: 'started' }
          : { kind: 'started', sessionId: line.session_id }
        : { kind: 'ignored' };
    case 'assistant': {
      const text = line.message.content
        .map((part) => ('text' in part && typeof part.text === 'string' ? part.text : ''))
        .join('');
      return { kind: 'delta', text };
    }
    case 'tool_call':
      return line.subtype === 'started'
        ? { kind: 'tool_call', tool: line.tool_call.name, args: line.tool_call.args ?? null }
        : { kind: 'tool_result', tool: line.tool_call.name, result: line.tool_call.result ?? null };
    case 'file_edit':
      return { kind: 'file_edit', path: line.path };
    case 'usage':
      return {
        kind: 'usage',
        ...(line.input_tokens === undefined ? {} : { inputTokens: line.input_tokens }),
        ...(line.output_tokens === undefined ? {} : { outputTokens: line.output_tokens }),
      };
    case 'error':
      return { kind: 'error', message: line.message };
    case 'result':
      return {
        kind: 'completed',
        isError: line.is_error === true,
        costUsd: line.total_cost_usd ?? null,
      };
    default: {
      const unreachable: never = line;
      return unreachable;
    }
  }
}

/** Parses one stdout line; an unknown `type` is dropped as `ignored`, never treated as a tool call. */
export function parseStreamJsonLine(line: string): Result<CursorStreamLine> {
  let json: unknown;
  try {
    json = JSON.parse(line);
  } catch {
    return err(appError('schema_mismatch', 'Stream line is not JSON'));
  }
  if (json === null || typeof json !== 'object' || Array.isArray(json)) {
    return err(appError('schema_mismatch', 'Stream line is not a JSON object'));
  }
  const type = (json as { readonly type?: unknown }).type;
  if (typeof type !== 'string' || !KNOWN_LINE_TYPES.has(type)) {
    return ok({ kind: 'ignored' });
  }
  if (!Value.Check(StreamJsonLineSchema, json)) {
    return err(appError('schema_mismatch', 'Stream line does not match the expected shape'));
  }
  return ok(normalise(json));
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type RunEventBody = DistributiveOmit<RunEvent, 'at' | 'seq'>;

export type RunEventRedaction = {
  readonly text: (value: string) => string;
  readonly value: (value: unknown) => unknown;
};

const NO_REDACTION: RunEventRedaction = { text: (value) => value, value: (value) => value };

/** Stamps bodies with the injected clock and a sequence that starts at 0 and grows by 1. */
export class RunEventSequencer {
  readonly #clock: Clock;
  #seq = 0;
  #started = false;

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  stamp(body: RunEventBody): RunEvent {
    const event = { ...body, at: this.#clock.now().toISOString(), seq: this.#seq };
    this.#seq += 1;
    return event;
  }

  /** Emits `started` once; later calls yield nothing. */
  start(): readonly RunEvent[] {
    if (this.#started) {
      return [];
    }
    this.#started = true;
    return [this.stamp({ type: 'started' })];
  }
}

/** Maps one parsed line to run events. `completed` and `error` lines are mapped like any other. */
export function mapLineToRunEvents(
  sequencer: RunEventSequencer,
  line: CursorStreamLine,
  redaction: RunEventRedaction = NO_REDACTION,
): readonly RunEvent[] {
  switch (line.kind) {
    case 'ignored':
      return [];
    case 'started':
      return sequencer.start();
    case 'delta':
      return [
        ...sequencer.start(),
        sequencer.stamp({ type: 'assistant_delta', delta: redaction.text(line.text) }),
      ];
    case 'tool_call':
      return [
        ...sequencer.start(),
        sequencer.stamp({
          type: 'tool_call',
          tool: line.tool,
          args: redaction.value(line.args),
        }),
      ];
    case 'tool_result':
      return [
        ...sequencer.start(),
        sequencer.stamp({
          type: 'tool_result',
          tool: line.tool,
          result: redaction.value(line.result),
        }),
      ];
    case 'file_edit':
      return [...sequencer.start(), sequencer.stamp({ type: 'file_edit', path: line.path })];
    case 'usage':
      return [
        ...sequencer.start(),
        sequencer.stamp({
          type: 'usage',
          ...(line.inputTokens === undefined ? {} : { inputTokens: line.inputTokens }),
          ...(line.outputTokens === undefined ? {} : { outputTokens: line.outputTokens }),
        }),
      ];
    case 'error':
      return [
        ...sequencer.start(),
        sequencer.stamp({
          type: 'error',
          code: 'external_failed',
          message: redaction.text(line.message),
        }),
      ];
    case 'completed':
      return line.isError
        ? [
            ...sequencer.start(),
            sequencer.stamp({
              type: 'error',
              code: 'external_failed',
              message: 'The harness reported a failed turn',
            }),
          ]
        : [...sequencer.start(), sequencer.stamp({ type: 'completed' })];
    default: {
      const unreachable: never = line;
      return unreachable;
    }
  }
}

/** Maps raw stdout lines to run events; lines that fail to parse are skipped. */
export function toRunEvents(
  lines: Iterable<string>,
  clock: Clock,
  redaction: RunEventRedaction = NO_REDACTION,
): readonly RunEvent[] {
  const sequencer = new RunEventSequencer(clock);
  const events: RunEvent[] = [];
  for (const raw of lines) {
    const parsed = parseStreamJsonLine(raw);
    if (parsed.ok) {
      events.push(...mapLineToRunEvents(sequencer, parsed.value, redaction));
    }
  }
  return events;
}

/** Maps one parsed line to gateway events. The gateway parses final blocks, so none is produced. */
export function mapLineToAgentEvents(
  line: CursorStreamLine,
  redactText: (value: string) => string = (value) => value,
): readonly AgentEvent[] {
  switch (line.kind) {
    case 'started':
      return [
        line.sessionId === undefined
          ? { type: 'started' }
          : { type: 'started', cursorChatId: line.sessionId },
      ];
    case 'delta':
      return [{ type: 'delta', text: redactText(line.text) }];
    case 'tool_call':
      return [{ type: 'tool', name: line.tool, status: 'requested' }];
    case 'tool_result':
      return [{ type: 'tool', name: line.tool, status: 'allowed' }];
    case 'error':
      return [{ type: 'error', code: 'external_failed', message: redactText(line.message) }];
    case 'ignored':
    case 'file_edit':
    case 'usage':
    case 'completed':
      return [];
    default: {
      const unreachable: never = line;
      return unreachable;
    }
  }
}

export function toAgentEvents(lines: Iterable<string>): readonly AgentEvent[] {
  const events: AgentEvent[] = [];
  for (const raw of lines) {
    const parsed = parseStreamJsonLine(raw);
    if (parsed.ok) {
      events.push(...mapLineToAgentEvents(parsed.value));
    }
  }
  return events;
}
