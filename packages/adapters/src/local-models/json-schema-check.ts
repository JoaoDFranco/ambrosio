// SPDX-License-Identifier: Apache-2.0
// Structural check of model output against the JSON Schema subset that requests carry.

type JsonRecord = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function matchesType(type: string, value: unknown): boolean {
  switch (type) {
    case 'object':
      return isRecord(value);
    case 'array':
      return Array.isArray(value);
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    default:
      return false;
  }
}

function checkNumberBounds(schema: JsonRecord, value: number): boolean {
  const minimum = schema['minimum'];
  const maximum = schema['maximum'];
  return (
    (typeof minimum !== 'number' || value >= minimum) &&
    (typeof maximum !== 'number' || value <= maximum)
  );
}

function checkObject(schema: JsonRecord, value: JsonRecord): boolean {
  const required = schema['required'];
  if (Array.isArray(required)) {
    for (const key of required) {
      if (typeof key === 'string' && !(key in value)) {
        return false;
      }
    }
  }
  const properties = isRecord(schema['properties']) ? schema['properties'] : {};
  for (const [key, child] of Object.entries(value)) {
    const childSchema = properties[key];
    if (childSchema === undefined) {
      if (schema['additionalProperties'] === false) {
        return false;
      }
      continue;
    }
    if (!matchesJsonSchema(childSchema, child)) {
      return false;
    }
  }
  return true;
}

/**
 * Checks a parsed value against a JSON Schema using type, enum, const, bounds, object
 * properties, required keys, closed objects, array items and `anyOf`/`oneOf`. Keywords outside
 * that subset are ignored, so the check is a floor and never a false rejection.
 */
export function matchesJsonSchema(schema: unknown, value: unknown): boolean {
  if (schema === true || schema === undefined) {
    return true;
  }
  if (!isRecord(schema)) {
    return false;
  }
  const alternatives = schema['anyOf'] ?? schema['oneOf'];
  if (Array.isArray(alternatives)) {
    return alternatives.some((candidate) => matchesJsonSchema(candidate, value));
  }
  if ('const' in schema && schema['const'] !== value) {
    return false;
  }
  const enumValues = schema['enum'];
  if (Array.isArray(enumValues) && !enumValues.includes(value)) {
    return false;
  }
  const type = schema['type'];
  if (typeof type === 'string' && !matchesType(type, value)) {
    return false;
  }
  if (Array.isArray(type) && !type.some((t) => typeof t === 'string' && matchesType(t, value))) {
    return false;
  }
  if (typeof value === 'number' && !checkNumberBounds(schema, value)) {
    return false;
  }
  if (isRecord(value) && !checkObject(schema, value)) {
    return false;
  }
  if (Array.isArray(value) && schema['items'] !== undefined) {
    return value.every((item) => matchesJsonSchema(schema['items'], item));
  }
  return true;
}
