// SPDX-License-Identifier: Apache-2.0
// Bridge of the work context to the blueprint registry: the compiled blueprint a run is pinned to.

import type { UseCaseContext } from '@ambrosio/app-kit';
import type { BlueprintCompileService, CompiledBlueprintFile } from '@ambrosio/app-blueprints';
import type { BlueprintLookupForRuns, CompiledBundleRef } from '@ambrosio/app-work';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import type { HarnessArtifactBundle } from '@ambrosio/schemas';

import { callProvider } from './bridge-call.js';

/** Turns the files a blueprint compiles to into the artifact bundle the harness mounts. */
export interface RunBundleArtifacts {
  artifactsFor(
    ctx: UseCaseContext,
    input: { readonly files: readonly CompiledBlueprintFile[]; readonly contentHash: string },
  ): Promise<Result<HarnessArtifactBundle>>;
}

/**
 * Serves the compiled run bundle of a published blueprint version. The compile service builds the
 * newest published version, so a request for another version is refused as stale instead of
 * handing the run a bundle it did not ask for.
 */
export class CompiledBlueprintBridge implements BlueprintLookupForRuns {
  private readonly compiler: Pick<BlueprintCompileService, 'compile'>;
  private readonly artifacts: RunBundleArtifacts;

  constructor(compiler: Pick<BlueprintCompileService, 'compile'>, artifacts: RunBundleArtifacts) {
    this.compiler = compiler;
    this.artifacts = artifacts;
  }

  async compiled(
    ctx: UseCaseContext,
    input: { readonly key: string; readonly version: string },
  ): Promise<Result<CompiledBundleRef>> {
    const compiled = await callProvider('the blueprint compile', () =>
      this.compiler.compile(ctx, input.key, 'run-bundle'),
    );
    if (!compiled.ok) {
      return compiled;
    }
    const { files, contentHash, pin } = compiled.value;
    if (pin.version !== input.version) {
      return err(
        appError('stale', 'the requested blueprint version is not the one that compiles', {
          key: input.key,
          requested: input.version,
          compiled: pin.version,
        }),
      );
    }
    const artifacts = await callProvider('the run bundle artifacts', () =>
      this.artifacts.artifactsFor(ctx, { files, contentHash }),
    );
    if (!artifacts.ok) {
      return artifacts;
    }
    return ok({
      key: input.key,
      version: input.version,
      compiledHash: contentHash,
      artifacts: artifacts.value,
    });
  }
}

export type BlueprintsBridgeDeps = {
  readonly compiler: Pick<BlueprintCompileService, 'compile'>;
  readonly artifacts: RunBundleArtifacts;
};

export type BlueprintsBridges = {
  readonly compiledBlueprints: BlueprintLookupForRuns;
};

export function createBlueprintsBridges(deps: BlueprintsBridgeDeps): BlueprintsBridges {
  return { compiledBlueprints: new CompiledBlueprintBridge(deps.compiler, deps.artifacts) };
}
