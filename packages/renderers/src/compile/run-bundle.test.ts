// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { isErr, isOk } from '@ambrosio/kernel';
import type { ContextManifestV2, ToolPolicy } from '@ambrosio/schemas';

import { compileRunBundle } from './run-bundle';
import { HOOK_EVENTS } from './hooks-config';

const toolPolicy: ToolPolicy = {
  version: 1,
  runId: 'run-1',
  stepId: 'implement',
  shell: { allow: ['git status'], deny: [] },
  mcp: { allow: [{ server: 'github', tool: 'search_code' }] },
  network: false,
  writeRoots: ['.'],
  forbiddenFlags: [],
};

const manifest: ContextManifestV2 = {
  stepId: '018f1234-5678-7890-abcd-ef1234567890',
  workItemId: '018f1234-5678-7890-abcd-ef1234567891',
  budgetTokens: 1000,
  usedTokens: 0,
  maxUnits: 10,
  changesetWatermark: 0,
  asOf: '2026-01-01T00:00:00.000Z',
  baseCommit: null,
  federatedBrainsMounted: [],
  subQueries: [],
  coverage: { ratio: 1, matchedConcepts: [], missingConcepts: [] },
  changesSinceLastRun: [],
  items: [],
  exclusions: { restricted: 0 },
  hash: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
};

const hooks = {
  hooksDir: '{{hooksDir}}',
  worktree: '{{worktree}}',
  scripts: {
    beforeShellExecution: 'before-shell-execution.mjs',
    beforeMCPExecution: 'before-mcp-execution.mjs',
    afterFileEdit: 'after-file-edit.mjs',
    beforeSubmitPrompt: 'before-submit-prompt.mjs',
    sessionStart: 'session-start.mjs',
  },
} as const;

describe('compileRunBundle', () => {
  it('emits prompt, manifest, tool policy, hooks and run marker with exclude paths', () => {
    const result = compileRunBundle({
      stepId: 'implement',
      prompt: '# Step prompt\n',
      manifest,
      toolPolicy,
      skills: [
        {
          name: 'review-code',
          description: 'Reviews code changes.',
          body: 'Check the diff.',
        },
      ],
      hooks,
      firstStep: true,
    });
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    const paths = result.value.files.map((file) => file.path);
    expect(paths).toContain('.ambrosio/context/implement/prompt.md');
    expect(paths).toContain('.ambrosio/context/implement/manifest.json');
    expect(paths).toContain('.ambrosio/context/implement/skills/review-code/SKILL.md');
    expect(paths).toContain('.ambrosio/steps/implement/tool-policy.json');
    expect(paths).not.toContain('.ambrosio/tool-policy.json');
    expect(paths).toContain('.cursor/hooks.json');
    expect(paths).toContain('.ambrosio/run-marker.json');
    expect(result.value.excludePaths).toEqual(['.ambrosio/', '.cursor/hooks.json']);
    const hooksFile = result.value.files.find((file) => file.path === '.cursor/hooks.json');
    const parsed = JSON.parse(hooksFile?.content ?? '{}') as {
      hooks: Record<string, { failClosed?: boolean; timeout?: number }[]>;
    };
    expect(Object.keys(parsed.hooks).sort()).toEqual([...HOOK_EVENTS].sort());
    for (const event of [
      'beforeShellExecution',
      'beforeMCPExecution',
      'beforeSubmitPrompt',
    ] as const) {
      expect(parsed.hooks[event]?.[0]?.failClosed).toBe(true);
      expect(parsed.hooks[event]?.[0]?.timeout).toBe(5000);
    }
  });

  it('returns validation_failed when the step id contains parent segments', () => {
    const result = compileRunBundle({
      stepId: '../escape',
      prompt: 'x',
      manifest,
      toolPolicy,
      skills: [],
      hooks,
      firstStep: true,
    });
    expect(isErr(result)).toBe(true);
    if (!isErr(result)) {
      return;
    }
    expect(result.error.code).toBe('validation_failed');
  });

  it('returns validation_failed when tool policy step id does not match', () => {
    const result = compileRunBundle({
      stepId: 'implement',
      prompt: 'x',
      manifest,
      toolPolicy: { ...toolPolicy, stepId: 'other-step' },
      skills: [],
      hooks,
      firstStep: true,
    });
    expect(isErr(result)).toBe(true);
  });

  it('omits the run-wide files after the first step and keeps the per-step policy path', () => {
    const result = compileRunBundle({
      stepId: 'review',
      prompt: 'x',
      manifest,
      toolPolicy: { ...toolPolicy, stepId: 'review', writeRoots: [] },
      skills: [],
      hooks,
      firstStep: false,
    });
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    expect(result.value.files.map((file) => file.path).sort()).toEqual([
      '.ambrosio/context/review/manifest.json',
      '.ambrosio/context/review/prompt.md',
      '.ambrosio/steps/review/tool-policy.json',
    ]);
  });

  it('never emits a worktree-wide tool policy for any step', () => {
    for (const firstStep of [true, false]) {
      const result = compileRunBundle({
        stepId: 'implement',
        prompt: 'x',
        manifest,
        toolPolicy,
        skills: [],
        hooks,
        firstStep,
      });
      expect(isOk(result)).toBe(true);
      if (isOk(result)) {
        const paths = result.value.files.map((file) => file.path);
        expect(paths.filter((path) => path.endsWith('tool-policy.json'))).toEqual([
          '.ambrosio/steps/implement/tool-policy.json',
        ]);
      }
    }
  });
});
