// SPDX-License-Identifier: Apache-2.0
// Builds a minimal value that satisfies a JSON schema, so contract tests can send schema-valid
// request bodies and answer a client with schema-valid response bodies without hand-written
// fixtures for every route.
import net from 'node:net';

const SAMPLE_UUID = '018f1234-5678-7890-abcd-ef1234567890';
const MAX_DEPTH = 8;
const SAMPLE_INSTANT = '2026-03-01T09:00:00.000Z';

/** Preferred enum members, so a polled job or run answers as finished and the poll ends. */
const TERMINAL_STATES: readonly string[] = [
  'succeeded',
  'completed',
  'complete',
  'done',
  'passed',
  'ready',
];

const STRING_CANDIDATES: readonly string[] = [
  'sample',
  SAMPLE_UUID,
  'a'.repeat(64),
  `sha256:${'a'.repeat(64)}`,
  'a'.repeat(40),
  SAMPLE_INSTANT,
  '2026-03-01',
  '1.0.0',
  '1',
  'acme/sample',
  `acme.${'A'.repeat(43)}`,
  'ambrosio.ticket/story@1',
  'sample@1',
  'acme-sample',
  'team:core',
  'personal',
];

type Schema = {
  readonly type?: string | readonly string[];
  readonly const?: unknown;
  readonly enum?: readonly unknown[];
  readonly anyOf?: readonly Schema[];
  readonly oneOf?: readonly Schema[];
  readonly allOf?: readonly Schema[];
  readonly properties?: Readonly<Record<string, Schema>>;
  readonly required?: readonly string[];
  readonly items?: Schema;
  readonly minItems?: number;
  readonly minLength?: number;
  readonly minimum?: number;
  readonly exclusiveMinimum?: number;
  readonly pattern?: string;
  readonly format?: string;
  readonly default?: unknown;
  readonly $ref?: string;
};

function sampleString(schema: Schema): string {
  if (schema.format === 'date-time') {
    return SAMPLE_INSTANT;
  }
  if (schema.format === 'uuid') {
    return SAMPLE_UUID;
  }
  const pattern = schema.pattern === undefined ? undefined : new RegExp(schema.pattern);
  const minLength = schema.minLength ?? 0;
  const fits = (candidate: string): boolean =>
    candidate.length >= minLength && (pattern === undefined || pattern.test(candidate));
  return STRING_CANDIDATES.find(fits) ?? 'sample'.padEnd(minLength, 'x');
}

function sampleNumber(schema: Schema): number {
  const floor =
    schema.minimum ?? (schema.exclusiveMinimum === undefined ? 0 : schema.exclusiveMinimum + 1);
  return Math.max(floor, 0);
}

export type SampleOptions = {
  /** Property names left out of every object. */
  readonly omit?: ReadonlySet<string>;
};

/**
 * A schema-valid value built from the required members only. Property names listed in `omit`
 * are left out of every object, which lets a test drop a field such as `approvalId`.
 */
export function sampleValue(schema: unknown, options: SampleOptions = {}): unknown {
  return sampleAt(schema, options.omit ?? new Set(), 0);
}

function sampleAt(schema: unknown, omit: ReadonlySet<string>, depth: number): unknown {
  const node = (schema ?? {}) as Schema;
  if (depth > MAX_DEPTH || node.$ref !== undefined) {
    return {};
  }
  if (node.const !== undefined) {
    return node.const;
  }
  if (node.enum !== undefined) {
    return node.enum.find((value) => TERMINAL_STATES.includes(String(value))) ?? node.enum[0];
  }
  if (node.default !== undefined) {
    return node.default;
  }
  const union = node.anyOf ?? node.oneOf;
  if (union !== undefined) {
    const first =
      union.find((entry) => TERMINAL_STATES.includes(String(entry.const))) ??
      union.find((entry) => entry.type !== 'null') ??
      union[0];
    return sampleAt(first, omit, depth + 1);
  }
  if (node.allOf !== undefined) {
    const merged: Record<string, unknown> = {};
    for (const entry of node.allOf) {
      Object.assign(merged, sampleAt(entry, omit, depth + 1) as Record<string, unknown>);
    }
    return merged;
  }
  const type =
    typeof node.type === 'string' || node.type === undefined
      ? node.type
      : (node.type.find((entry) => entry !== 'null') ?? 'null');
  switch (type) {
    case 'object': {
      const out: Record<string, unknown> = {};
      for (const name of node.required ?? []) {
        if (!omit.has(name)) {
          out[name] =
            name === 'nextCursor' ? null : sampleAt(node.properties?.[name], omit, depth + 1);
        }
      }
      return out;
    }
    case 'array':
      return Array.from({ length: node.minItems ?? 0 }, () =>
        sampleAt(node.items, omit, depth + 1),
      );
    case 'string':
      return sampleString(node);
    case 'integer':
    case 'number':
      return sampleNumber(node);
    case 'boolean':
      return false;
    case 'null':
      return null;
    case undefined:
    default:
      return {};
  }
}

/** Reserves a free loopback port by binding port 0, so a test never depends on a fixed port. */
export async function reserveLoopbackPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
  return port;
}
