// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { isErr, isOk } from '@ambrosio/kernel';

import { compileHooksConfig } from './hooks-config';

const baseScripts = {
  beforeShellExecution: 'before-shell-execution.mjs',
  beforeMCPExecution: 'before-mcp-execution.mjs',
  afterFileEdit: 'after-file-edit.mjs',
  beforeSubmitPrompt: 'before-submit-prompt.mjs',
  sessionStart: 'session-start.mjs',
} as const;

describe('compileHooksConfig', () => {
  it('emits version 1 with all five hook events pointing at node mjs scripts', () => {
    const result = compileHooksConfig({
      hooksDir: '{{hooksDir}}',
      worktree: '{{worktree}}',
      scripts: baseScripts,
    });
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    const hooksFile = result.value.files[0];
    expect(hooksFile?.path).toBe('.cursor/hooks.json');
    const parsed = JSON.parse(hooksFile?.content ?? '{}') as {
      version: number;
      hooks: Record<string, { command: string }[]>;
    };
    expect(parsed.version).toBe(1);
    expect(parsed.hooks.beforeShellExecution?.[0]?.command).toBe(
      'node {{hooksDir}}/before-shell-execution.mjs --root {{worktree}}',
    );
    expect(parsed.hooks.beforeMCPExecution?.[0]?.command).toContain('before-mcp-execution.mjs');
    expect(parsed.hooks.afterFileEdit?.[0]?.command).toContain('after-file-edit.mjs');
    expect(parsed.hooks.beforeSubmitPrompt?.[0]?.command).toContain('before-submit-prompt.mjs');
    expect(parsed.hooks.sessionStart?.[0]?.command).toContain('session-start.mjs');
  });

  it('returns validation_failed when a before MCP script path is missing', () => {
    const result = compileHooksConfig({
      hooksDir: '{{hooksDir}}',
      worktree: '{{worktree}}',
      scripts: { ...baseScripts, beforeMCPExecution: '' },
    });
    expect(isErr(result)).toBe(true);
    if (!isErr(result)) {
      return;
    }
    expect(result.error.code).toBe('validation_failed');
  });
});
