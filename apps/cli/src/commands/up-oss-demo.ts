// SPDX-License-Identifier: Apache-2.0
/**
 * `up --oss-demo` support: the demo needs no key, token or account. The detached starter turns
 * the flag into an environment variable for the server, and the command prints the two demo
 * workspaces and how to open one.
 */

/** Environment variable the server reads to seed and serve the demo workspaces. */
export const OSS_DEMO_ENV_NAME = 'AMBROSIO_OSS_DEMO' as const;

/** Value the starter gives the variable in the server environment. */
export const OSS_DEMO_ENV_VALUE = '1' as const;

export const OSS_DEMO_WORKSPACES = ['ws-oss-feature', 'ws-oss-study'] as const;

export type OssDemoSummary = {
  readonly workspaces: readonly string[];
  readonly openHint: string;
};

export function ossDemoSummary(): OssDemoSummary {
  const first = OSS_DEMO_WORKSPACES[0];
  return {
    workspaces: OSS_DEMO_WORKSPACES,
    openHint: `ambrosio open --workspace ${first}`,
  };
}

export function describeOssDemo(base: string, summary: OssDemoSummary): string {
  return [
    base,
    'demo workspaces (no key, token or account needed):',
    ...summary.workspaces.map((slug) => `  ${slug}`),
    `open one with: ${summary.openHint}`,
  ].join('\n');
}
