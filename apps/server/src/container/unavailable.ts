// SPDX-License-Identifier: Apache-2.0
// Fail-closed answers for capabilities a workspace does not have. A port built with
// `unavailablePort` answers every call with an `unavailable` error that names the capability, so
// a route that needs it returns a problem response and nothing runs.

import { appError, err, type AppError, type Result } from '@ambrosio/kernel';

export type CapabilityName = string;

export function unavailableError(capability: CapabilityName, operation?: string): AppError {
  return appError('unavailable', `${capability} is not available in this workspace`, {
    capability,
    ...(operation === undefined ? {} : { operation }),
  });
}

export function unavailableResult<T>(capability: CapabilityName, operation?: string): Result<T> {
  return err(unavailableError(capability, operation));
}

/**
 * A port whose every method resolves to an `unavailable` result, except the members named in
 * `overrides`, which are used as given. The returned object is not thenable, so awaiting it is
 * safe. Use it only for ports whose other methods return a promise of a `Result`.
 */
export function unavailablePort<T extends object>(
  capability: CapabilityName,
  overrides: Partial<T> = {},
): T {
  return new Proxy(
    {},
    {
      get: (_target, property): unknown => {
        if (typeof property === 'symbol' || property === 'then') {
          return undefined;
        }
        if (Object.hasOwn(overrides, property)) {
          return (overrides as Record<string, unknown>)[property];
        }
        return (): Promise<Result<never>> =>
          Promise.resolve(unavailableResult(capability, property));
      },
    },
  ) as T;
}

/**
 * Route dependencies in which every member is a port that answers `unavailable`. Members that
 * are not ports (clocks, constants) and ports with streaming methods come in through `overrides`.
 */
export function unavailableDeps<D extends object>(
  capability: CapabilityName,
  overrides: Partial<D> = {},
): D {
  return new Proxy(
    {},
    {
      get: (_target, property): unknown => {
        if (typeof property === 'symbol' || property === 'then') {
          return undefined;
        }
        if (Object.hasOwn(overrides, property)) {
          return (overrides as Record<string, unknown>)[property];
        }
        return unavailablePort(`${capability} ${property}`);
      },
    },
  ) as D;
}

/** An event source with nothing to read: the feed is unavailable and a subscription never fires. */
export function closedEventSource(capability: CapabilityName): {
  feed(): Promise<Result<never>>;
  subscribe(): () => void;
} {
  return {
    feed: () => Promise.resolve(unavailableResult(capability, 'feed')),
    subscribe: () => () => undefined,
  };
}
