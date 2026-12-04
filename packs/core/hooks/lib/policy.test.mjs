// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  GIT_CONFIG_ALLOWLIST,
  MANDATORY_DENIED_SHELL,
  decideArgv,
  decideFileEdit,
  decideMcp,
  decideShell,
  isPathArgument,
  isProtectedRunPath,
  normalizeWriteRoots,
  parseToolPolicy,
  redact,
  resolveArgPath,
  scanSecrets,
} from './policy.mjs';

const schemaPolicyPath = fileURLToPath(
  new URL('../../../../packages/schemas/src/runtime/tool-policy.ts', import.meta.url),
);

const basePolicy = {
  version: 1,
  runId: 'run-1',
  stepId: 'step-1',
  shell: {
    allow: ['rg', 'git', 'git diff', 'gh', 'git push', 'gh api', 'gh issue'],
    deny: [],
  },
  mcp: {
    allow: [{ server: 'glean', tool: 'search' }],
  },
  network: false,
  writeRoots: ['src/', 'packs/'],
  forbiddenFlags: [],
};

describe('parseToolPolicy', () => {
  it('rejects missing fields, unknown fields and wildcard MCP tools', () => {
    expect(parseToolPolicy({ version: 1 })).toEqual({
      ok: false,
      reason: 'missing_field',
    });
    expect(
      parseToolPolicy({
        ...basePolicy,
        extra: true,
      }),
    ).toEqual({ ok: false, reason: 'unknown_field' });
    expect(
      parseToolPolicy({
        ...basePolicy,
        mcp: { allow: [{ server: '*', tool: 'search' }] },
      }),
    ).toEqual({ ok: false, reason: 'invalid_mcp_server' });
  });

  it('accepts a valid policy object', () => {
    const parsed = parseToolPolicy(basePolicy);
    expect(parsed).toEqual({ ok: true, policy: basePolicy });
  });
});

describe('MANDATORY_DENIED_SHELL', () => {
  it('matches the schema runtime list', () => {
    const source = readFileSync(schemaPolicyPath, 'utf8');
    const block = source.match(/export const MANDATORY_DENIED_SHELL = \[([\s\S]*?)\] as const;/);
    expect(block).toBeTruthy();
    const literals = [...block[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
    for (const entry of literals) {
      expect(MANDATORY_DENIED_SHELL.includes(entry), entry).toBeTruthy();
    }
    expect(literals.length).toBe(MANDATORY_DENIED_SHELL.length);
  });
});

describe('decideShell', () => {
  it("allows 'rg foo' and 'git diff HEAD~1' but denies 'rgx', chained commands and substitution", () => {
    expect(decideShell(basePolicy, 'rg foo')).toEqual({
      decision: 'allow',
      reason: 'allowlisted',
    });
    expect(decideShell(basePolicy, 'git diff HEAD~1')).toEqual({
      decision: 'allow',
      reason: 'allowlisted',
    });
    expect(decideShell(basePolicy, 'rgx')).toEqual({
      decision: 'deny',
      reason: 'not_allowlisted',
    });
    expect(decideShell(basePolicy, 'git diff; rm -rf .')).toEqual({
      decision: 'deny',
      reason: 'shell_metacharacter',
    });
    expect(decideShell(basePolicy, 'git log $(id)')).toEqual({
      decision: 'deny',
      reason: 'shell_metacharacter',
    });
  });

  it('deny list wins over allow and git push stays denied when allowlisted', () => {
    const policy = {
      ...basePolicy,
      shell: { allow: ['git push', 'echo'], deny: ['echo'] },
    };
    expect(decideShell(policy, 'echo hi')).toEqual({
      decision: 'deny',
      reason: 'shell_deny_match',
    });
    expect(decideShell(policy, 'git push origin main')).toEqual({
      decision: 'deny',
      reason: 'mandatory_denied',
    });
  });

  it('denies gh api GET and gh issue create per mandatory list', () => {
    expect(decideShell(basePolicy, 'gh api repos/o/r')).toEqual({
      decision: 'deny',
      reason: 'mandatory_denied',
    });
    expect(decideShell(basePolicy, 'gh issue create --title x')).toEqual({
      decision: 'deny',
      reason: 'mandatory_denied',
    });
  });

  it('denies every mandatory denied prefix even when allowlisted', () => {
    for (const entry of MANDATORY_DENIED_SHELL) {
      const cmd = `${entry} extra-arg`;
      const result = decideShell(basePolicy, cmd);
      expect(result.decision, entry).toBe('deny');
      expect(result.reason, entry).toBe('mandatory_denied');
    }
  });

  it('denies --approve-mcps and sensitive path references', () => {
    expect(decideShell(basePolicy, 'rg foo --approve-mcps')).toEqual({
      decision: 'deny',
      reason: 'forbidden_flag',
    });
    expect(decideShell(basePolicy, 'rg foo --approve-mcps=true')).toEqual({
      decision: 'deny',
      reason: 'forbidden_flag',
    });
    const flagPolicy = {
      ...basePolicy,
      forbiddenFlags: ['--dangerous'],
      shell: { allow: ['rg'], deny: [] },
    };
    expect(decideShell(flagPolicy, 'rg foo --dangerous=yes')).toEqual({
      decision: 'deny',
      reason: 'forbidden_flag',
    });
    expect(decideShell(basePolicy, 'cat .ambrosio/tool-policy.json')).toEqual({
      decision: 'deny',
      reason: 'sensitive_path_reference',
    });
    expect(decideShell(basePolicy, 'rm -r .ambrosio')).toEqual({
      decision: 'deny',
      reason: 'sensitive_path_reference',
    });
    expect(decideShell(basePolicy, 'mv .ambrosio x')).toEqual({
      decision: 'deny',
      reason: 'sensitive_path_reference',
    });
    expect(decideShell(basePolicy, 'rm -r .cursor')).toEqual({
      decision: 'deny',
      reason: 'sensitive_path_reference',
    });
  });

  it('denies protected directories named inside option values and revision specs', () => {
    const policy = { ...basePolicy, shell: { allow: ['sort', 'git', 'rg', 'cp'], deny: [] } };
    for (const cmd of [
      'sort --output=.cursor/hooks.json src/a.txt',
      'git show HEAD:.ambrosio/tool-policy.json',
      'rg --ignore-file=.Cursor/x foo',
      'cp src/a.json src/.ambrosio-copy',
    ]) {
      expect(decideShell(policy, cmd), cmd).toEqual({
        decision: 'deny',
        reason: 'sensitive_path_reference',
      });
    }
  });

  it('applies mandatory denials to commands run through env, pnpm exec and other wrappers', () => {
    const policy = {
      ...basePolicy,
      shell: { allow: ['env', 'pnpm', 'npx', 'sudo', '/usr/bin/env'], deny: [] },
    };
    const denied = [
      ['env git push origin main', 'mandatory_denied'],
      ['env FOO=1 git push origin main', 'mandatory_denied'],
      ['env /usr/bin/git push origin main', 'mandatory_denied'],
      ['/usr/bin/env git push', 'mandatory_denied'],
      ['pnpm exec gh api repos/o/r', 'mandatory_denied'],
      ['npx --package x gh pr merge 1', 'mandatory_denied'],
      ['sudo git merge main', 'git_merge_denied'],
      ['env git checkout main', 'git_subcommand_not_allowed'],
      ['pnpm exec gh repo delete o/r', 'gh_subcommand_not_allowed'],
      ['env curl https://example.com', 'network_disabled'],
    ];
    for (const [cmd, reason] of denied) {
      expect(decideShell(policy, cmd), cmd).toEqual({ decision: 'deny', reason });
    }
    for (const cmd of ['pnpm exec vitest run', 'env git status']) {
      expect(decideShell(policy, cmd), cmd).toEqual({ decision: 'allow', reason: 'allowlisted' });
    }
  });

  it('denies env split strings, env variable assignments and xargs argument files', () => {
    const policy = {
      ...basePolicy,
      shell: { allow: ['env', 'xargs', 'sudo', 'git'], deny: [] },
    };
    const denied = [
      ['env -Sgit push origin main', 'env_split_string_denied'],
      ['env -iSgit push', 'env_split_string_denied'],
      ['env --split-string=git push', 'env_split_string_denied'],
      ['env --split=git push', 'env_split_string_denied'],
      ['sudo env -Sgit push', 'env_split_string_denied'],
      ['env GIT_EXTERNAL_DIFF=/tmp/x git diff', 'env_assignment_denied'],
      ['env -u HOME GIT_SSH_COMMAND=/tmp/x git status', 'env_assignment_denied'],
      ['/usr/bin/env -- GIT_PAGER=/tmp/x git log', 'env_assignment_denied'],
      ['xargs -a src/args.txt git log', 'xargs_arg_file_denied'],
      ['xargs -0a src/args.txt git log', 'xargs_arg_file_denied'],
      ['xargs --arg-file=src/args.txt git log', 'xargs_arg_file_denied'],
      ['sudo xargs --arg src/args.txt git log', 'xargs_arg_file_denied'],
    ];
    for (const [cmd, reason] of denied) {
      expect(decideShell(policy, cmd), cmd).toEqual({ decision: 'deny', reason });
    }
    for (const cmd of [
      'env -u HOME git status',
      'xargs -n 1 git status',
      'xargs -d a git status',
    ]) {
      expect(decideShell(policy, cmd), cmd).toEqual({ decision: 'allow', reason: 'allowlisted' });
    }
  });

  it('applies mandatory denials to path-qualified and upper-case git and gh at the top level', () => {
    const policy = {
      ...basePolicy,
      shell: { allow: ['/usr/bin/git', 'GIT', '/opt/homebrew/bin/gh'], deny: [] },
    };
    for (const cmd of [
      '/usr/bin/git push origin main',
      'GIT push origin main',
      '/opt/homebrew/bin/gh pr merge 1',
    ]) {
      expect(decideShell(policy, cmd), cmd).toEqual({
        decision: 'deny',
        reason: 'mandatory_denied',
      });
    }
  });

  it('denies disguised git and gh commands when git or gh is allowlisted', () => {
    const policy = {
      ...basePolicy,
      shell: { allow: ['git', 'gh'], deny: [] },
    };
    const disguised = [
      'git pu""sh origin main',
      'git {push,}',
      'git com""mit -m x',
      'gh pr re""view --approve',
    ];
    for (const cmd of disguised) {
      expect(decideShell(policy, cmd), cmd).toEqual({
        decision: 'deny',
        reason: 'shell_metacharacter',
      });
    }
  });

  it('denies git alias, subtree push, send-pack, config and gh alias with bare git or gh allow', () => {
    const policy = {
      ...basePolicy,
      shell: { allow: ['git', 'gh'], deny: [] },
    };
    const denied = [
      ['git config alias.p push', 'git_config_denied'],
      ['git config user.name x', 'git_config_denied'],
      ['git p origin main', 'git_subcommand_not_allowed'],
      ['git c -m x', 'git_subcommand_not_allowed'],
      ['git subtree push --prefix=x origin main', 'git_push_denied'],
      ['git send-pack git@example.com:o/r.git main', 'mandatory_denied'],
      ['git http-push git@example.com:o/r.git main', 'mandatory_denied'],
      ['git clean -fdx', 'git_clean_denied'],
      ['gh alias set p pr create', 'gh_alias_denied'],
    ];
    for (const [cmd, reason] of denied) {
      expect(decideShell(policy, cmd), cmd).toEqual({ decision: 'deny', reason });
    }
    expect(decideShell(policy, 'git log -1')).toEqual({
      decision: 'allow',
      reason: 'allowlisted',
    });
    expect(decideShell(policy, 'gh pr list')).toEqual({
      decision: 'allow',
      reason: 'allowlisted',
    });
  });

  it('denies recursive removal of the worktree root', () => {
    const policy = { ...basePolicy, shell: { allow: ['rm'], deny: [] } };
    expect(decideShell(policy, 'rm -rf .')).toEqual({
      decision: 'deny',
      reason: 'worktree_root_removal',
    });
  });

  it('denies quoted arguments that contain a space even when allowlisted', () => {
    const policy = { ...basePolicy, shell: { allow: ['rg', 'git log'], deny: [] } };
    for (const cmd of ['rg "foo bar"', 'git log --format="%h %s"']) {
      expect(decideShell(policy, cmd), cmd).toEqual({
        decision: 'deny',
        reason: 'shell_metacharacter',
      });
    }
    expect(decideShell(policy, 'rg "foo"')).toEqual({
      decision: 'allow',
      reason: 'allowlisted',
    });
  });

  it('denies curl and wget network writes when network is enabled', () => {
    const policy = { ...basePolicy, network: true, shell: { allow: ['curl', 'wget'], deny: [] } };
    const writes = [
      'curl -XPOST https://example.com',
      'curl --request=POST https://example.com',
      'curl --json payload.json https://example.com',
      'wget --method=POST https://example.com',
      'wget --body-data=x https://example.com',
      'wget --body-file=f https://example.com',
    ];
    for (const cmd of writes) {
      const result = decideShell(policy, cmd);
      expect(result.decision, cmd).toBe('deny');
      expect(['network_write_denied', 'mandatory_denied'], cmd).toContain(result.reason);
    }
  });

  it('denies curl and wget writes hidden in combined short options, = forms and abbreviations', () => {
    const policy = { ...basePolicy, network: true, shell: { allow: ['curl', 'wget'], deny: [] } };
    const writes = [
      'curl -sXPOST https://example.com',
      'curl -sX POST https://example.com',
      'curl -sd x https://example.com',
      'curl -sdx https://example.com',
      'curl -sT f https://example.com',
      'curl -sF a=b https://example.com',
      'curl -sK cfg https://example.com',
      'curl --config cfg https://example.com',
      'curl --data-urlencode a=b https://example.com',
      'curl --upload-file=f https://example.com',
      'curl --req POST https://example.com',
      'curl -s https://example.com -X POST',
      'curl -Q DELE ftp://example.com/',
      'curl -sQ DELE ftp://example.com/',
      'curl --quote DELE ftp://example.com/',
      'curl --expand-quote DELE ftp://example.com/',
      'curl --expand-data x https://example.com',
      'curl --expand-json=x https://example.com',
      'curl --expand-request POST https://example.com',
      'curl --expand-upload-file f https://example.com',
      'wget --post-data=x https://example.com',
      'wget --post-file=f https://example.com',
      'wget --post-d=x https://example.com',
      'wget --meth=POST https://example.com',
      'wget -e post_data=x https://example.com',
      'wget -qe post_data=x https://example.com',
      'wget --execute=post_data=x https://example.com',
    ];
    for (const cmd of writes) {
      expect(decideShell(policy, cmd), cmd).toEqual({
        decision: 'deny',
        reason: 'network_write_denied',
      });
    }
    const reads = [
      'curl -s https://example.com',
      'curl -sXGET https://example.com',
      'curl -sH X-Trace:1 https://example.com',
      'curl -so src/out.json https://example.com',
      'wget -qO - https://example.com',
      'wget -qO src/out.html https://example.com',
      'wget --method=GET -O - https://example.com',
    ];
    for (const cmd of reads) {
      expect(decideShell(policy, cmd), cmd).toEqual({ decision: 'allow', reason: 'allowlisted' });
    }
  });

  it('denies curl and wget output paths outside the write roots or in protected directories', () => {
    const policy = {
      ...basePolicy,
      network: true,
      shell: { allow: ['curl', 'wget'], deny: [] },
    };
    const denied = [
      'curl -so out.json https://example.com',
      'curl -o .git/hooks/post-checkout https://example.com',
      'curl --output=src/../.git/hooks/pre-commit https://example.com',
      'curl --output /tmp/x https://example.com',
      'curl --output-dir ../elsewhere -O https://example.com',
      'curl -D ~/headers https://example.com',
      'curl -s https://example.com -o',
      'curl --expand-output /tmp/x https://example.com',
      'curl --expand-output=../x https://example.com',
      'curl --expand-dump-header ~/headers https://example.com',
      'curl --expand-output-dir ../elsewhere -O https://example.com',
      'wget -O ../x https://example.com',
      'wget --output-document=.git/hooks/x https://example.com',
      'wget -P /tmp https://example.com',
      'wget -qo log.txt https://example.com',
    ];
    for (const cmd of denied) {
      expect(decideShell(policy, cmd), cmd).toEqual({
        decision: 'deny',
        reason: 'network_output_path_denied',
      });
    }
    const allowed = [
      'curl -o src/data.json https://example.com',
      'curl --output=./packs/x.json https://example.com',
      'curl -so - https://example.com',
      'curl -O --output-dir src https://example.com/a.json',
      'curl --expand-output src/data.json https://example.com',
      'wget --output-document=src/page.html https://example.com',
      'wget -P src https://example.com',
      'wget -nH -P src https://example.com',
    ];
    for (const cmd of allowed) {
      expect(decideShell(policy, cmd), cmd).toEqual({ decision: 'allow', reason: 'allowlisted' });
    }
  });

  it('denies recursive wget, downloads without a destination and unchecked sidecar files', () => {
    const policy = {
      ...basePolicy,
      network: true,
      shell: { allow: ['curl', 'wget'], deny: [] },
    };
    const denied = [
      ['wget https://example.com', 'network_destination_required'],
      ['wget -nH https://example.com', 'network_destination_required'],
      ['wget -q --content-disposition https://example.com', 'network_destination_required'],
      ['wget -r -nH -P src https://example.com', 'network_recursive_denied'],
      ['wget -qr -P src https://example.com', 'network_recursive_denied'],
      ['wget --mirror -P src https://example.com', 'network_recursive_denied'],
      ['wget --recur -P src https://example.com', 'network_recursive_denied'],
      ['wget -p -P src https://example.com', 'network_recursive_denied'],
      ['wget -P - https://example.com', 'network_output_path_denied'],
      ['wget -O src/a --rejected-log=log.txt https://example.com', 'network_output_path_denied'],
      ['wget -O src/a --warc-file=../w https://example.com', 'network_output_path_denied'],
      ['wget -O src/a --hsts-file=hsts https://example.com', 'network_output_path_denied'],
      ['curl -O https://example.com/a.json', 'network_destination_required'],
      ['curl -sO https://example.com/a.json', 'network_destination_required'],
      ['curl --remote-name-all https://example.com/a.json', 'network_destination_required'],
      ['curl -OJ https://example.com/a.json', 'network_destination_required'],
      ['curl --libcurl gen.c https://example.com', 'network_output_path_denied'],
      ['curl --hsts hsts.txt https://example.com', 'network_output_path_denied'],
      ['curl --alt-svc=../svc https://example.com', 'network_output_path_denied'],
      ['curl --output-dir - -O https://example.com/a', 'network_output_path_denied'],
    ];
    for (const [cmd, reason] of denied) {
      expect(decideShell(policy, cmd), cmd).toEqual({ decision: 'deny', reason });
    }
  });

  it('denies gh writes and token access under a bare gh allow entry', () => {
    const policy = { ...basePolicy, shell: { allow: ['gh'], deny: [] } };
    const denied = [
      ['gh repo delete o/r --yes', 'gh_subcommand_not_allowed'],
      ['gh repo edit --visibility public', 'gh_subcommand_not_allowed'],
      ['gh repo create o/r', 'gh_subcommand_not_allowed'],
      ['gh repo', 'gh_subcommand_not_allowed'],
      ['gh workflow run x', 'gh_subcommand_not_allowed'],
      ['gh workflow enable x', 'gh_subcommand_not_allowed'],
      ['gh run cancel 1', 'gh_subcommand_not_allowed'],
      ['gh run rerun 1', 'gh_subcommand_not_allowed'],
      ['gh grep foo', 'gh_subcommand_not_allowed'],
      ['gh auth token', 'gh_subcommand_denied'],
      ['gh auth status', 'gh_subcommand_denied'],
      ['gh extension install o/x', 'gh_subcommand_denied'],
      ['gh repo clone o/r', 'gh_subcommand_not_allowed'],
    ];
    for (const [cmd, reason] of denied) {
      expect(decideShell(policy, cmd), cmd).toEqual({ decision: 'deny', reason });
    }
    const allowed = [
      'gh repo view o/r',
      'gh repo list o',
      'gh run view 1',
      'gh run list',
      'gh run watch 1',
      'gh workflow list',
      'gh workflow view x',
      'gh search prs foo',
      'gh status',
      'gh version',
      'gh browse',
    ];
    for (const cmd of allowed) {
      expect(decideShell(policy, cmd), cmd).toEqual({ decision: 'allow', reason: 'allowlisted' });
    }
  });

  it('denies gh writes under a path-qualified gh allow entry', () => {
    const policy = {
      ...basePolicy,
      shell: { allow: ['/opt/homebrew/bin/gh'], deny: [] },
    };
    for (const [cmd, reason] of [
      ['/opt/homebrew/bin/gh repo delete o/r --yes', 'gh_subcommand_not_allowed'],
      ['/opt/homebrew/bin/gh repo clone o/r', 'gh_subcommand_not_allowed'],
      ['/opt/homebrew/bin/gh pr merge 1', 'mandatory_denied'],
    ]) {
      expect(decideShell(policy, cmd), cmd).toEqual({ decision: 'deny', reason });
    }
    expect(decideShell(policy, '/opt/homebrew/bin/gh repo view o/r')).toEqual({
      decision: 'allow',
      reason: 'allowlisted',
    });
  });

  it('denies git alias and push-capable subcommands under path-qualified git allow', () => {
    const policy = {
      ...basePolicy,
      shell: { allow: ['/usr/bin/git'], deny: [] },
    };
    for (const [cmd, reason] of [
      ['/usr/bin/git config user.name x', 'git_config_denied'],
      ['/usr/bin/git p origin main', 'git_subcommand_not_allowed'],
      ['/usr/bin/git push origin main', 'mandatory_denied'],
    ]) {
      expect(decideShell(policy, cmd), cmd).toEqual({ decision: 'deny', reason });
    }
    expect(decideShell(policy, '/usr/bin/git status')).toEqual({
      decision: 'allow',
      reason: 'allowlisted',
    });
  });

  it('denies gh repo clone with git passthrough options under any allow entry', () => {
    for (const allow of [['gh'], ['gh repo clone']]) {
      const policy = { ...basePolicy, shell: { allow, deny: [] } };
      for (const cmd of [
        'gh repo clone o/r d -- --template=./tpl',
        'gh repo clone o/r d -- -c core.hooksPath=h',
        'gh repo clone o/r d --template=./tpl',
        'gh repo clone o/r d --upload-pack=x',
        'gh repo clone o/r d -u up',
      ]) {
        expect(decideShell(policy, cmd), `${allow[0]}: ${cmd}`).toEqual({
          decision: 'deny',
          reason: 'gh_clone_passthrough_denied',
        });
      }
    }
  });

  it('denies gh auth and gh extension even with an explicit allow entry', () => {
    const policy = { ...basePolicy, shell: { allow: ['gh auth', 'gh extension'], deny: [] } };
    for (const cmd of ['gh auth token', 'gh extension install o/x']) {
      expect(decideShell(policy, cmd), cmd).toEqual({
        decision: 'deny',
        reason: 'gh_subcommand_denied',
      });
    }
  });

  it('denies gh pr write verbs even when allow entry is gh pr', () => {
    const policy = { ...basePolicy, shell: { allow: ['gh pr'], deny: [] } };
    expect(decideShell(policy, 'gh pr ready 1')).toEqual({
      decision: 'deny',
      reason: 'mandatory_denied',
    });
    for (const cmd of ['gh pr update-branch 1']) {
      expect(decideShell(policy, cmd), cmd).toEqual({
        decision: 'deny',
        reason: 'gh_subcommand_not_allowed',
      });
    }
    expect(decideShell(policy, 'gh pr list')).toEqual({
      decision: 'allow',
      reason: 'allowlisted',
    });
  });

  it('denies read commands that run a program or write output to a path', () => {
    const policy = { ...basePolicy, shell: { allow: ['git', 'rg'], deny: [] } };
    const denied = [
      'git grep -O./x.sh foo',
      'git grep -nO./x.sh foo',
      'git grep --open-files-in-pager=./x.sh foo',
      'git grep --open ./x.sh foo',
      'git diff --output=/tmp/x',
      'git diff --output /tmp/x',
      'git log --output=/tmp/x',
      'git show --outp=/tmp/x',
      'rg --pre ./x.sh foo',
      'rg --pre=./x.sh foo',
      'rg --pre-glob md foo',
      'rg --hostname-bin ./x.sh foo',
      'rg --hostname-bin=./x.sh foo',
    ];
    for (const cmd of denied) {
      expect(decideShell(policy, cmd), cmd).toEqual({
        decision: 'deny',
        reason: 'program_or_output_option',
      });
    }
    for (const cmd of ['git grep -n foo', 'git log --oneline', 'rg --hidden foo']) {
      expect(decideShell(policy, cmd), cmd).toEqual({ decision: 'allow', reason: 'allowlisted' });
    }
  });

  it('denies git commit unless allowlisted with git commit prefix', () => {
    expect(decideShell(basePolicy, 'git commit -m msg')).toEqual({
      decision: 'deny',
      reason: 'commit_not_allowed',
    });
    const policy = {
      ...basePolicy,
      shell: { allow: ['git commit'], deny: [] },
    };
    expect(decideShell(policy, 'git commit -m msg')).toEqual({
      decision: 'allow',
      reason: 'allowlisted',
    });
  });
});

describe('decideMcp', () => {
  it('allows exact allowlist pairs and denies writes on trusted servers', () => {
    const policy = {
      ...basePolicy,
      writeServers: ['wiki'],
      mcp: {
        allow: [
          { server: 'plugin-github-github', tool: 'pull_request_read' },
          { server: 'plugin-github-github', tool: 'create_pull_request' },
          { server: 'plugin-wiki-wiki', tool: 'createIssueTicket' },
        ],
      },
    };
    expect(
      decideMcp(policy, { server: 'plugin-github-github', tool: 'pull_request_read' }),
    ).toEqual({ decision: 'allow', reason: 'allowlisted' });
    expect(
      decideMcp(policy, { server: 'plugin-github-github', tool: 'create_pull_request' }),
    ).toEqual({ decision: 'deny', reason: 'external_write_denied' });
    expect(decideMcp(policy, { server: 'plugin-wiki-wiki', tool: 'createIssueTicket' })).toEqual({
      decision: 'deny',
      reason: 'external_write_denied',
    });
    expect(decideMcp(policy, { server: 'plugin-wiki-wiki', tool: 'editIssueTicket' })).toEqual({
      decision: 'deny',
      reason: 'external_write_denied',
    });
  });

  it('denies allowlisted tools that push, submit, schedule or request on write servers', () => {
    const writes = [
      { server: 'plugin-github-github', tool: 'push_files' },
      { server: 'plugin-github-github', tool: 'submit_pending_pull_request_review' },
      { server: 'plugin-github-github', tool: 'request_copilot_review' },
      { server: 'plugin-github-github', tool: 'pull_request_review_write' },
      { server: 'plugin-slack-slack', tool: 'slack_schedule_message' },
      { server: 'gh', tool: 'merge_pull_request' },
      { server: 'local-gh', tool: 'fork_repository' },
      { server: 'plugin-github-github', tool: 'manage_notification_subscription' },
      { server: 'plugin-github-github', tool: 'manage_repository_notification_subscription' },
      { server: 'plugin-wiki-wiki', tool: 'upsertPage' },
      { server: 'plugin-github-github', tool: 'enable_workflow' },
      { server: 'plugin-github-github', tool: 'disable_workflow' },
      { server: 'plugin-slack-slack', tool: 'slack_toggle_reminder' },
      { server: 'plugin-slack-slack', tool: 'slack_save_draft' },
    ];
    const policy = { ...basePolicy, writeServers: ['wiki'], mcp: { allow: writes } };
    for (const grant of writes) {
      expect(decideMcp(policy, grant), `${grant.server}/${grant.tool}`).toEqual({
        decision: 'deny',
        reason: 'external_write_denied',
      });
    }
  });

  it('denies allowlisted tools on write servers whose names carry no read verb', () => {
    const unknown = [
      { server: 'plugin-wiki-wiki', tool: 'link_to_epic' },
      { server: 'plugin-wiki-wiki', tool: 'wikiUserInfo' },
      { server: 'plugin-github-github', tool: 'sub_issue_write' },
      { server: 'plugin-github-github', tool: 'issue_write' },
      { server: 'plugin-slack-slack', tool: 'slack_join_channel' },
      { server: 'plugin-github-github', tool: 'get_and_update_issue' },
    ];
    const policy = { ...basePolicy, writeServers: ['wiki'], mcp: { allow: unknown } };
    for (const grant of unknown) {
      expect(decideMcp(policy, grant), `${grant.server}/${grant.tool}`).toEqual({
        decision: 'deny',
        reason: 'external_write_denied',
      });
    }
  });

  it('keeps read tools on write servers allowlistable', () => {
    const reads = [
      { server: 'plugin-github-github', tool: 'pull_request_read' },
      { server: 'gh', tool: 'list_pull_requests' },
      { server: 'plugin-slack-slack', tool: 'slack_read_thread' },
      { server: 'plugin-wiki-wiki', tool: 'getIssueTicket' },
      { server: 'plugin-wiki-wiki', tool: 'searchPages' },
    ];
    const policy = { ...basePolicy, writeServers: ['wiki'], mcp: { allow: reads } };
    for (const grant of reads) {
      expect(decideMcp(policy, grant), `${grant.server}/${grant.tool}`).toEqual({
        decision: 'allow',
        reason: 'allowlisted',
      });
    }
  });

  it('denies a write tool on a server named by writeServers even when the allowlist names it', () => {
    const grant = { server: 'wikihub', tool: 'wikihub_create' };
    const allowed = { ...basePolicy, mcp: { allow: [grant] } };
    expect(decideMcp(allowed, grant)).toEqual({ decision: 'allow', reason: 'allowlisted' });
    expect(decideMcp({ ...allowed, writeServers: ['wikihub'] }, grant)).toEqual({
      decision: 'deny',
      reason: 'external_write_denied',
    });
    expect(decideMcp({ ...allowed, writeServers: ['WIKIHUB'] }, grant)).toEqual({
      decision: 'deny',
      reason: 'external_write_denied',
    });
  });

  it('keeps only the generic server names guarded when writeServers is empty', () => {
    for (const server of ['slack', 'github', 'tickets', 'issues-tracker']) {
      const grant = { server, tool: 'create_item' };
      const policy = { ...basePolicy, writeServers: [], mcp: { allow: [grant] } };
      expect(decideMcp(policy, grant), server).toEqual({
        decision: 'deny',
        reason: 'external_write_denied',
      });
    }
    const grant = { server: 'wiki', tool: 'create_page' };
    expect(
      decideMcp({ ...basePolicy, mcp: { allow: [grant] } }, grant),
      'an unlisted server is judged by the allowlist alone',
    ).toEqual({ decision: 'allow', reason: 'allowlisted' });
  });

  it('keeps organisation names out of the core policy source', () => {
    const source = readFileSync(
      fileURLToPath(new URL('./policy.mjs', import.meta.url)),
      'utf8',
    ).toLowerCase();
    for (const name of ['ji' + 'ra', 'atlas' + 'sian', 'conflu' + 'ence']) {
      expect(source.includes(name), name).toBe(false);
    }
  });

  it('rejects a writeServers entry that is not a string', () => {
    expect(parseToolPolicy({ ...basePolicy, writeServers: [1] })).toEqual({
      ok: false,
      reason: 'invalid_write_servers',
    });
    expect(parseToolPolicy({ ...basePolicy, writeServers: ['wiki'] }).ok).toBe(true);
  });

  it('denies when allowlist is empty', () => {
    const policy = { ...basePolicy, mcp: { allow: [] } };
    expect(decideMcp(policy, { server: 'glean', tool: 'search' })).toEqual({
      decision: 'deny',
      reason: 'not_on_allowlist',
    });
  });
});

describe('decideFileEdit', () => {
  it('records paths inside write roots', () => {
    expect(decideFileEdit(basePolicy, 'src/foo.ts')).toEqual({
      decision: 'recorded',
      reason: 'within_write_roots',
    });
  });

  it('treats dot write root as the whole worktree', () => {
    const policy = { ...basePolicy, writeRoots: ['.'] };
    expect(decideFileEdit(policy, 'src/foo.ts')).toEqual({
      decision: 'recorded',
      reason: 'within_write_roots',
    });
    expect(decideFileEdit(policy, 'a..b.ts')).toEqual({
      decision: 'recorded',
      reason: 'within_write_roots',
    });
  });

  it('violates protected segments and paths outside write roots', () => {
    expect(decideFileEdit(basePolicy, '.ambrosio/tool-policy.json')).toEqual({
      decision: 'violation',
      reason: 'protected_segment',
    });
    expect(decideFileEdit(basePolicy, '.git/config')).toEqual({
      decision: 'violation',
      reason: 'protected_segment',
    });
    expect(decideFileEdit(basePolicy, 'docs/readme.md')).toEqual({
      decision: 'violation',
      reason: 'outside_write_roots',
    });
    expect(decideFileEdit(basePolicy, '../etc/passwd')).toEqual({
      decision: 'violation',
      reason: 'path_escape',
    });
  });

  it('records paths when write roots are absolute under the worktree', () => {
    const worktree = '/tmp/wt';
    const policy = {
      ...basePolicy,
      writeRoots: normalizeWriteRoots(worktree, [`${worktree}/src/`]),
    };
    expect(decideFileEdit(policy, 'src/foo.ts')).toEqual({
      decision: 'recorded',
      reason: 'within_write_roots',
    });
  });
});

describe('scanSecrets', () => {
  it('flags fake tokens and private keys without returning matched values', () => {
    const token = 'gh' + 'p_' + '01234567890123456789';
    const result = scanSecrets(`token ${token}`);
    expect(result.found).toBe(true);
    expect(result.kinds).toEqual(['github_token']);
    expect(JSON.stringify(result).includes(token)).toBe(false);

    const key = `-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----`;
    const keyResult = scanSecrets(key);
    expect(keyResult.found).toBe(true);
    expect(keyResult.kinds.includes('private_key')).toBe(true);
    expect(JSON.stringify(keyResult).includes('abc')).toBe(false);
  });

  it('flags a private key header without a closing marker', () => {
    const partial = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1r';
    const result = scanSecrets(partial);
    expect(result.found).toBe(true);
    expect(result.kinds).toEqual(['private_key']);
  });

  it('flags github_pat_, AWS keys and api_key assignments without leaking values', () => {
    const pat = `github_pat_${'01234567890123456789012345'}`;
    const patResult = scanSecrets(`token ${pat}`);
    expect(patResult.found).toBe(true);
    expect(patResult.kinds.includes('github_token')).toBe(true);
    expect(JSON.stringify(patResult).includes(pat)).toBe(false);

    const aws = `AKIA${'0123456789012345'}`;
    const awsResult = scanSecrets(aws);
    expect(awsResult.found).toBe(true);
    expect(awsResult.kinds).toEqual(['aws_key']);
    expect(JSON.stringify(awsResult).includes(aws)).toBe(false);

    const assignment = 'api_key=supersecret';
    const assignResult = scanSecrets(assignment);
    expect(assignResult.found).toBe(true);
    expect(assignResult.kinds).toEqual(['api_key_assignment']);

    const openAiAssignment = 'OPENAI_API_KEY=supersecret';
    const openAiResult = scanSecrets(openAiAssignment);
    expect(openAiResult.found).toBe(true);
    expect(openAiResult.kinds).toEqual(['api_key_assignment']);
    expect(JSON.stringify(openAiResult).includes('supersecret')).toBe(false);

    const redacted = redact(`${pat} ${aws} ${assignment} ${openAiAssignment}`);
    expect(redacted.includes(pat)).toBe(false);
    expect(redacted.includes(aws)).toBe(false);
    expect(redacted.includes('supersecret')).toBe(false);
    expect(redacted.includes('[REDACTED]')).toBe(true);
  });
});

const argvPolicy = {
  ...basePolicy,
  network: true,
  shell: {
    allow: ['git', 'git commit', 'gh', 'curl', 'wget', 'rm', 'rg', 'env'],
    deny: [],
  },
};

function split(command) {
  return command.split(' ');
}

describe('decideArgv', () => {
  it('gives the same decision as decideShell for rows without quotes or parentheses', () => {
    const rows = [
      'git status',
      'git push origin main',
      'git diff --stat',
      'git commit -m message',
      'git config core.hooksPath x',
      'git send-pack origin main',
      'git http-push origin main',
      'git send-email patch.eml',
      'gh pr merge 1',
      'gh pr comment 1',
      'gh pr ready 1',
      'gh pr list',
      'gh issue create',
      'gh repo delete o/r',
      'gh api repos/o/r',
      'curl https://example.com',
      'curl -XPOST https://example.com',
      'curl -X POST https://example.com',
      'curl --request POST https://example.com',
      'curl --json x https://example.com',
      'curl --form a=b https://example.com',
      'curl -F a=b https://example.com',
      'curl -d x https://example.com',
      'curl --data-raw x https://example.com',
      'curl -T file https://example.com',
      'curl --upload-file file https://example.com',
      'wget --post-data=x https://example.com',
      'wget --post-file=f https://example.com',
      'wget --method=PUT https://example.com',
      'wget --body-data=x https://example.com',
      'wget -O out.txt https://example.com',
      'ssh host ls',
      'psql -c select',
      'rm -rf build',
      'rm -rf .',
      'rg foo',
      'env git push',
      'npm test',
    ];
    for (const row of rows) {
      expect(decideArgv(argvPolicy, split(row)), row).toEqual(decideShell(argvPolicy, row));
    }
  });

  it('denies each extended write form with the network on', () => {
    const rows = [
      ['git', 'config', 'core.hooksPath', 'x'],
      ['git', 'send-pack', 'o', 'main'],
      ['git', 'send-email', 'p'],
      ['git', 'http-push', 'o'],
      ['gh', 'pr', 'comment', '1'],
      ['gh', 'pr', 'edit', '1'],
      ['gh', 'pr', 'close', '1'],
      ['gh', 'pr', 'ready', '1'],
      ['gh', 'issue', 'close', '1'],
      ['gh', 'release', 'create', 'v1'],
      ['gh', 'repo', 'delete', 'o/r'],
      ['curl', '-XPOST', 'u'],
      ['curl', '--request', 'POST', 'u'],
      ['curl', '--json', '{}', 'u'],
      ['curl', '--form', 'a=b', 'u'],
      ['curl', '-d', 'x', 'u'],
      ['curl', '--data-binary', 'x', 'u'],
      ['curl', '-F', 'a=b', 'u'],
      ['curl', '-T', 'f', 'u'],
      ['curl', '--upload-file', 'f', 'u'],
      ['wget', '--post-data=x', 'u'],
      ['wget', '--post-file=f', 'u'],
      ['wget', '--method=DELETE', 'u'],
      ['wget', '--body-data=x', 'u'],
      ['wget', '--body-file=f', 'u'],
      ['ssh', 'host'],
      ['psql'],
      ['psql', '-c', 'select 1'],
    ];
    for (const row of rows) {
      expect(decideArgv(argvPolicy, row).decision, row.join(' ')).toBe('deny');
    }
  });

  it('skips git global options before it matches the subcommand', () => {
    for (const row of [
      ['git', '-C', '/wt', 'push'],
      ['git', '--git-dir=/wt/.git', 'push'],
      ['git', '--git-dir', '/wt/.git', '--work-tree', '/wt', 'push', 'origin'],
      ['git', '--no-pager', '-p', 'push'],
      ['git', '--no-optional-locks', '--bare', 'push'],
      ['git', '--namespace=x', '--no-replace-objects', 'push'],
      ['git', '--literal-pathspecs', '-P', '--paginate', 'send-pack'],
      ['git', '-C', '/wt', 'config', 'core.hooksPath', 'x'],
      ['gh', '-R', 'o/r', 'pr', 'merge', '1'],
      ['gh', '--repo', 'o/r', 'pr', 'comment', '1'],
      ['gh', '--repo=o/r', 'pr', 'ready', '1'],
    ]) {
      expect(decideArgv(argvPolicy, row).decision, row.join(' ')).toBe('deny');
    }
    expect(decideArgv(argvPolicy, ['git', '-C', '/wt', '--no-pager', 'status'])).toEqual({
      decision: 'allow',
      reason: 'allowlisted',
    });
    expect(decideArgv(argvPolicy, ['gh', '-R', 'o/r', 'pr', 'list'])).toEqual({
      decision: 'allow',
      reason: 'allowlisted',
    });
    expect(decideShell(argvPolicy, 'git -C /wt status').reason).toBe('git_global_option');
  });

  it('allows only listed git configuration keys through -c and never --config-env', () => {
    for (const key of GIT_CONFIG_ALLOWLIST) {
      expect(decideArgv(argvPolicy, ['git', '-c', `${key}=x`, 'status']).decision, key).toBe(
        'allow',
      );
    }
    expect(decideArgv(argvPolicy, ['git', '-c', 'color.ui=never', 'status']).decision).toBe(
      'allow',
    );
    for (const row of [
      ['git', '-c', 'core.sshCommand=x', 'fetch'],
      ['git', '-c', 'core.fsmonitor=x', 'status'],
      ['git', '-c', 'core.hooksPath=x', 'status'],
      ['git', '-c', 'alias.st=!sh status', 'status'],
      ['git', '-c', 'diff.external=x', 'diff'],
      ['git', '-c', 'credential.helper=x', 'status'],
      ['git', '--config-env=core.sshCommand=X', 'fetch'],
      ['git', '--config-env=core.pager=X', 'log'],
      ['git', '--config-env', 'alias.x=X', 'status'],
      ['git', '-c'],
    ]) {
      expect(decideArgv(argvPolicy, row), row.join(' ')).toEqual({
        decision: 'deny',
        reason: 'git_config_override_denied',
      });
    }
  });

  it('denies an unknown git global option and an exec path override', () => {
    expect(decideArgv(argvPolicy, ['git', '--super-prefix=x', 'status']).reason).toBe(
      'git_global_option',
    );
    expect(decideArgv(argvPolicy, ['git', '--exec-path=/tmp/x', 'status']).reason).toBe(
      'git_exec_path_denied',
    );
  });

  it('decides an argument with parentheses, single quotes or spaces as one token', () => {
    expect(decideArgv(argvPolicy, ['git', 'commit', '-m', "fix (parser) it's broken"])).toEqual({
      decision: 'allow',
      reason: 'allowlisted',
    });
    expect(decideShell(argvPolicy, "git commit -m fix (parser) it's broken").reason).toBe(
      'shell_metacharacter',
    );
    expect(decideArgv(argvPolicy, ['rg', 'a b (c)', 'src'])).toEqual({
      decision: 'allow',
      reason: 'allowlisted',
    });
    expect(decideArgv(argvPolicy, ['rg', 'x; git push']).decision).toBe('allow');
    expect(decideArgv(argvPolicy, ['git', 'log', '--format=%h %s (%an)']).decision).toBe('allow');
    expect(decideArgv(argvPolicy, ['git', 'push origin']).decision).toBe('deny');
    expect(decideArgv(argvPolicy, ['git', 'status push']).decision).toBe('deny');
  });

  it('rejects malformed argument vectors', () => {
    for (const argv of [[], [''], ['git', 1], 'git status', ['git', 'a\0b']]) {
      expect(decideArgv(argvPolicy, argv)).toEqual({ decision: 'deny', reason: 'invalid_command' });
    }
  });

  it('keeps the forbidden flag and sensitive path rules', () => {
    expect(decideArgv(argvPolicy, ['rg', '--approve-mcps']).reason).toBe('forbidden_flag');
    expect(decideArgv(argvPolicy, ['rg', 'x', '.cursor/hooks.json']).reason).toBe(
      'sensitive_path_reference',
    );
    expect(decideArgv(argvPolicy, ['git', 'show', 'HEAD:.ambrosio/x']).reason).toBe(
      'sensitive_path_reference',
    );
  });

  it('applies the rules to a command reached through a wrapper', () => {
    expect(decideArgv(argvPolicy, ['env', 'git', '-C', '/wt', 'push']).decision).toBe('deny');
    expect(decideArgv(argvPolicy, ['env', 'git', '-C', '/wt', 'status']).decision).toBe('allow');
  });
});

describe('decideArgv path checks', () => {
  const dirs = [];
  function fixture() {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'amb-policy-paths-')));
    dirs.push(base);
    const worktree = join(base, 'wt');
    const scratch = join(base, 'run', 'scratch');
    mkdirSync(join(worktree, 'build'), { recursive: true });
    mkdirSync(join(worktree, '.git'), { recursive: true });
    mkdirSync(scratch, { recursive: true });
    mkdirSync(join(base, 'run', 'context', 's1'), { recursive: true });
    mkdirSync(join(base, 'outside'), { recursive: true });
    const policy = { ...argvPolicy, writeRoots: [worktree, scratch] };
    const context = {
      cwd: worktree,
      home: base,
      runDir: join(base, 'run'),
      files: [join(base, 'run', 'current-step')],
      protectedGlobs: ['steps/*/tool-policy.json', 'context/*/*'],
    };
    return { base, worktree, scratch, policy, context };
  }
  const decide = (f, argv, cwd) =>
    decideArgv(f.policy, argv, { ...f.context, cwd: cwd ?? f.context.cwd });

  it('allows removal inside a write root and denies the root, protected names and outside paths', () => {
    const f = fixture();
    expect(decide(f, ['rm', '-rf', join(f.worktree, 'build')]).decision).toBe('allow');
    expect(decide(f, ['rm', '-rf', 'build']).decision).toBe('allow');
    expect(decide(f, ['rm', '-rf', join(f.scratch, 'x')]).decision).toBe('allow');
    expect(decide(f, ['rm', '-rf', join(f.base, 'outside')]).reason).toBe('outside_write_roots');
    expect(decide(f, ['rm', '-rf', f.worktree]).reason).toBe('rm_target_denied');
    expect(decide(f, ['rm', '-rf', f.scratch]).reason).toBe('rm_target_denied');
    expect(decide(f, ['rm', '-rf', join(f.worktree, '.git')]).reason).toBe('protected_segment');
    expect(decide(f, ['rm', '-rf', 'backups'], f.base).reason).toBe('outside_write_roots');
    expect(decide(f, ['rm', '-rf', join(f.base, 'run', 'context')]).reason).toBe(
      'outside_write_roots',
    );
    expect(decide(f, ['rm', '-rf', '--', join(f.base, 'outside')]).reason).toBe(
      'outside_write_roots',
    );
  });

  it('denies a write to a sealed run file even when a write root would cover it', () => {
    const f = fixture();
    const wide = { ...f.policy, writeRoots: [join(f.base, 'run')] };
    const context = { ...f.context, cwd: join(f.base, 'run') };
    expect(decideArgv(wide, ['rm', join(f.base, 'run', 'current-step')], context).reason).toBe(
      'run_file_write_denied',
    );
    expect(
      decideArgv(wide, ['rm', join(f.base, 'run', 'context', 's1', 'prompt.md')], context).reason,
    ).toBe('run_file_write_denied');
    expect(
      decideArgv(wide, ['rm', join(f.base, 'run', 'steps', 's1', 'tool-policy.json')], context)
        .reason,
    ).toBe('run_file_write_denied');
  });

  it('treats a git write as a write to the working directory and its option paths', () => {
    const f = fixture();
    expect(decide(f, ['git', 'commit', '-m', 'x']).decision).toBe('allow');
    expect(decide(f, ['git', 'commit', '-m', 'x'], join(f.base, 'outside')).reason).toBe(
      'outside_write_roots',
    );
    expect(decide(f, ['git', '-C', join(f.base, 'outside'), 'commit', '-m', 'x']).reason).toBe(
      'outside_write_roots',
    );
    expect(
      decide(f, ['git', '--git-dir', join(f.base, 'outside'), 'commit', '-m', 'x']).reason,
    ).toBe('outside_write_roots');
    expect(decide(f, ['git', 'status'], join(f.base, 'outside')).decision).toBe('allow');
  });

  it('denies every git write when the policy has no write roots', () => {
    const f = fixture();
    const reviewer = { ...f.policy, writeRoots: [] };
    expect(decideArgv(reviewer, ['git', 'commit', '-m', 'x'], f.context).reason).toBe(
      'write_not_permitted',
    );
    expect(decideArgv(reviewer, ['rm', '-rf', 'build'], f.context).reason).toBe(
      'write_not_permitted',
    );
    expect(decideArgv(reviewer, ['git', 'status'], f.context).decision).toBe('allow');
  });

  it('checks the value of an output option against the write roots', () => {
    const f = fixture();
    const out = join(f.worktree, 'd.patch');
    expect(decide(f, ['git', 'diff', `--output=${out}`]).decision).toBe('allow');
    expect(decide(f, ['git', 'diff', '--output', out]).decision).toBe('allow');
    expect(decide(f, ['git', 'diff', `--output=${join(f.base, 'outside', 'x')}`]).reason).toBe(
      'outside_write_roots',
    );
    expect(decide(f, ['curl', '-o', join(f.base, 'outside', 'x'), 'u']).reason).toBe(
      'outside_write_roots',
    );
    expect(decide(f, ['curl', '-o', 'page.html', 'u']).decision).toBe('allow');
    expect(decide(f, ['wget', '-O', join(f.base, 'outside', 'x'), 'u']).reason).toBe(
      'outside_write_roots',
    );
    expect(decide(f, ['wget', '-O', out, 'u']).decision).toBe('allow');
    expect(decide(f, ['curl', 'u']).decision).toBe('allow');
    expect(decideArgv(f.policy, ['git', 'diff', '--output=x']).reason).toBe(
      'program_or_output_option',
    );
  });

  it('resolves symbolic links before judging containment', () => {
    const f = fixture();
    symlinkSync(join(f.base, 'outside'), join(f.worktree, 'link'));
    expect(decide(f, ['rm', '-rf', join(f.worktree, 'link', 'x')]).reason).toBe(
      'outside_write_roots',
    );
  });

  it('removes the fixtures', () => {
    for (const dir of dirs) {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(dirs.length).toBeGreaterThan(0);
  });
});

describe('resolveArgPath', () => {
  it('expands home, joins the working directory and normalises dot segments', () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'amb-resolve-')));
    try {
      mkdirSync(join(base, 'a'), { recursive: true });
      expect(resolveArgPath('~', { cwd: base, home: base })).toBe(base);
      expect(resolveArgPath('~/a/x', { cwd: '/', home: base })).toBe(join(base, 'a', 'x'));
      expect(resolveArgPath('./a/../a/y', { cwd: base, home: '/h' })).toBe(join(base, 'a', 'y'));
      expect(resolveArgPath('a/missing/../z', { cwd: base, home: '/h' })).toBe(
        join(base, 'a', 'z'),
      );
      expect(resolveArgPath('/', { cwd: base, home: '/h' })).toBe('/');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('isPathArgument and isProtectedRunPath', () => {
  it('recognises path-shaped arguments', () => {
    for (const arg of ['/etc/x', './x', '../x', '~/x', 'a/../b']) {
      expect(isPathArgument(arg, undefined), arg).toBe(true);
    }
    expect(isPathArgument('plain', undefined)).toBe(false);
    for (const option of ['-C', '--git-dir', '--work-tree', '-f', '-o', '--output']) {
      expect(isPathArgument('plain', option), option).toBe(true);
    }
  });

  it('matches protected patterns segment by segment', () => {
    const globs = ['steps/*/tool-policy.json', 'context/*/*'];
    expect(isProtectedRunPath('steps/s2/tool-policy.json', globs)).toBe(true);
    expect(isProtectedRunPath('context/s1/prompt.md', globs)).toBe(true);
    expect(isProtectedRunPath('context/s1/skills/a/SKILL.md', globs)).toBe(true);
    expect(isProtectedRunPath('steps/s2/other.json', globs)).toBe(false);
    expect(isProtectedRunPath('scratch/context/s1/x', globs)).toBe(false);
    expect(isProtectedRunPath('context/s1', globs)).toBe(false);
  });
});
