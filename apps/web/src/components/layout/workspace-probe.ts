// SPDX-License-Identifier: Apache-2.0
/** Health probe shared by every control that opens another workspace. */

import { createApiClient } from '../../api/client.js';

export type WorkspaceProbeResult =
  | { readonly kind: 'ready' }
  | { readonly kind: 'reconnect' }
  | { readonly kind: 'failed'; readonly message: string };

/** Asks a workspace for its health; a hibernated workspace wakes while the call is pending. */
export async function probeWorkspace(
  slug: string,
  fetchOverride?: typeof fetch,
): Promise<WorkspaceProbeResult> {
  const client = createApiClient({ fetch: fetchOverride, workspaceSlug: slug });
  const result = await client.get('/health', { responseType: 'text' });
  if (result.ok) {
    return { kind: 'ready' };
  }
  if (result.error.status === 401) {
    return { kind: 'reconnect' };
  }
  return { kind: 'failed', message: result.error.title };
}

/** Command that signs in to a workspace whose session cookie is missing or expired. */
export function reconnectCommand(slug: string): string {
  return `ambrosio open --workspace ${slug}`;
}
