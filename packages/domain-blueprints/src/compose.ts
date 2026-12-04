// SPDX-License-Identifier: Apache-2.0
// Effective blueprint composition from core plus org, team, repo and personal overlays.

import { appError, err, isPayloadHash, ok, type AppError, type Result } from '@ambrosio/kernel';
import type { ModelClass, ThinkingLevel } from '@ambrosio/schemas';

import type { Blueprint } from './blueprint';

export const OVERLAY_LAYER_ORDER = ['org', 'team', 'repo', 'personal'] as const;
export type OverlayLayer = (typeof OVERLAY_LAYER_ORDER)[number];

export type BlueprintShellToolsOverlayPatch = {
  readonly deny?: readonly string[];
  readonly denyAdd?: readonly string[];
  readonly allow?: readonly string[];
};

export type BlueprintToolsOverlayPatch = {
  readonly shell?: BlueprintShellToolsOverlayPatch;
  readonly mcp?: readonly string[];
  readonly network?: boolean;
};

export type BlueprintBudgetsOverlayPatch = {
  readonly maxTurns?: number;
  readonly maxCostUsd?: number;
  readonly timeoutSec?: number;
};

export type BlueprintOverlayPatch = {
  readonly skills?: readonly string[];
  readonly rubrics?: readonly string[];
  readonly modelClass?: ModelClass;
  readonly thinking?: ThinkingLevel;
  readonly budgets?: BlueprintBudgetsOverlayPatch;
  readonly tools?: BlueprintToolsOverlayPatch;
  readonly repoGuidance?: readonly string[];
};

export type BlueprintOverlay = {
  readonly layer: OverlayLayer;
  readonly patch: BlueprintOverlayPatch;
};

export type FieldProvenance = {
  readonly layer: OverlayLayer;
};

export type EffectiveBlueprintTools = {
  readonly shell: {
    readonly allow: readonly string[];
    readonly deny: readonly string[];
  };
  readonly mcp: readonly string[];
  readonly network: boolean;
};

export type EffectiveBlueprint = {
  readonly blueprint: Blueprint;
  readonly contentHash: string;
  readonly modelClass: ModelClass;
  readonly thinking: ThinkingLevel;
  readonly skills: readonly string[];
  readonly rubrics: readonly string[];
  readonly budgets: {
    readonly maxTurns: number;
    readonly timeoutSec: number;
    readonly maxCostUsd?: number;
  };
  readonly tools: EffectiveBlueprintTools;
  readonly repoGuidance: readonly string[];
  readonly provenance: Readonly<Record<string, FieldProvenance>>;
  readonly overlays: readonly BlueprintOverlay[];
};

type MutableEffective = {
  modelClass: ModelClass;
  thinking: ThinkingLevel;
  skills: string[];
  rubrics: string[];
  budgets: {
    maxTurns: number;
    timeoutSec: number;
    maxCostUsd?: number;
  };
  tools: Blueprint['manifest']['spec']['tools'];
  repoGuidance: string[];
  provenance: Record<string, FieldProvenance>;
};

const OVERLAY_RANK: Readonly<Record<OverlayLayer, number>> = {
  org: 0,
  team: 1,
  repo: 2,
  personal: 3,
};

function layerRank(layer: OverlayLayer): number {
  return OVERLAY_RANK[layer];
}

function isPathLocked(path: string, lockedKeys: readonly string[]): boolean {
  for (const key of lockedKeys) {
    if (path === key) {
      return true;
    }
    if (path.startsWith(`${key}.`) || path.startsWith(`${key}/`)) {
      return true;
    }
    if (key.startsWith(`${path}.`) || key.startsWith(`${path}/`)) {
      return true;
    }
  }
  return false;
}

function isRepoGuidancePointer(entry: string): boolean {
  if (entry.includes('\n') || entry.includes('\r')) {
    return false;
  }
  if (entry.startsWith('/') || entry.includes('..')) {
    return false;
  }
  return entry.length > 0;
}

function forbiddenOverlay(
  layer: OverlayLayer,
  path: string,
  reason: string,
): Result<never, AppError> {
  return err(
    appError('forbidden', reason, {
      layer,
      path,
    }),
  );
}

function appendUnique(existing: string[], additions: readonly string[] | undefined): string[] {
  if (additions === undefined || additions.length === 0) {
    return existing;
  }
  const next = [...existing];
  for (const entry of additions) {
    if (!next.includes(entry)) {
      next.push(entry);
    }
  }
  return next;
}

function recordProvenance(
  provenance: Record<string, FieldProvenance>,
  path: string,
  layer: OverlayLayer,
): void {
  provenance[path] = { layer };
}

function assertPositiveInteger(
  value: number | undefined,
  path: string,
  layer: OverlayLayer,
): Result<number | undefined, AppError> {
  if (value === undefined) {
    return ok(undefined);
  }
  if (!Number.isInteger(value) || value < 1) {
    return forbiddenOverlay(layer, path, 'Budget value must be a positive integer');
  }
  return ok(value);
}

function applyModelClassOverride(
  state: MutableEffective,
  next: ModelClass | undefined,
  layer: OverlayLayer,
  lockedKeys: readonly string[],
  provenance: Record<string, FieldProvenance>,
): Result<void, AppError> {
  if (next === undefined) {
    return ok(undefined);
  }
  if (isPathLocked('spec.modelClass', lockedKeys)) {
    return forbiddenOverlay(layer, 'spec.modelClass', 'Overlay cannot change a locked field');
  }
  if (next === state.modelClass) {
    return ok(undefined);
  }
  state.modelClass = next;
  recordProvenance(provenance, 'spec.modelClass', layer);
  return ok(undefined);
}

function applyThinkingOverride(
  state: MutableEffective,
  next: ThinkingLevel | undefined,
  layer: OverlayLayer,
  lockedKeys: readonly string[],
  provenance: Record<string, FieldProvenance>,
): Result<void, AppError> {
  if (next === undefined) {
    return ok(undefined);
  }
  if (isPathLocked('spec.thinking', lockedKeys)) {
    return forbiddenOverlay(layer, 'spec.thinking', 'Overlay cannot change a locked field');
  }
  if (next === state.thinking) {
    return ok(undefined);
  }
  state.thinking = next;
  recordProvenance(provenance, 'spec.thinking', layer);
  return ok(undefined);
}

function applyBudgetOverrides(
  state: MutableEffective,
  patch: BlueprintBudgetsOverlayPatch | undefined,
  layer: OverlayLayer,
  lockedKeys: readonly string[],
  provenance: Record<string, FieldProvenance>,
): Result<void, AppError> {
  if (patch === undefined) {
    return ok(undefined);
  }
  const maxTurns = assertPositiveInteger(patch.maxTurns, 'spec.budgets.maxTurns', layer);
  if (!maxTurns.ok) {
    return maxTurns;
  }
  const timeoutSec = assertPositiveInteger(patch.timeoutSec, 'spec.budgets.timeoutSec', layer);
  if (!timeoutSec.ok) {
    return timeoutSec;
  }
  if (patch.maxCostUsd !== undefined) {
    if (typeof patch.maxCostUsd !== 'number' || patch.maxCostUsd < 0) {
      return forbiddenOverlay(
        layer,
        'spec.budgets.maxCostUsd',
        'Budget maxCostUsd must be non-negative',
      );
    }
    if (isPathLocked('spec.budgets.maxCostUsd', lockedKeys)) {
      return forbiddenOverlay(
        layer,
        'spec.budgets.maxCostUsd',
        'Overlay cannot change a locked field',
      );
    }
    state.budgets = { ...state.budgets, maxCostUsd: patch.maxCostUsd };
    recordProvenance(provenance, 'spec.budgets.maxCostUsd', layer);
  }
  if (maxTurns.value !== undefined) {
    if (isPathLocked('spec.budgets.maxTurns', lockedKeys)) {
      return forbiddenOverlay(
        layer,
        'spec.budgets.maxTurns',
        'Overlay cannot change a locked field',
      );
    }
    state.budgets = { ...state.budgets, maxTurns: maxTurns.value };
    recordProvenance(provenance, 'spec.budgets.maxTurns', layer);
  }
  if (timeoutSec.value !== undefined) {
    if (isPathLocked('spec.budgets.timeoutSec', lockedKeys)) {
      return forbiddenOverlay(
        layer,
        'spec.budgets.timeoutSec',
        'Overlay cannot change a locked field',
      );
    }
    state.budgets = { ...state.budgets, timeoutSec: timeoutSec.value };
    recordProvenance(provenance, 'spec.budgets.timeoutSec', layer);
  }
  return ok(undefined);
}

function applyToolsPatch(
  state: MutableEffective,
  patch: BlueprintToolsOverlayPatch | undefined,
  layer: OverlayLayer,
  lockedKeys: readonly string[],
  provenance: Record<string, FieldProvenance>,
): Result<void, AppError> {
  if (patch === undefined) {
    return ok(undefined);
  }
  const current = state.tools;
  let nextShellAllow = current.shell.allow;
  let nextShellDeny = current.shell.deny;
  const shell = patch.shell;
  if (shell !== undefined) {
    if (
      isPathLocked('spec.tools.shell', lockedKeys) ||
      isPathLocked('spec.tools.shell.allow', lockedKeys) ||
      isPathLocked('spec.tools.shell.deny', lockedKeys)
    ) {
      return forbiddenOverlay(layer, 'spec.tools.shell', 'Overlay cannot change a locked field');
    }
    if (shell.deny !== undefined && shell.denyAdd !== undefined) {
      return forbiddenOverlay(
        layer,
        'spec.tools.shell',
        'Shell deny patch cannot combine full deny list and denyAdd',
      );
    }
    if (shell.deny !== undefined) {
      for (const entry of current.shell.deny) {
        if (!shell.deny.includes(entry)) {
          return forbiddenOverlay(
            layer,
            'spec.tools.shell.deny',
            'Tool restrictions cannot remove shell deny entries',
          );
        }
      }
      for (const entry of shell.deny) {
        if (!nextShellDeny.includes(entry)) {
          nextShellDeny = [...nextShellDeny, entry];
        }
      }
    }
    if (shell.denyAdd !== undefined) {
      for (const entry of shell.denyAdd) {
        if (!nextShellDeny.includes(entry)) {
          nextShellDeny = [...nextShellDeny, entry];
        }
      }
    }
    if (shell.allow !== undefined) {
      for (const entry of shell.allow) {
        if (!current.shell.allow.includes(entry)) {
          return forbiddenOverlay(
            layer,
            'spec.tools.shell.allow',
            'Tool restrictions cannot add shell allow entries',
          );
        }
      }
      if (shell.allow.length > current.shell.allow.length) {
        return forbiddenOverlay(
          layer,
          'spec.tools.shell.allow',
          'Tool restrictions cannot add shell allow entries',
        );
      }
      nextShellAllow = [...shell.allow];
    }
  }
  let nextMcp = current.mcp;
  if (patch.mcp !== undefined) {
    if (isPathLocked('spec.tools.mcp', lockedKeys)) {
      return forbiddenOverlay(layer, 'spec.tools.mcp', 'Overlay cannot change a locked field');
    }
    for (const entry of patch.mcp) {
      if (!current.mcp.includes(entry)) {
        return forbiddenOverlay(
          layer,
          'spec.tools.mcp',
          'Tool restrictions cannot add MCP servers',
        );
      }
    }
    if (patch.mcp.length > current.mcp.length) {
      return forbiddenOverlay(layer, 'spec.tools.mcp', 'Tool restrictions cannot add MCP servers');
    }
    nextMcp = [...patch.mcp];
  }
  let nextNetwork = current.network;
  if (patch.network !== undefined) {
    if (isPathLocked('spec.tools.network', lockedKeys)) {
      return forbiddenOverlay(layer, 'spec.tools.network', 'Overlay cannot change a locked field');
    }
    if (patch.network === true && !current.network) {
      return forbiddenOverlay(
        layer,
        'spec.tools.network',
        'Tool restrictions cannot enable network',
      );
    }
    if (patch.network === true && current.network) {
      return forbiddenOverlay(
        layer,
        'spec.tools.network',
        'Tool restrictions cannot enable network',
      );
    }
    if (patch.network === false && current.network) {
      nextNetwork = false;
    }
  }
  const toolsChanged =
    nextShellAllow !== current.shell.allow ||
    nextShellDeny !== current.shell.deny ||
    nextMcp !== current.mcp ||
    nextNetwork !== current.network;
  state.tools = {
    shell: { allow: [...nextShellAllow], deny: [...nextShellDeny] },
    mcp: [...nextMcp],
    network: nextNetwork,
  };
  if (toolsChanged) {
    if (shell !== undefined) {
      if (shell.allow !== undefined) {
        recordProvenance(provenance, 'spec.tools.shell.allow', layer);
      }
      if (shell.deny !== undefined || shell.denyAdd !== undefined) {
        recordProvenance(provenance, 'spec.tools.shell.deny', layer);
      }
    }
    if (patch.mcp !== undefined) {
      recordProvenance(provenance, 'spec.tools.mcp', layer);
    }
    if (patch.network !== undefined) {
      recordProvenance(provenance, 'spec.tools.network', layer);
    }
  }
  return ok(undefined);
}

function applyOverlay(
  state: MutableEffective,
  overlay: BlueprintOverlay,
  lockedKeys: readonly string[],
): Result<void, AppError> {
  const { layer, patch } = overlay;
  if (patch.skills !== undefined) {
    if (isPathLocked('spec.skills', lockedKeys)) {
      return forbiddenOverlay(layer, 'spec.skills', 'Overlay cannot change a locked field');
    }
    const before = new Set(state.skills);
    const after = appendUnique(state.skills, patch.skills);
    if (after.length < before.size) {
      return forbiddenOverlay(layer, 'spec.skills', 'Overlays cannot remove skills');
    }
    if (after.length > before.size) {
      state.skills = after;
      recordProvenance(state.provenance, 'spec.skills', layer);
    }
  }
  if (patch.rubrics !== undefined) {
    if (isPathLocked('spec.rubrics', lockedKeys)) {
      return forbiddenOverlay(layer, 'spec.rubrics', 'Overlay cannot change a locked field');
    }
    const before = new Set(state.rubrics);
    const after = appendUnique(state.rubrics, patch.rubrics);
    if (after.length < before.size) {
      return forbiddenOverlay(layer, 'spec.rubrics', 'Overlays cannot remove rubrics');
    }
    if (after.length > before.size) {
      state.rubrics = after;
      recordProvenance(state.provenance, 'spec.rubrics', layer);
    }
  }
  const modelClass = applyModelClassOverride(
    state,
    patch.modelClass,
    layer,
    lockedKeys,
    state.provenance,
  );
  if (!modelClass.ok) {
    return modelClass;
  }
  const thinking = applyThinkingOverride(
    state,
    patch.thinking,
    layer,
    lockedKeys,
    state.provenance,
  );
  if (!thinking.ok) {
    return thinking;
  }
  const budgets = applyBudgetOverrides(state, patch.budgets, layer, lockedKeys, state.provenance);
  if (!budgets.ok) {
    return budgets;
  }
  const tools = applyToolsPatch(state, patch.tools, layer, lockedKeys, state.provenance);
  if (!tools.ok) {
    return tools;
  }
  if (patch.repoGuidance !== undefined) {
    if (layer !== 'repo') {
      return forbiddenOverlay(
        layer,
        'repoGuidance',
        'Repo guidance overlays are allowed only from the repo layer',
      );
    }
    if (isPathLocked('repoGuidance', lockedKeys) || isPathLocked('spec.repoGuidance', lockedKeys)) {
      return forbiddenOverlay(layer, 'repoGuidance', 'Overlay cannot change a locked field');
    }
    for (const entry of patch.repoGuidance) {
      if (!isRepoGuidancePointer(entry)) {
        return forbiddenOverlay(
          layer,
          'repoGuidance',
          'Repo guidance entries must be repository-relative path pointers',
        );
      }
    }
    const before = state.repoGuidance.length;
    const after = appendUnique(state.repoGuidance, patch.repoGuidance);
    if (after.length > before) {
      state.repoGuidance = after;
      recordProvenance(state.provenance, 'repoGuidance', layer);
    }
  }
  return ok(undefined);
}

function emptyProvenance(): Record<string, FieldProvenance> {
  return Object.create(null) as Record<string, FieldProvenance>;
}

/** Composes the effective blueprint by applying overlays in org, team, repo, personal order. */
export function composeEffectiveBlueprint(
  core: Blueprint,
  overlays: readonly BlueprintOverlay[],
  lockedKeys: readonly string[],
  contentHash: string,
): Result<EffectiveBlueprint, AppError> {
  if (!isPayloadHash(contentHash)) {
    return err(
      appError('validation_failed', 'Blueprint content hash is missing or invalid', {
        contentHash,
      }),
    );
  }
  const spec = core.manifest.spec;
  if (spec.budgets.maxTurns === undefined) {
    return err(
      appError('validation_failed', 'Blueprint budgets.maxTurns is required for composition', {
        path: 'spec.budgets.maxTurns',
      }),
    );
  }
  const state: MutableEffective = {
    modelClass: spec.modelClass,
    thinking: spec.thinking,
    skills: [...spec.skills],
    rubrics: [...spec.rubrics],
    budgets: {
      maxTurns: spec.budgets.maxTurns,
      timeoutSec: spec.budgets.timeoutSec,
      ...(spec.budgets.maxCostUsd !== undefined ? { maxCostUsd: spec.budgets.maxCostUsd } : {}),
    },
    tools: spec.tools,
    repoGuidance: [],
    provenance: emptyProvenance(),
  };
  const ordered = [...overlays].sort((left, right) => {
    const rankDelta = layerRank(left.layer) - layerRank(right.layer);
    if (rankDelta !== 0) {
      return rankDelta;
    }
    return 0;
  });
  const applied: BlueprintOverlay[] = [];
  for (const overlay of ordered) {
    const result = applyOverlay(state, overlay, lockedKeys);
    if (!result.ok) {
      return result;
    }
    applied.push(overlay);
  }
  const frozenProvenance = emptyProvenance();
  for (const path of Object.keys(state.provenance).sort()) {
    const entry = state.provenance[path];
    if (entry !== undefined) {
      frozenProvenance[path] = Object.freeze({ layer: entry.layer });
    }
  }
  return ok(
    Object.freeze({
      blueprint: core,
      contentHash,
      modelClass: state.modelClass,
      thinking: state.thinking,
      skills: Object.freeze([...state.skills]),
      rubrics: Object.freeze([...state.rubrics]),
      budgets: Object.freeze({ ...state.budgets }),
      tools: Object.freeze({
        shell: Object.freeze({
          allow: Object.freeze([...state.tools.shell.allow]),
          deny: Object.freeze([...state.tools.shell.deny]),
        }),
        mcp: Object.freeze([...state.tools.mcp]),
        network: state.tools.network,
      }),
      repoGuidance: Object.freeze([...state.repoGuidance]),
      provenance: Object.freeze(frozenProvenance),
      overlays: Object.freeze(applied.map((entry) => Object.freeze({ ...entry }))),
    }),
  );
}
