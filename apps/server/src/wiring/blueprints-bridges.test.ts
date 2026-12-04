// SPDX-License-Identifier: Apache-2.0
import type { UseCaseContext } from '@ambrosio/app-kit';
import type { CompileResult, CompiledBlueprintFile } from '@ambrosio/app-blueprints';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import type { HarnessArtifactBundle } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import { TEST_CONTEXT } from './test-support.js';
import {
  CompiledBlueprintBridge,
  createBlueprintsBridges,
  type RunBundleArtifacts,
} from './blueprints-bridges.js';

const HASH = `sha256:${'c'.repeat(64)}`;
const FILE: CompiledBlueprintFile = {
  path: 'agents/writer.md',
  content: '# Writer',
  sha256: `sha256:${'d'.repeat(64)}`,
};
const COMPILED: CompileResult = {
  files: [FILE],
  contentHash: HASH,
  pin: { key: 'standard', version: '1.2.0', contentHash: HASH, effectiveHash: HASH },
};
const BUNDLE: HarnessArtifactBundle = { artifacts: [], bundleSha256: HASH };

type Harness = {
  readonly bridge: CompiledBlueprintBridge;
  readonly compileCalls: { ctx: UseCaseContext; key: string; target: string }[];
  readonly artifactCalls: { ctx: UseCaseContext; input: unknown }[];
};

function build(
  compile: () => Promise<Result<CompileResult>>,
  artifacts: Result<HarnessArtifactBundle> = ok(BUNDLE),
): Harness {
  const compileCalls: Harness['compileCalls'] = [];
  const artifactCalls: Harness['artifactCalls'] = [];
  const source: RunBundleArtifacts = {
    artifactsFor: (ctx, input) => {
      artifactCalls.push({ ctx, input });
      return Promise.resolve(artifacts);
    },
  };
  const bridge = new CompiledBlueprintBridge(
    {
      compile: (ctx, key, target) => {
        compileCalls.push({ ctx, key, target });
        return compile();
      },
    },
    source,
  );
  return { bridge, compileCalls, artifactCalls };
}

describe('CompiledBlueprintBridge', () => {
  it('compiles the run bundle once and returns the compiled hash with its artifacts', async () => {
    const h = build(() => Promise.resolve(ok(COMPILED)));

    const result = await h.bridge.compiled(TEST_CONTEXT, { key: 'standard', version: '1.2.0' });

    expect(h.compileCalls).toEqual([{ ctx: TEST_CONTEXT, key: 'standard', target: 'run-bundle' }]);
    expect(h.artifactCalls).toEqual([
      { ctx: TEST_CONTEXT, input: { files: [FILE], contentHash: HASH } },
    ]);
    expect(result).toEqual(
      ok({ key: 'standard', version: '1.2.0', compiledHash: HASH, artifacts: BUNDLE }),
    );
  });

  it('refuses a version other than the one that compiles without building artifacts', async () => {
    const h = build(() => Promise.resolve(ok(COMPILED)));

    const result = await h.bridge.compiled(TEST_CONTEXT, { key: 'standard', version: '1.1.0' });

    expect(!result.ok && result.error.code).toBe('stale');
    expect(!result.ok && result.error.details).toEqual({
      key: 'standard',
      requested: '1.1.0',
      compiled: '1.2.0',
    });
    expect(h.artifactCalls).toEqual([]);
  });

  it('returns a compile failure unchanged and wraps a thrown one', async () => {
    const failure = appError(
      'precondition_failed',
      'Run bundle compilation requires a published blueprint',
    );
    const failing = build(() => Promise.resolve(err(failure)));
    const throwing = build(() => Promise.reject(new Error('crash')));

    expect(
      await failing.bridge.compiled(TEST_CONTEXT, { key: 'standard', version: '1.2.0' }),
    ).toEqual(err(failure));
    const thrown = await throwing.bridge.compiled(TEST_CONTEXT, {
      key: 'standard',
      version: '1.2.0',
    });
    expect(!thrown.ok && thrown.error.code).toBe('external_failed');
  });

  it('returns an artifact failure unchanged', async () => {
    const failure = appError('validation_failed', 'a compiled file is outside the bundle');
    const h = build(() => Promise.resolve(ok(COMPILED)), err(failure));

    const result = await h.bridge.compiled(TEST_CONTEXT, { key: 'standard', version: '1.2.0' });

    expect(result).toEqual(err(failure));
  });
});

describe('createBlueprintsBridges', () => {
  it('builds the compiled blueprint lookup', () => {
    const bridges = createBlueprintsBridges({
      compiler: { compile: () => Promise.resolve(err(appError('not_found', 'none'))) },
      artifacts: { artifactsFor: () => Promise.resolve(ok(BUNDLE)) },
    });

    expect(bridges.compiledBlueprints).toBeInstanceOf(CompiledBlueprintBridge);
  });
});
