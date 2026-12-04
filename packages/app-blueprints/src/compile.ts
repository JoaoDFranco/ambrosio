// SPDX-License-Identifier: Apache-2.0
// Blueprint compilation to deterministic content-hashed targets.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import { COMPILE_TARGETS, type CompileTarget } from '@ambrosio/schemas';
import {
  PAYLOAD_HASH_PREFIX,
  appError,
  hashPayload,
  sha256Hex,
  type AppError,
  type Result,
  err,
  ok,
} from '@ambrosio/kernel';
import type { BlueprintPin, EffectiveBlueprint } from '@ambrosio/domain-blueprints';

import { BlueprintService } from './blueprints.js';
import type { BlueprintPorts, CompilerArtifact, CompilerFile } from './ports/blueprints.js';

export type { CompileTarget };

export type CompiledBlueprintFile = CompilerFile;

export type CompileResult = {
  readonly files: readonly CompiledBlueprintFile[];
  readonly contentHash: string;
  readonly pin: BlueprintPin;
};

function isCompileTarget(value: string): value is CompileTarget {
  return (COMPILE_TARGETS as readonly string[]).includes(value);
}

function compareCompiledPath(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

function isSafeRelativePath(path: string): boolean {
  if (path.length === 0 || path.startsWith('/') || path.includes('\\') || /^[A-Za-z]:/.test(path)) {
    return false;
  }
  return path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function normalizeCompiledArtifact(artifact: CompilerArtifact): Result<CompilerArtifact, AppError> {
  const sorted = [...artifact.files].sort((left, right) =>
    compareCompiledPath(left.path, right.path),
  );
  const normalized: CompilerFile[] = [];
  for (let index = 0; index < sorted.length; index += 1) {
    const file = sorted[index];
    if (file === undefined) {
      continue;
    }
    if (!isSafeRelativePath(file.path)) {
      return err(
        appError('validation_failed', 'Compiled file path must be a safe relative path', {
          path: file.path,
        }),
      );
    }
    const previous = normalized[normalized.length - 1];
    if (previous !== undefined && previous.path === file.path) {
      return err(
        appError('validation_failed', 'Compiled artifact contains duplicate file paths', {
          path: file.path,
        }),
      );
    }
    const expectedSha = `${PAYLOAD_HASH_PREFIX}${sha256Hex(file.content)}`;
    if (file.sha256 !== expectedSha) {
      return err(
        appError('validation_failed', 'Compiled file sha256 does not match content', {
          path: file.path,
        }),
      );
    }
    normalized.push(Object.freeze({ path: file.path, content: file.content, sha256: expectedSha }));
  }
  const contentHash = hashPayload(
    normalized.map((entry) => Object.freeze({ path: entry.path, sha256: entry.sha256 })),
  );
  if (contentHash !== artifact.contentHash) {
    return err(
      appError('validation_failed', 'Compiled contentHash does not match the file set', {
        expected: contentHash,
        reported: artifact.contentHash,
      }),
    );
  }
  return ok(Object.freeze({ files: Object.freeze(normalized), contentHash }));
}

export class BlueprintCompileService {
  private readonly uow: AppDeps['uow'];
  private readonly ports: BlueprintPorts;
  private readonly registry: BlueprintService;

  constructor(deps: AppDeps, ports: BlueprintPorts) {
    this.uow = deps.uow;
    this.ports = ports;
    this.registry = new BlueprintService(deps, ports);
  }

  async compile(
    ctx: UseCaseContext,
    key: string,
    target: string,
    repo?: string | null,
  ): Promise<Result<CompileResult, AppError>> {
    if (!isCompileTarget(target)) {
      return err(appError('validation_failed', 'Unknown compile target', { target }));
    }
    const compileTarget: CompileTarget = target;
    if (compileTarget === 'run-bundle') {
      const draft = await this.uow.read(async (tx) => {
        const row = await this.ports.blueprints.get(tx, key);
        return row;
      });
      if (!draft.ok) {
        return draft;
      }
      if (draft.value === null) {
        return err(appError('not_found', 'blueprint not found'));
      }
      if (draft.value.status !== 'published') {
        return err(
          appError('precondition_failed', 'Run bundle compilation requires a published blueprint'),
        );
      }
    }
    const effective = await this.registry.effective(ctx, key, repo);
    if (!effective.ok) {
      return effective;
    }
    return this.uow.read((tx) => this.compileEffective(tx, effective.value, compileTarget, key));
  }

  private async compileEffective(
    tx: Parameters<BlueprintPorts['blueprints']['get']>[0],
    effective: EffectiveBlueprint,
    target: CompileTarget,
    key: string,
  ): Promise<Result<CompileResult, AppError>> {
    const version = effective.blueprint.manifest.metadata.version;
    const row = await this.ports.blueprints.get(tx, key, version);
    if (!row.ok) {
      return row;
    }
    if (row.value === null) {
      return err(appError('not_found', 'blueprint not found'));
    }
    const compiled = await this.ports.compiler.compile(effective, target, row.value.files);
    if (!compiled.ok) {
      return compiled;
    }
    const normalized = normalizeCompiledArtifact(compiled.value);
    if (!normalized.ok) {
      return normalized;
    }
    const pin = this.registry.pinFromEffective(effective);
    return ok(
      Object.freeze({
        files: normalized.value.files,
        contentHash: normalized.value.contentHash,
        pin,
      }),
    );
  }
}
