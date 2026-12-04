// SPDX-License-Identifier: Apache-2.0
// Field map projection shared by the studio preview and the publish approval payload.

import type { TicketFieldMap } from '@ambrosio/schemas';

/** Keys the cached field descriptors by field id for preview and approval payloads. */
export function fieldMapRecord(map: TicketFieldMap | null): Record<string, unknown> {
  const record: Record<string, unknown> = {};
  for (const field of map?.fields ?? []) {
    record[field.id] = {
      name: field.name,
      required: field.required,
      schemaType: field.schemaType,
      ...(field.allowedValues === undefined ? {} : { allowedValues: field.allowedValues }),
    };
  }
  return record;
}
