// SPDX-License-Identifier: Apache-2.0
/** Request-scoped identity passed into use cases. */
export interface UseCaseContext {
  readonly actor: string;
  readonly workspaceId: string;
  readonly requestId: string;
}
