// SPDX-License-Identifier: Apache-2.0
// Programmer-error helpers: invariants and exhaustiveness. Expected failures use Result instead.

/** Thrown when a programmer error or broken invariant is detected. */
export class InvariantError extends Error {
  override readonly name: string;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'InvariantError';
  }
}

/**
 * Asserts that `condition` is truthy; otherwise throws {@link InvariantError}.
 */
export function invariant(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new InvariantError(message);
  }
}

/**
 * Marks a switch branch as unreachable; throws when called at runtime.
 */
export function assertNever(x: never): never {
  throw new InvariantError(`Unexpected value: ${formatUnexpectedValue(x)}`);
}

function formatUnexpectedValue(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  if (value === undefined) {
    return 'undefined';
  }
  if (typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  if (typeof value === 'symbol') {
    return value.toString();
  }
  if (typeof value === 'function') {
    const name = value.name.length > 0 ? value.name : 'anonymous';
    return `[Function ${name}]`;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return '[Unserializable value]';
  }
}
