// SPDX-License-Identifier: Apache-2.0
// Read-only ticket access for import and intake snapshots, independent of the ticket provider.

import type { Result } from '@ambrosio/kernel';
import type { CanonicalTicketQuery } from '@ambrosio/schemas';

export type TicketSourceSnapshot = {
  readonly provider: string;
  readonly externalKey: string;
  readonly fetchedAt: Date;
  readonly payloadHash: string;
  readonly providerFields: unknown;
  readonly comments: unknown;
  readonly changelog: unknown;
  readonly links: unknown;
  readonly externalLinks: unknown;
  readonly attachmentsMeta: unknown;
};

export type TicketKeyPage = {
  readonly keys: readonly string[];
  readonly nextCursor: string | null;
};

export interface TicketReader {
  readonly provider: string;
  /** Turns a key or a provider URL into an external key; anything else is `validation_failed`. */
  resolveReference(raw: string): Result<string>;
  getIssue(key: string): Promise<Result<{ readonly key: string; readonly title: string }>>;
  snapshotIssue(
    key: string,
    options?: { readonly dropRestrictedFields?: boolean },
  ): Promise<Result<TicketSourceSnapshot>>;
  searchIssues(query: CanonicalTicketQuery, cursor: string | null): Promise<Result<TicketKeyPage>>;
  listChildren(parentKey: string, cursor: string | null): Promise<Result<TicketKeyPage>>;
}
