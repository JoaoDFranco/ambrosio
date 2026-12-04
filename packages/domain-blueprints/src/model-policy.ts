// SPDX-License-Identifier: Apache-2.0
// Model class resolution for interactive and background blueprint lanes.

import { appError, assertNever, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import type { ModelClass, ModelJobProfile, ModelProfiles, ThinkingLevel } from '@ambrosio/schemas';
import { THINKING_LEVELS } from '@ambrosio/schemas';

import type { EffectiveBlueprint } from './compose';
import { MODEL_CLASSES, type Lane } from './blueprint';

export type ModelClassMapping = Readonly<
  Partial<Record<ModelClass, { readonly model: string; readonly thinkingLevel: ThinkingLevel }>>
>;

export type ResolvedInteractiveModel = {
  readonly lane: 'interactive';
  readonly runner: 'cursor';
  readonly cursorModel: string;
  readonly thinking: ThinkingLevel;
};

export type ResolvedBackgroundProfileModel = {
  readonly lane: 'background';
  readonly profile: ModelJobProfile;
  readonly thinking: ThinkingLevel;
};

export type ResolvedBackgroundFallbackModel = {
  readonly lane: 'background';
  readonly cursorModel: string;
  readonly thinking: ThinkingLevel;
  readonly fallback: true;
};

export type ResolvedModel =
  ResolvedInteractiveModel | ResolvedBackgroundProfileModel | ResolvedBackgroundFallbackModel;

const MODEL_CLASS_SET: ReadonlySet<string> = new Set(MODEL_CLASSES);
const THINKING_LEVEL_SET: ReadonlySet<string> = new Set(THINKING_LEVELS);

function compareJobKey(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

function findProfileForClass(
  modelClass: ModelClass,
  profiles: ModelProfiles,
): ModelJobProfile | undefined {
  const jobs = Object.entries(profiles.jobs).sort(([left], [right]) => compareJobKey(left, right));
  for (const [, job] of jobs) {
    if (job.enabled === false) {
      continue;
    }
    if (job.modelClass === modelClass) {
      return job;
    }
  }
  return undefined;
}

function validatedThinking(
  effectiveThinking: ThinkingLevel,
  mappingThinking: ThinkingLevel | undefined,
): Result<ThinkingLevel, AppError> {
  if (!THINKING_LEVEL_SET.has(effectiveThinking)) {
    return err(
      appError('validation_failed', 'Blueprint thinking level is not allowed', {
        thinking: effectiveThinking,
      }),
    );
  }
  if (mappingThinking !== undefined && !THINKING_LEVEL_SET.has(mappingThinking)) {
    return err(
      appError('validation_failed', 'Model class mapping thinking level is not allowed', {
        thinking: mappingThinking,
      }),
    );
  }
  return ok(effectiveThinking);
}

/** Resolves the runtime model for a blueprint from class mappings and background profiles. */
export function resolveModel(
  blueprint: Pick<EffectiveBlueprint, 'modelClass' | 'thinking'> & {
    readonly blueprint: { readonly manifest: { readonly spec: { readonly lane: Lane } } };
  },
  mapping: ModelClassMapping,
  profiles: ModelProfiles,
): Result<ResolvedModel, AppError> {
  const lane = blueprint.blueprint.manifest.spec.lane;
  const modelClass = blueprint.modelClass;
  if (!MODEL_CLASS_SET.has(modelClass)) {
    return err(
      appError('validation_failed', 'Unknown model class', {
        modelClass,
      }),
    );
  }
  const classMapping = mapping[modelClass];
  switch (lane) {
    case 'interactive': {
      if (classMapping === undefined) {
        return err(
          appError(
            'validation_failed',
            'Interactive blueprint model class is not mapped to Cursor',
            {
              modelClass,
            },
          ),
        );
      }
      const thinking = validatedThinking(blueprint.thinking, classMapping.thinkingLevel);
      if (!thinking.ok) {
        return thinking;
      }
      return ok({
        lane: 'interactive',
        runner: 'cursor',
        cursorModel: classMapping.model,
        thinking: thinking.value,
      });
    }
    case 'background': {
      const profile = findProfileForClass(modelClass, profiles);
      const thinking = validatedThinking(blueprint.thinking, classMapping?.thinkingLevel);
      if (!thinking.ok) {
        return thinking;
      }
      if (profile !== undefined) {
        return ok({
          lane: 'background',
          profile,
          thinking: thinking.value,
        });
      }
      if (classMapping === undefined) {
        return err(
          appError('validation_failed', 'Background model class has no profile or Cursor mapping', {
            modelClass,
          }),
        );
      }
      return ok({
        lane: 'background',
        cursorModel: classMapping.model,
        thinking: thinking.value,
        fallback: true,
      });
    }
    default:
      return assertNever(lane);
  }
}
