// SPDX-License-Identifier: Apache-2.0
/** Opaque transaction handle; adapters cast to their driver-specific type. */
export interface Tx {
  readonly __brand: 'Tx';
}
