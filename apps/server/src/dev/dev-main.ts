// SPDX-License-Identifier: Apache-2.0
// The offline dev and demo entry point: the production start-up and shutdown path with the dev
// container, after the demo workspaces have been seeded.

import { err, ok } from '@ambrosio/kernel';

import type { AdapterOverrides } from '../container.js';
import { createRealDeps } from '../real-deps.js';
import { serve, type ServerDeps } from '../server-core.js';

import { buildDevContainer, createDevAdapters } from './dev-container.js';
import {
  NODE_SEED_FILES,
  describeSeededContent,
  seedOssDemo,
  type SeedFiles,
} from './oss-demo-seed.js';

export async function runDevServer(
  env: Readonly<Record<string, string | undefined>>,
  deps: ServerDeps = createRealDeps(),
  seedFiles: SeedFiles = NODE_SEED_FILES,
): Promise<number> {
  const given = deps.overrides;
  return serve(
    env,
    {
      ...deps,
      overrides: (config) =>
        createDevAdapters(config, env, typeof given === 'function' ? given(config) : (given ?? {}))
          .overrides,
    },
    {
      buildContainer: (config, overrides, options) =>
        buildDevContainer(config, env, overrides, options),
      prepare: async (config, overrides: AdapterOverrides | undefined) => {
        const built = await buildDevContainer(config, env, overrides);
        if (!built.ok) {
          return built;
        }
        const seeded = await seedOssDemo(built.value, seedFiles);
        const closed = await built.value.close();
        if (!seeded.ok) {
          return seeded;
        }
        for (const line of describeSeededContent(seeded.value.content)) {
          deps.stderr(line);
        }
        return closed.ok ? ok(seeded.value) : err(closed.error);
      },
    },
  );
}
