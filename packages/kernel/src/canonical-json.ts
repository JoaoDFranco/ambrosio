// SPDX-License-Identifier: Apache-2.0
// Deterministic canonical JSON so approval payload hashes and content hashes are reproducible.

export type CanonicalJsonReason = 'non_finite_number' | 'cycle' | 'unsupported_type';

/** Thrown when a value cannot be serialised to canonical JSON. */
export class CanonicalJsonError extends Error {
  override readonly name: string;
  readonly reason: CanonicalJsonReason;
  readonly path: string;

  constructor(reason: CanonicalJsonReason, path: string) {
    super(`canonical JSON ${reason} at ${path || '/'}`);
    this.name = 'CanonicalJsonError';
    this.reason = reason;
    this.path = path;
  }
}

/** Serialises {@code value} to compact JSON with sorted object keys. */
export function canonicalJson(value: unknown): string {
  const stack = new Set<object>();
  return serialize(value, '', stack);
}

function serialize(value: unknown, path: string, stack: Set<object>): string {
  if (value === undefined) {
    throw new CanonicalJsonError('unsupported_type', path);
  }
  if (value === null) {
    return 'null';
  }
  const kind = typeof value;
  if (kind === 'boolean') {
    return value ? 'true' : 'false';
  }
  if (kind === 'number') {
    if (!Number.isFinite(value)) {
      throw new CanonicalJsonError('non_finite_number', path);
    }
    if (Object.is(value, -0)) {
      return '0';
    }
    return JSON.stringify(value);
  }
  if (kind === 'string') {
    return JSON.stringify(value);
  }
  if (kind === 'bigint' || kind === 'function' || kind === 'symbol') {
    throw new CanonicalJsonError('unsupported_type', path);
  }
  if (value instanceof Date) {
    return JSON.stringify(value.toISOString());
  }
  if (value instanceof Map || value instanceof Set) {
    throw new CanonicalJsonError('unsupported_type', path);
  }
  if (Array.isArray(value)) {
    return serializeArray(value, path, stack);
  }
  if (typeof value === 'object') {
    if (!isPlainObject(value)) {
      throw new CanonicalJsonError('unsupported_type', path);
    }
    return serializeObject(value as Record<string, unknown>, path, stack);
  }
  throw new CanonicalJsonError('unsupported_type', path);
}

function serializeArray(items: readonly unknown[], path: string, stack: Set<object>): string {
  return withActiveObject(items, path, stack, () => {
    const parts: string[] = [];
    for (let index = 0; index < items.length; index += 1) {
      const element = items[index];
      const elementPath = `${path}/${index}`;
      if (element === undefined) {
        // Default chosen: undefined array elements follow JSON.stringify parity.
        parts.push('null');
      } else {
        parts.push(serialize(element, elementPath, stack));
      }
    }
    return `[${parts.join(',')}]`;
  });
}

function serializeObject(
  record: Record<string, unknown>,
  path: string,
  stack: Set<object>,
): string {
  return withActiveObject(record, path, stack, () => {
    const keys = Object.keys(record).sort();
    const parts: string[] = [];
    for (const key of keys) {
      const propertyValue = record[key];
      if (propertyValue === undefined) {
        continue;
      }
      const keyPath = `${path}/${escapeJsonPointer(key)}`;
      parts.push(`${JSON.stringify(key)}:${serialize(propertyValue, keyPath, stack)}`);
    }
    return `{${parts.join(',')}}`;
  });
}

function withActiveObject<T>(value: object, path: string, stack: Set<object>, body: () => T): T {
  if (stack.has(value)) {
    throw new CanonicalJsonError('cycle', path);
  }
  stack.add(value);
  try {
    return body();
  } finally {
    stack.delete(value);
  }
}

function isPlainObject(value: object): boolean {
  const proto: object | null = Reflect.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function escapeJsonPointer(token: string): string {
  return token.replace(/~/g, '~0').replace(/\//g, '~1');
}
