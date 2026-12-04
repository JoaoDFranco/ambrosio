// SPDX-License-Identifier: Apache-2.0
/** Pure tool-policy evaluation for Cursor hooks (no I/O). */

import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix, relative, sep } from 'node:path';

export const AMBROSIO_DIR = '.ambrosio';
export const RUN_DIR_ENV = 'AMBROSIO_RUN_DIR';
export const CURRENT_STEP_FILE = 'current-step';
export const STEPS_DIR = 'steps';
export const TOOL_POLICY_FILE = 'tool-policy.json';
export const HOOK_LOG_FILE = 'logs/hook-log.jsonl';
export const PII_ACTION = 'log';

export const MANDATORY_DENIED_SHELL = [
  'git push',
  'git send-pack',
  'git send-email',
  'git http-push',
  'git config core.hooksPath',
  'gh pr create',
  'gh pr edit',
  'gh pr merge',
  'gh pr review',
  'gh pr comment',
  'gh pr close',
  'gh pr ready',
  'gh issue',
  'gh api',
  'gh release',
  'curl -X POST',
  'curl -X PUT',
  'curl -X PATCH',
  'curl -X DELETE',
  'curl -XPOST',
  'curl -XPUT',
  'curl -XPATCH',
  'curl -XDELETE',
  'curl --request POST',
  'curl --request PUT',
  'curl --request PATCH',
  'curl --request DELETE',
  'curl --data',
  'curl -d',
  'curl --json',
  'curl --form',
  'curl -F',
  'curl -T',
  'curl --upload-file',
  'wget --post-data',
  'wget --post-file',
  'wget --body-data',
  'wget --body-file',
  'ssh',
  'psql',
];

const TOOL_POLICY_KEYS = new Set([
  'version',
  'runId',
  'stepId',
  'shell',
  'mcp',
  'network',
  'writeRoots',
  'forbiddenFlags',
]);

const OPTIONAL_TOOL_POLICY_KEYS = new Set(['writeServers']);

const SHELL_KEYS = new Set(['allow', 'deny']);
const MCP_KEYS = new Set(['allow']);

const METACHAR_RE = /[;&|`$><()\\]|\r|\n/;

const GLOB_BRACE_RE = /[{}*?[\]!]/;

const WRITE_VERBS = new Set([
  'create',
  'update',
  'edit',
  'send',
  'post',
  'delete',
  'merge',
  'approve',
  'transition',
  'add',
  'remove',
  'set',
  'write',
  'upload',
  'patch',
  'put',
  'comment',
  'reply',
  'assign',
  'react',
  'push',
  'submit',
  'schedule',
  'fork',
  'dismiss',
  'close',
  'reopen',
  'lock',
  'unlock',
  'run',
  'rerun',
  'cancel',
  'star',
  'unstar',
  'mark',
  'resolve',
  'transfer',
  'invite',
  'publish',
  'archive',
  'label',
  'unlabel',
  'trash',
  'move',
  'rename',
  'forward',
  'respond',
  'manage',
  'upsert',
  'enable',
  'disable',
  'toggle',
  'save',
]);

/** `request` is a write verb only when it leads the tool name (`pull_request_read` is a read). */
const LEADING_WRITE_VERBS = new Set(['request']);

const READ_VERBS = new Set([
  'describe',
  'fetch',
  'find',
  'get',
  'list',
  'lookup',
  'query',
  'read',
  'search',
  'show',
  'view',
]);

/** Generic write-server name fragments; a policy adds its own through `writeServers`. */
const WRITE_SERVER_SUBSTRINGS = ['slack', 'github', 'ticket', 'issues'];

const WRITE_SERVER_SEGMENTS = new Set(['gh']);

const GIT_READ_ONLY_SUBCOMMANDS = new Set([
  'blame',
  'diff',
  'grep',
  'log',
  'ls-files',
  'rev-parse',
  'show',
  'status',
]);

/**
 * Top-level gh commands a bare `gh` allow entry permits. A set lists the only read verbs allowed
 * under that command; `null` means the command has no write subcommands.
 */
const GH_BARE_READ_ONLY = new Map([
  ['browse', null],
  ['repo', new Set(['list', 'view'])],
  ['run', new Set(['list', 'view', 'watch'])],
  ['search', null],
  ['status', null],
  ['version', null],
  ['workflow', new Set(['list', 'view'])],
]);

/**
 * `gh repo clone` forwards everything after `--` to `git clone`, where these options can install
 * and run a hook from an agent-written directory.
 */
const GH_CLONE_PASSTHROUGH_OPTIONS = ['--template', '--config', '--upload-pack'];
const GH_CLONE_PASSTHROUGH_SHORT = new Set(['c', 'u']);

/** `gh auth` can print the stored token and `gh extension` installs and runs remote code. */
const GH_DENIED_TOP = new Set(['auth', 'extension']);

/** curl short options that consume the rest of their cluster (or the next token) as a value. */
const CURL_SHORT_WITH_VALUE = new Set('AbcCDeEHKmoPQrtuUwxYyz');

/** wget short options that consume the rest of their cluster (or the next token) as a value. */
const WGET_SHORT_WITH_VALUE = new Set('aABDiIloOPQRtTUwX');

const GH_PR_ISSUE_READ_VERBS = new Set([
  'checks',
  'diff',
  'list',
  'status',
  'view',
  'view-comments',
]);

const PRIVATE_KEY_HEADER_RE = /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/;

const PRIVATE_KEY_REDACT_RE =
  /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----[\s\S]*?(-----END (?:[A-Z ]+ )?PRIVATE KEY-----|$)/g;

const GITHUB_TOKEN_RE = /\bghp_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/g;
const SLACK_TOKEN_RE = /\bxox[abpr]-[A-Za-z0-9-]{10,}\b/g;
const AWS_KEY_RE = /\bAKIA[0-9A-Z]{16}\b/g;
const API_KEY_ASSIGN_RE = /\b\w*api_key\s*=\s*\S+/gi;

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const PHONE_RE = /\b(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b/g;

/**
 * @typedef {object} ToolPolicy
 * @property {1} version
 * @property {string} runId
 * @property {string} stepId
 * @property {{ allow: string[], deny: string[] }} shell
 * @property {{ allow: { server: string, tool: string }[] }} mcp
 * @property {boolean} network
 * @property {string[]} writeRoots
 * @property {string[]} forbiddenFlags
 * @property {string[]} [writeServers]
 */

/**
 * @param {unknown} raw
 * @returns {{ ok: true, policy: ToolPolicy } | { ok: false, reason: string }}
 */
export function parseToolPolicy(raw) {
  let value = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      return { ok: false, reason: 'invalid_json' };
    }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, reason: 'invalid_shape' };
  }
  const keys = Object.keys(value);
  if (keys.some((k) => !TOOL_POLICY_KEYS.has(k) && !OPTIONAL_TOOL_POLICY_KEYS.has(k))) {
    return { ok: false, reason: 'unknown_field' };
  }
  for (const required of TOOL_POLICY_KEYS) {
    if (!(required in value)) {
      return { ok: false, reason: 'missing_field' };
    }
  }
  if (value.version !== 1) {
    return { ok: false, reason: 'invalid_version' };
  }
  if (typeof value.runId !== 'string' || value.runId.length === 0) {
    return { ok: false, reason: 'invalid_run_id' };
  }
  if (typeof value.stepId !== 'string' || value.stepId.length === 0) {
    return { ok: false, reason: 'invalid_step_id' };
  }
  if (typeof value.network !== 'boolean') {
    return { ok: false, reason: 'invalid_network' };
  }
  if (!Array.isArray(value.writeRoots) || !value.writeRoots.every((r) => typeof r === 'string')) {
    return { ok: false, reason: 'invalid_write_roots' };
  }
  if (
    !Array.isArray(value.forbiddenFlags) ||
    !value.forbiddenFlags.every((f) => typeof f === 'string')
  ) {
    return { ok: false, reason: 'invalid_forbidden_flags' };
  }
  if (
    'writeServers' in value &&
    (!Array.isArray(value.writeServers) || !value.writeServers.every((n) => typeof n === 'string'))
  ) {
    return { ok: false, reason: 'invalid_write_servers' };
  }
  const shell = value.shell;
  if (shell === null || typeof shell !== 'object' || Array.isArray(shell)) {
    return { ok: false, reason: 'invalid_shell' };
  }
  if (Object.keys(shell).some((k) => !SHELL_KEYS.has(k))) {
    return { ok: false, reason: 'invalid_shell' };
  }
  if (!Array.isArray(shell.allow) || !shell.allow.every((s) => typeof s === 'string')) {
    return { ok: false, reason: 'invalid_shell_allow' };
  }
  if (!Array.isArray(shell.deny) || !shell.deny.every((s) => typeof s === 'string')) {
    return { ok: false, reason: 'invalid_shell_deny' };
  }
  const mcp = value.mcp;
  if (mcp === null || typeof mcp !== 'object' || Array.isArray(mcp)) {
    return { ok: false, reason: 'invalid_mcp' };
  }
  if (Object.keys(mcp).some((k) => !MCP_KEYS.has(k))) {
    return { ok: false, reason: 'invalid_mcp' };
  }
  if (!Array.isArray(mcp.allow)) {
    return { ok: false, reason: 'invalid_mcp_allow' };
  }
  for (const grant of mcp.allow) {
    if (grant === null || typeof grant !== 'object' || Array.isArray(grant)) {
      return { ok: false, reason: 'invalid_mcp_grant' };
    }
    if (Object.keys(grant).length !== 2 || !('server' in grant) || !('tool' in grant)) {
      return { ok: false, reason: 'invalid_mcp_grant' };
    }
    if (
      typeof grant.server !== 'string' ||
      grant.server.length === 0 ||
      grant.server.includes('*')
    ) {
      return { ok: false, reason: 'invalid_mcp_server' };
    }
    if (typeof grant.tool !== 'string' || grant.tool.length === 0 || grant.tool.includes('*')) {
      return { ok: false, reason: 'invalid_mcp_tool' };
    }
  }
  return { ok: true, policy: value };
}

export function normalizeShellCommand(command) {
  return command
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0);
}

function stripQuotes(token) {
  if (
    (token.startsWith('"') && token.endsWith('"')) ||
    (token.startsWith("'") && token.endsWith("'"))
  ) {
    return token.slice(1, -1);
  }
  return token;
}

function dequoteForPath(token) {
  return token.replace(/\\(['"])/g, '$1').replace(/['"]/g, '');
}

function tokenHasDisallowedQuoting(token) {
  const hasSingle = token.includes("'");
  const hasDouble = token.includes('"');
  if (!hasSingle && !hasDouble) {
    return false;
  }
  if (
    (token.startsWith('"') && token.endsWith('"')) ||
    (token.startsWith("'") && token.endsWith("'"))
  ) {
    const inner = token.slice(1, -1);
    return inner.includes('"') || inner.includes("'");
  }
  return true;
}

function rawTokensSuspicious(command) {
  for (const token of normalizeShellCommand(command)) {
    if (tokenHasDisallowedQuoting(token) || GLOB_BRACE_RE.test(token)) {
      return true;
    }
  }
  return false;
}

function commandTokens(command) {
  return normalizeShellCommand(command).map(stripQuotes);
}

function tokensStartWith(cmd, entry) {
  const entryTokens = normalizeShellCommand(entry);
  if (entryTokens.length === 0 || cmd.length < entryTokens.length) {
    return false;
  }
  return entryTokens.every((token, index) => cmd[index] === token);
}

/**
 * Paths hide inside option values (`--output=.cursor/x`) and revision specs (`HEAD:.ambrosio/x`),
 * so any token that mentions a protected directory name is treated as a reference to it.
 */
function referencesSensitivePath(command) {
  return commandTokens(command).some((token) => {
    const lower = dequoteForPath(stripQuotes(token)).toLowerCase();
    return lower.includes('.ambrosio') || lower.includes('.cursor');
  });
}

function hasGlobalOptionBeforeSubcommand(tokens, binary) {
  if (tokens.length === 0 || tokens[0] !== binary) {
    return false;
  }
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token.startsWith('-')) {
      return false;
    }
    if (token === '--') {
      return false;
    }
    return true;
  }
  return false;
}

function isNonGetMethod(method) {
  return typeof method !== 'string' || method.length === 0 || method.toUpperCase() !== 'GET';
}

function longOptionName(token) {
  const eq = token.indexOf('=');
  return eq === -1 ? token : token.slice(0, eq);
}

function longOptionValue(token, tokens, index) {
  const eq = token.indexOf('=');
  return eq === -1 ? tokens[index + 1] : token.slice(eq + 1);
}

function isShortCluster(token) {
  return token.length > 1 && token.startsWith('-') && !token.startsWith('--');
}

/** Long options may be abbreviated to any unambiguous prefix, so a prefix counts as a match. */
function isLongOptionAbbreviation(token, fullName) {
  const name = longOptionName(token);
  return name.length > 2 && fullName.startsWith(name);
}

function matchesAnyLongOption(token, fullNames) {
  return fullNames.some((full) => isLongOptionAbbreviation(token, full));
}

const CURL_WRITE_LONG = [
  '--data',
  '--data-ascii',
  '--data-binary',
  '--data-raw',
  '--data-urlencode',
  '--json',
  '--form',
  '--form-string',
  '--upload-file',
  '--config',
  '--quote',
];

const WGET_WRITE_LONG = [
  '--post-data',
  '--post-file',
  '--body-data',
  '--body-file',
  '--execute',
  '--config',
];

/**
 * curl accepts `--expand-<option>` for any option that takes a value and substitutes `{{name}}`
 * variables into it, so the option is checked under its plain name. A substituted value cannot be
 * known here, so it is replaced with an empty value that every path check rejects.
 */
function withoutCurlExpandPrefix(tokens) {
  const result = [...tokens];
  for (let i = 1; i < result.length; i += 1) {
    const t = result[i];
    if (!t.startsWith('--expand-')) {
      continue;
    }
    const plain = `--${t.slice('--expand-'.length)}`;
    const eq = plain.indexOf('=');
    if (eq !== -1) {
      result[i] = plain.slice(eq + 1).includes('{{') ? plain.slice(0, eq + 1) : plain;
      continue;
    }
    result[i] = plain;
    if (i + 1 < result.length && result[i + 1].includes('{{')) {
      result[i + 1] = '';
    }
    i += 1;
  }
  return result;
}

/**
 * curl writes come from a non-GET method, a request body, a form, an upload, a config file or a
 * `-Q` command sent to an FTP or SFTP server.
 */
function curlWriteAttempt(tokens) {
  for (let i = 1; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.startsWith('--')) {
      if (longOptionName(t).startsWith('--data') || matchesAnyLongOption(t, CURL_WRITE_LONG)) {
        return true;
      }
      if (
        isLongOptionAbbreviation(t, '--request') &&
        isNonGetMethod(longOptionValue(t, tokens, i))
      ) {
        return true;
      }
      continue;
    }
    if (!isShortCluster(t)) {
      continue;
    }
    for (let c = 1; c < t.length; c += 1) {
      const flag = t[c];
      if (flag === 'd' || flag === 'F' || flag === 'T' || flag === 'K' || flag === 'Q') {
        return true;
      }
      if (flag === 'X') {
        const rest = t.slice(c + 1);
        if (isNonGetMethod(rest.length > 0 ? rest : tokens[i + 1])) {
          return true;
        }
        break;
      }
      if (CURL_SHORT_WITH_VALUE.has(flag)) {
        break;
      }
    }
  }
  return false;
}

/** wget writes come from post or body options, a non-GET method, or `-e` and config commands. */
function wgetWriteAttempt(tokens) {
  for (let i = 1; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.startsWith('--')) {
      if (matchesAnyLongOption(t, WGET_WRITE_LONG)) {
        return true;
      }
      if (
        isLongOptionAbbreviation(t, '--method') &&
        isNonGetMethod(longOptionValue(t, tokens, i))
      ) {
        return true;
      }
      continue;
    }
    if (!isShortCluster(t)) {
      continue;
    }
    for (let c = 1; c < t.length; c += 1) {
      const flag = t[c];
      if (flag === 'e') {
        return true;
      }
      if (WGET_SHORT_WITH_VALUE.has(flag)) {
        break;
      }
    }
  }
  return false;
}

function curlWgetWriteAttempt(tokens) {
  if (tokens[0] === 'curl') {
    return curlWriteAttempt(tokens);
  }
  if (tokens[0] === 'wget') {
    return wgetWriteAttempt(tokens);
  }
  return false;
}

/**
 * Read-only commands that can still run a program or write a file: `git grep -O` opens a pager
 * program, `--output` writes diff output to any path, `rg --pre` runs a preprocessor, and
 * `rg --hostname-bin` runs a hostname lookup program.
 */
function programOrOutputOption(tokens, outputPathsChecked) {
  if (tokens[0] === 'git') {
    const isGrep = tokens[1] === 'grep';
    for (let i = 1; i < tokens.length; i += 1) {
      const t = tokens[i];
      if (t === '--') {
        break;
      }
      if (t.startsWith('--')) {
        if (!outputPathsChecked && isLongOptionAbbreviation(t, '--output')) {
          return true;
        }
        if (isGrep && isLongOptionAbbreviation(t, '--open-files-in-pager')) {
          return true;
        }
        continue;
      }
      if (isGrep && isShortCluster(t) && t.includes('O')) {
        return true;
      }
    }
    return false;
  }
  if (tokens[0] === 'rg') {
    return tokens.some((t) => {
      const name = longOptionName(t);
      return name === '--pre' || name === '--pre-glob' || name === '--hostname-bin';
    });
  }
  return false;
}

function commitAllowed(policy, tokens) {
  return policy.shell.allow.some((entry) => {
    if (!tokensStartWith(tokens, entry)) {
      return false;
    }
    const entryTokens = normalizeShellCommand(entry);
    return entryTokens[0] === 'git' && entryTokens[1] === 'commit';
  });
}

function isBareShellAllowEntry(entry) {
  const entryTokens = normalizeShellCommand(entry);
  if (entryTokens.length !== 1) {
    return false;
  }
  const program = normalizeWrappedProgramToken(entryTokens[0]);
  return program === 'git' || program === 'gh';
}

function gitSubcommandAllowedViaBareGit(tokens) {
  const sub = tokens[1];
  if (typeof sub !== 'string' || sub.length === 0 || sub.startsWith('-')) {
    return { ok: false, reason: 'git_subcommand_not_allowed' };
  }
  if (!GIT_READ_ONLY_SUBCOMMANDS.has(sub)) {
    return { ok: false, reason: 'git_subcommand_not_allowed' };
  }
  return { ok: true };
}

function ghSubcommandAllowedViaBareGh(tokens) {
  const top = tokens[1];
  if (typeof top !== 'string' || top.length === 0 || top.startsWith('-')) {
    return { ok: false, reason: 'gh_subcommand_not_allowed' };
  }
  if (top === 'pr' || top === 'issue') {
    const verb = tokens[2];
    if (typeof verb !== 'string' || !GH_PR_ISSUE_READ_VERBS.has(verb)) {
      return { ok: false, reason: 'gh_subcommand_not_allowed' };
    }
    return { ok: true };
  }
  if (!GH_BARE_READ_ONLY.has(top)) {
    return { ok: false, reason: 'gh_subcommand_not_allowed' };
  }
  const verbs = GH_BARE_READ_ONLY.get(top);
  if (verbs !== null && !verbs.has(tokens[2])) {
    return { ok: false, reason: 'gh_subcommand_not_allowed' };
  }
  return { ok: true };
}

function ghClonePassthroughAttempt(tokens) {
  if (tokens[0] !== 'gh' || tokens[1] !== 'repo' || tokens[2] !== 'clone') {
    return false;
  }
  for (let i = 3; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t === '--') {
      return true;
    }
    if (t.startsWith('--')) {
      if (matchesAnyLongOption(t, GH_CLONE_PASSTHROUGH_OPTIONS)) {
        return true;
      }
      continue;
    }
    if (isShortCluster(t) && [...t.slice(1)].some((flag) => GH_CLONE_PASSTHROUGH_SHORT.has(flag))) {
      return true;
    }
  }
  return false;
}

/** curl long options whose value is a local path a download, header, trace or cache is written to. */
const CURL_OUTPUT_LONG = [
  '--output',
  '--output-dir',
  '--dump-header',
  '--cookie-jar',
  '--trace',
  '--trace-ascii',
  '--stderr',
  '--etag-save',
  '--libcurl',
  '--hsts',
  '--alt-svc',
  '--ssl-sessions',
];
const CURL_OUTPUT_SHORT = new Map([
  ['o', '--output'],
  ['D', '--dump-header'],
  ['c', '--cookie-jar'],
]);

/** curl options that name the downloaded file after the URL or server and write it to a directory. */
const CURL_REMOTE_NAME_LONG = ['--remote-name', '--remote-name-all', '--remote-header-name'];
const CURL_REMOTE_NAME_SHORT = new Set(['O', 'J']);

/** wget long options whose value is a local path a download, log or cache is written to. */
const WGET_OUTPUT_LONG = [
  '--output-document',
  '--output-file',
  '--append-output',
  '--directory-prefix',
  '--save-cookies',
  '--rejected-log',
  '--warc-file',
  '--warc-tempdir',
  '--hsts-file',
];
const WGET_OUTPUT_SHORT = new Map([
  ['O', '--output-document'],
  ['o', '--output-file'],
  ['a', '--append-output'],
  ['P', '--directory-prefix'],
]);

/** wget options that decide where the download lands; one must be given explicitly. */
const WGET_DESTINATION_OPTIONS = new Set(['--output-document', '--directory-prefix']);

/** wget modes that fetch many files and create directories outside any single output path. */
const WGET_RECURSIVE_LONG = ['--recursive', '--mirror', '--page-requisites'];
const WGET_RECURSIVE_SHORT = new Set(['r', 'm', 'p']);

/** Options whose value is a directory, so `-` names a directory rather than standard output. */
const DIRECTORY_OUTPUT_OPTIONS = new Set(['--output-dir', '--directory-prefix']);

/**
 * Returns the flags of a short-option cluster up to and including the first one that takes a
 * value. wget `-n` consumes the following letter (`-nH`, `-nd`), so that letter is not a flag.
 */
function shortClusterFlags(token, withValue, isWget) {
  const flags = [];
  for (let c = 1; c < token.length; c += 1) {
    const flag = token[c];
    if (isWget && flag === 'n') {
      c += 1;
      continue;
    }
    flags.push({ flag, rest: token.slice(c + 1) });
    if (withValue.has(flag)) {
      break;
    }
  }
  return flags;
}

/**
 * Collects the local paths a curl or wget command writes to, keyed by the long option names the
 * token can stand for. A `null` value marks a missing argument.
 */
function curlWgetOutputs(tokens) {
  const isCurl = tokens[0] === 'curl';
  const longNames = isCurl ? CURL_OUTPUT_LONG : WGET_OUTPUT_LONG;
  const shortNames = isCurl ? CURL_OUTPUT_SHORT : WGET_OUTPUT_SHORT;
  const withValue = isCurl ? CURL_SHORT_WITH_VALUE : WGET_SHORT_WITH_VALUE;
  /** @type {{ names: string[], value: string | null }[]} */
  const outputs = [];
  for (let i = 1; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.startsWith('--')) {
      const names = longNames.filter((full) => isLongOptionAbbreviation(t, full));
      if (names.length > 0) {
        outputs.push({ names, value: longOptionValue(t, tokens, i) ?? null });
      }
      continue;
    }
    if (!isShortCluster(t)) {
      continue;
    }
    for (const { flag, rest } of shortClusterFlags(t, withValue, !isCurl)) {
      const name = shortNames.get(flag);
      if (name !== undefined) {
        outputs.push({ names: [name], value: rest.length > 0 ? rest : (tokens[i + 1] ?? null) });
      }
    }
  }
  return outputs;
}

/** True when any long option in the list or any short flag in the set appears. */
function hasCurlWgetOption(tokens, longNames, shortFlags) {
  const isCurl = tokens[0] === 'curl';
  const withValue = isCurl ? CURL_SHORT_WITH_VALUE : WGET_SHORT_WITH_VALUE;
  for (let i = 1; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.startsWith('--')) {
      if (matchesAnyLongOption(t, longNames)) {
        return true;
      }
      continue;
    }
    if (
      isShortCluster(t) &&
      shortClusterFlags(t, withValue, !isCurl).some(({ flag }) => shortFlags.has(flag))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Output paths must stay inside the write roots and out of protected directories. Absolute paths
 * are denied because the command's working directory cannot be checked here.
 */
function outputPathAllowed(policy, value, stdoutAllowed, outputPathsChecked) {
  if (value === null || value.length === 0) {
    return false;
  }
  if (value === '-' && stdoutAllowed) {
    return true;
  }
  if (outputPathsChecked) {
    return true;
  }
  const path = dequoteForPath(value).replace(/\\/g, '/');
  if (path.startsWith('/') || path.startsWith('~')) {
    return false;
  }
  return decideFileEdit(policy, posix.normalize(path)).decision === 'recorded';
}

/**
 * Returns a deny reason when a curl or wget command writes outside the write roots: an output
 * path that fails the checks, a recursive wget, a wget without an explicit destination, or a curl
 * that names the file after the URL without an output directory.
 */
function curlWgetOutputDenial(policy, tokens, outputPathsChecked) {
  const outputs = curlWgetOutputs(tokens);
  const badPath = outputs.some(
    ({ names, value }) =>
      !outputPathAllowed(
        policy,
        value,
        !names.some((n) => DIRECTORY_OUTPUT_OPTIONS.has(n)),
        outputPathsChecked,
      ),
  );
  if (badPath) {
    return 'network_output_path_denied';
  }
  const hasOutput = (allowed) => outputs.some(({ names }) => names.some((n) => allowed.has(n)));
  if (tokens[0] === 'wget') {
    if (hasCurlWgetOption(tokens, WGET_RECURSIVE_LONG, WGET_RECURSIVE_SHORT)) {
      return 'network_recursive_denied';
    }
    if (!hasOutput(WGET_DESTINATION_OPTIONS)) {
      return 'network_destination_required';
    }
    return null;
  }
  if (
    hasCurlWgetOption(tokens, CURL_REMOTE_NAME_LONG, CURL_REMOTE_NAME_SHORT) &&
    !hasOutput(new Set(['--output-dir']))
  ) {
    return 'network_destination_required';
  }
  return null;
}

function gitSubtreePushAttempt(tokens) {
  if (tokens[0] !== 'git' || tokens[1] !== 'subtree') {
    return false;
  }
  for (let i = 2; i < tokens.length; i += 1) {
    if (tokens[i] === 'push') {
      return true;
    }
  }
  return false;
}

function targetsWorktreeRootRemoval(tokens) {
  if (tokens[0] !== 'rm') {
    return false;
  }
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.startsWith('-')) {
      continue;
    }
    const path = dequoteForPath(stripQuotes(token)).replace(/\\/g, '/');
    if (path === '.' || path === './' || path === '..' || path === './.' || path.endsWith('/.')) {
      return true;
    }
  }
  return false;
}

/**
 * Commands that run another command given as their arguments. The always-denied checks also run
 * against every argument suffix, so `env git push` or `pnpm exec gh api` cannot slip past them.
 */
const WRAPPER_COMMANDS = new Set([
  'bash',
  'builtin',
  'bun',
  'bunx',
  'caffeinate',
  'command',
  'corepack',
  'dash',
  'doas',
  'env',
  'exec',
  'ionice',
  'nice',
  'nohup',
  'npm',
  'npx',
  'pnpm',
  'pnpx',
  'setsid',
  'sh',
  'stdbuf',
  'sudo',
  'time',
  'timeout',
  'watch',
  'xargs',
  'yarn',
  'zsh',
]);

function isWrapperCommand(tokens) {
  return tokens.length > 1 && WRAPPER_COMMANDS.has(posix.basename(tokens[0]));
}

const ENV_SHORT_WITH_VALUE = new Set(['u', 'C']);
const ENV_LONG_WITH_VALUE = ['--unset', '--chdir'];
const XARGS_SHORT_WITH_VALUE = new Set(['a', 'd', 'E', 'I', 'L', 'n', 'P', 's']);
const XARGS_LONG_WITH_VALUE = [
  '--delimiter',
  '--eof',
  '--replace',
  '--max-lines',
  '--max-args',
  '--max-procs',
  '--max-chars',
  '--process-slot-var',
];

/**
 * `env -S` re-splits one argument into a new command line, `env NAME=value` can point git at an
 * external program (`GIT_EXTERNAL_DIFF`, `GIT_SSH_COMMAND`) and `xargs -a` reads the command's
 * arguments from a file; none of these can be checked from the visible tokens, so they are denied.
 *
 * @param {string[]} tokens
 */
function wrapperFormDeniedReason(tokens) {
  const program = tokens.length > 0 ? normalizeWrappedProgramToken(tokens[0]) : '';
  if (program !== 'env' && program !== 'xargs') {
    return null;
  }
  const isEnv = program === 'env';
  const shortWithValue = isEnv ? ENV_SHORT_WITH_VALUE : XARGS_SHORT_WITH_VALUE;
  const longWithValue = isEnv ? ENV_LONG_WITH_VALUE : XARGS_LONG_WITH_VALUE;
  let optionsDone = false;
  for (let i = 1; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (optionsDone || t === '-' || !t.startsWith('-')) {
      if (isEnv && t.includes('=')) {
        return 'env_assignment_denied';
      }
      if (t === '-') {
        continue;
      }
      return null;
    }
    if (t === '--') {
      optionsDone = true;
      continue;
    }
    if (t.startsWith('--')) {
      if (isEnv && isLongOptionAbbreviation(t, '--split-string')) {
        return 'env_split_string_denied';
      }
      if (!isEnv && isLongOptionAbbreviation(t, '--arg-file')) {
        return 'xargs_arg_file_denied';
      }
      if (!t.includes('=') && matchesAnyLongOption(t, longWithValue)) {
        i += 1;
      }
      continue;
    }
    for (let c = 1; c < t.length; c += 1) {
      const flag = t[c];
      if (isEnv && flag === 'S') {
        return 'env_split_string_denied';
      }
      if (!isEnv && flag === 'a') {
        return 'xargs_arg_file_denied';
      }
      if (shortWithValue.has(flag)) {
        if (c === t.length - 1) {
          i += 1;
        }
        break;
      }
    }
  }
  return null;
}

const SHELL_MODE = { argv: false, context: null };

/** Git configuration keys that cannot run a command; every other `-c` key is denied. */
export const GIT_CONFIG_ALLOWLIST = [
  'color.ui',
  'core.pager',
  'core.quotepath',
  'diff.noprefix',
  'log.showsignature',
];

const GIT_GLOBAL_FLAGS = new Set([
  '-p',
  '--paginate',
  '-P',
  '--no-pager',
  '--bare',
  '--no-replace-objects',
  '--literal-pathspecs',
  '--no-optional-locks',
]);

const GIT_GLOBAL_VALUE_OPTIONS = ['--git-dir', '--work-tree', '--namespace'];

/** Subcommands that never change the repository or the working tree. */
const GIT_NON_WRITING_SUBCOMMANDS = new Set([
  'status',
  'log',
  'diff',
  'show',
  'rev-parse',
  'ls-files',
  'ls-tree',
  'cat-file',
  'blame',
  'grep',
  'describe',
  'merge-base',
  'rev-list',
]);

const PROTECTED_PATH_SEGMENTS = new Set(['.ambrosio', '.cursor', '.git']);

function gitConfigNameAllowed(entry) {
  const name = entry.split('=')[0].toLowerCase();
  return GIT_CONFIG_ALLOWLIST.includes(name);
}

/**
 * Removes the global options in front of a git subcommand. Returns the remaining tokens
 * (`git <subcommand> ...`) and the path-valued options that were skipped.
 */
function stripGitGlobals(tokens) {
  const globals = [];
  let i = 1;
  while (i < tokens.length) {
    const t = tokens[i];
    if (!t.startsWith('-') || t === '--') {
      break;
    }
    if (GIT_GLOBAL_FLAGS.has(t)) {
      i += 1;
      continue;
    }
    if (t === '-C') {
      if (tokens[i + 1] === undefined) {
        return { ok: false, reason: 'git_global_option' };
      }
      globals.push({ kind: 'cwd', value: tokens[i + 1] });
      i += 2;
      continue;
    }
    if (t === '-c') {
      if (tokens[i + 1] === undefined || !gitConfigNameAllowed(tokens[i + 1])) {
        return { ok: false, reason: 'git_config_override_denied' };
      }
      i += 2;
      continue;
    }
    if (t === '--config-env' || t.startsWith('--config-env=')) {
      // The value comes from an environment variable the policy cannot see, so no key is safe.
      return { ok: false, reason: 'git_config_override_denied' };
    }
    const name = longOptionName(t);
    if (GIT_GLOBAL_VALUE_OPTIONS.includes(name)) {
      const attached = t.includes('=');
      const value = attached ? t.slice(name.length + 1) : tokens[i + 1];
      if (value === undefined) {
        return { ok: false, reason: 'git_global_option' };
      }
      const kind = name === '--git-dir' ? 'gitDir' : name === '--work-tree' ? 'workTree' : 'other';
      globals.push({ kind, value });
      i += attached ? 1 : 2;
      continue;
    }
    if (name === '--exec-path') {
      if (t.includes('=')) {
        return { ok: false, reason: 'git_exec_path_denied' };
      }
      i += 1;
      continue;
    }
    return { ok: false, reason: 'git_global_option' };
  }
  return { ok: true, tokens: ['git', ...tokens.slice(i)], globals };
}

function stripGhGlobals(tokens) {
  let i = 1;
  while (i < tokens.length) {
    const t = tokens[i];
    if (!t.startsWith('-') || t === '--') {
      break;
    }
    if (t === '-R' || t === '--repo') {
      if (tokens[i + 1] === undefined) {
        return { ok: false, reason: 'gh_global_option' };
      }
      i += 2;
      continue;
    }
    if (t.startsWith('--repo=')) {
      i += 1;
      continue;
    }
    return { ok: false, reason: 'gh_global_option' };
  }
  return { ok: true, tokens: ['gh', ...tokens.slice(i)], globals: [] };
}

/** In argv mode the global options of git and gh are skipped before the subcommand is matched. */
function canonicalTokens(tokens, mode) {
  if (!mode.argv || tokens.length === 0) {
    return { ok: true, tokens, globals: [] };
  }
  if (tokens[0] === 'git') {
    return stripGitGlobals(tokens);
  }
  if (tokens[0] === 'gh') {
    return stripGhGlobals(tokens);
  }
  return { ok: true, tokens, globals: [] };
}

/**
 * Splits `rm` arguments into option and operand tokens; everything after `--` is an operand.
 *
 * @param {string[]} tokens
 */
function rmOperands(tokens) {
  const operands = [];
  let optionsDone = false;
  for (let i = 1; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (!optionsDone && t === '--') {
      optionsDone = true;
    } else if (optionsDone || !t.startsWith('-') || t === '-') {
      operands.push(t);
    }
  }
  return operands;
}

function gitWriteTargets(tokens, globals) {
  const sub = tokens[1];
  if (sub === undefined) {
    return { writes: false, cwdTarget: false, paths: [] };
  }
  const rest = tokens.slice(2);
  const readOnly =
    GIT_NON_WRITING_SUBCOMMANDS.has(sub) ||
    (sub === 'branch' && rest.includes('--list')) ||
    (sub === 'remote' && rest.length === 1 && (rest[0] === '-v' || rest[0] === '--verbose'));
  const paths = [];
  const separatorAt = rest.indexOf('--');
  const options = separatorAt === -1 ? rest : rest.slice(0, separatorAt);
  for (let i = 0; i < options.length; i += 1) {
    const t = options[i];
    if (t.startsWith('--') && isLongOptionAbbreviation(t, '--output')) {
      const value = longOptionValue(t, options, i);
      if (value !== undefined) {
        paths.push(value);
      }
    }
  }
  const outputs = paths.length > 0;
  if (!readOnly) {
    if (separatorAt !== -1) {
      paths.push(...rest.slice(separatorAt + 1));
    }
    for (const g of globals) {
      if (g.kind === 'gitDir' || g.kind === 'workTree') {
        paths.push(g.value);
      }
    }
  }
  return { writes: !readOnly || outputs, cwdTarget: !readOnly, paths };
}

function networkWriteTargets(tokens) {
  const outputTokens = tokens[0] === 'curl' ? withoutCurlExpandPrefix(tokens) : tokens;
  const paths = curlWgetOutputs(outputTokens)
    .map(({ value }) => value)
    .filter((value) => value !== null && value !== '-');
  return { writes: paths.length > 0, cwdTarget: false, paths };
}

/** Which paths a command writes: `{ writes, cwdTarget, paths }` with the raw argument strings. */
function writeTargets(tokens, globals) {
  switch (tokens[0]) {
    case 'rm':
      return { writes: true, cwdTarget: false, paths: rmOperands(tokens) };
    case 'git':
      return gitWriteTargets(tokens, globals);
    case 'curl':
    case 'wget':
      return networkWriteTargets(tokens);
    default:
      return { writes: false, cwdTarget: false, paths: [] };
  }
}

function isInsidePath(root, candidate) {
  return candidate === root || candidate.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

/**
 * Resolves a path argument the way the shims and the hooks both need it: `~` expands to `home`,
 * a relative path is joined to `cwd`, the longest existing prefix goes through `realpathSync`, and
 * the remaining segments are joined and normalised.
 *
 * @param {string} arg
 * @param {{ cwd: string, home: string }} base
 * @returns {string}
 */
export function resolveArgPath(arg, base) {
  let value = arg;
  if (value === '~') {
    value = base.home;
  } else if (value.startsWith('~/')) {
    value = posix.join(base.home, value.slice(2));
  }
  const full = value.startsWith('/') ? value : `${base.cwd}/${value}`;
  const segments = full.split('/').filter((segment) => segment.length > 0);
  const pending = [];
  while (segments.length >= 0) {
    const prefix = `/${segments.join('/')}`;
    try {
      const real = realpathSync(prefix);
      return posix.normalize(posix.join(real, ...pending));
    } catch {
      const last = segments.pop();
      if (last === undefined) {
        return posix.normalize(full);
      }
      pending.unshift(last);
    }
  }
  return posix.normalize(full);
}

const PATH_VALUE_OPTIONS = new Set(['-C', '--git-dir', '--work-tree', '-f', '-o', '--output']);

/**
 * True when an argument names a path: it starts with `/`, `./`, `../` or `~`, contains a `..`
 * segment, or follows an option that takes a path.
 *
 * @param {string} arg
 * @param {string | undefined} previous
 */
export function isPathArgument(arg, previous) {
  if (arg.startsWith('/') || arg.startsWith('./') || arg.startsWith('../') || arg.startsWith('~')) {
    return true;
  }
  if (arg.split('/').includes('..')) {
    return true;
  }
  return previous !== undefined && PATH_VALUE_OPTIONS.has(previous);
}

/**
 * Matches a run-directory-relative path against patterns such as `steps/*\/tool-policy.json`,
 * segment by segment; `*` stands for exactly one segment and a path below a match is a match.
 *
 * @param {string} relativePath
 * @param {readonly string[]} globs
 */
export function isProtectedRunPath(relativePath, globs) {
  const segments = relativePath.split('/').filter((segment) => segment.length > 0);
  return globs.some((glob) => {
    const parts = glob.split('/').filter((segment) => segment.length > 0);
    return (
      parts.length > 0 &&
      segments.length >= parts.length &&
      parts.every((part, index) => part === '*' || part === segments[index])
    );
  });
}

/**
 * @typedef {object} PathContext
 * @property {string} cwd
 * @property {string} [home]
 * @property {string} [runDir]
 * @property {readonly string[]} [files]
 * @property {readonly string[]} [protectedGlobs]
 */

/**
 * Checks the paths a writing command touches against the step's absolute write roots and the
 * sealed run files. Returns a deny reason or `null`.
 *
 * @param {ToolPolicy} policy
 * @param {string[]} tokens
 * @param {{ kind: string, value: string }[]} globals
 * @param {PathContext} context
 */
function writePathDenial(policy, tokens, globals, context) {
  const targets = writeTargets(tokens, globals);
  if (!targets.writes) {
    return null;
  }
  const home = context.home ?? homedir();
  const roots = policy.writeRoots
    .filter((root) => typeof root === 'string' && root.startsWith('/'))
    .map((root) => resolveArgPath(root, { cwd: '/', home }));
  if (roots.length === 0) {
    return 'write_not_permitted';
  }
  let cwd = context.cwd;
  if (targets.cwdTarget) {
    for (const g of globals) {
      if (g.kind === 'cwd') {
        cwd = resolveArgPath(g.value, { cwd, home });
      }
    }
    const effective = resolveArgPath('.', { cwd, home });
    if (!roots.some((root) => isInsidePath(root, effective))) {
      return 'outside_write_roots';
    }
  }
  const runDir =
    typeof context.runDir === 'string' ? resolveArgPath(context.runDir, { cwd: '/', home }) : null;
  const sealedFiles = (context.files ?? []).map((file) => resolveArgPath(file, { cwd: '/', home }));
  for (const raw of targets.paths) {
    const resolved = resolveArgPath(raw, { cwd, home });
    if (sealedFiles.includes(resolved)) {
      return 'run_file_write_denied';
    }
    if (runDir !== null && isInsidePath(runDir, resolved)) {
      const rel = relative(runDir, resolved).split(sep).join('/');
      if (isProtectedRunPath(rel, context.protectedGlobs ?? [])) {
        return 'run_file_write_denied';
      }
    }
    const root = roots.find((candidate) => isInsidePath(candidate, resolved));
    if (root === undefined) {
      return 'outside_write_roots';
    }
    const inner = relative(root, resolved).split(sep);
    if (inner.some((segment) => PROTECTED_PATH_SEGMENTS.has(segment.toLowerCase()))) {
      return 'protected_segment';
    }
    if (tokens[0] === 'rm' && resolved === root) {
      return 'rm_target_denied';
    }
  }
  return null;
}

/**
 * Returns the reason a command is denied whatever the allowlist says, or `null`.
 *
 * @param {ToolPolicy} policy
 * @param {string[]} rawTokens
 * @param {{ argv: boolean, context: PathContext | null }} mode
 */
function alwaysDeniedReason(policy, rawTokens, mode) {
  const canonical = canonicalTokens(rawTokens, mode);
  if (!canonical.ok) {
    return canonical.reason;
  }
  const tokens = canonical.tokens;
  const pathsChecked = mode.context !== null;
  for (const entry of MANDATORY_DENIED_SHELL) {
    if (tokensStartWith(tokens, entry)) {
      return 'mandatory_denied';
    }
  }
  if (tokensStartWith(tokens, 'git merge')) {
    return 'git_merge_denied';
  }
  if (!mode.argv && hasGlobalOptionBeforeSubcommand(tokens, 'git')) {
    return 'git_global_option';
  }
  if (!mode.argv && hasGlobalOptionBeforeSubcommand(tokens, 'gh')) {
    return 'gh_global_option';
  }
  if (tokens[0] === 'curl' || tokens[0] === 'wget') {
    if (!policy.network) {
      return 'network_disabled';
    }
    const networkTokens = tokens[0] === 'curl' ? withoutCurlExpandPrefix(tokens) : tokens;
    if (curlWgetWriteAttempt(networkTokens)) {
      return 'network_write_denied';
    }
    const outputDenial = curlWgetOutputDenial(policy, networkTokens, mode.argv && pathsChecked);
    if (outputDenial !== null) {
      return outputDenial;
    }
  }
  if (tokensStartWith(tokens, 'git commit') && !commitAllowed(policy, tokens)) {
    return 'commit_not_allowed';
  }
  if (tokensStartWith(tokens, 'git config')) {
    return 'git_config_denied';
  }
  if (tokensStartWith(tokens, 'git clean')) {
    return 'git_clean_denied';
  }
  if (tokens[0] === 'git' && (tokens[1] === 'send-pack' || tokens[1] === 'http-push')) {
    return 'git_push_denied';
  }
  if (gitSubtreePushAttempt(tokens)) {
    return 'git_push_denied';
  }
  if (tokensStartWith(tokens, 'gh alias')) {
    return 'gh_alias_denied';
  }
  if (tokens[0] === 'gh' && GH_DENIED_TOP.has(tokens[1])) {
    return 'gh_subcommand_denied';
  }
  if (ghClonePassthroughAttempt(tokens)) {
    return 'gh_clone_passthrough_denied';
  }
  if (programOrOutputOption(tokens, mode.argv && pathsChecked)) {
    return 'program_or_output_option';
  }
  if (targetsWorktreeRootRemoval(tokens)) {
    return 'worktree_root_removal';
  }
  for (const entry of policy.shell.deny) {
    if (tokensStartWith(tokens, entry)) {
      return 'shell_deny_match';
    }
  }
  if (mode.argv && mode.context !== null) {
    return writePathDenial(policy, tokens, canonical.globals, mode.context);
  }
  return null;
}

/** A path-qualified or case-varied program name (`/usr/bin/GIT`) still names the same program. */
function normalizeWrappedProgramToken(token) {
  return posix.basename(token).toLowerCase();
}

function withNormalizedProgram(tokens) {
  const normalized = tokens.slice();
  normalized[0] = normalizeWrappedProgramToken(tokens[0]);
  return normalized;
}

/**
 * A git or gh command reached through a wrapper is held to the read-only subcommands a bare
 * `git` or `gh` allow entry permits.
 *
 * @param {ToolPolicy} policy
 * @param {string[]} tokens
 * @param {{ argv: boolean, context: PathContext | null }} mode
 */
function wrappedCommandDeniedReason(policy, tokens, mode) {
  if (tokens.length === 0) {
    return null;
  }
  const normalized = withNormalizedProgram(tokens);
  const reason =
    alwaysDeniedReason(policy, normalized, mode) ?? wrapperFormDeniedReason(normalized);
  if (reason !== null) {
    return reason;
  }
  const canonical = canonicalTokens(normalized, mode);
  if (!canonical.ok) {
    return canonical.reason;
  }
  if (canonical.tokens[0] === 'git') {
    const gitCheck = gitSubcommandAllowedViaBareGit(canonical.tokens);
    return gitCheck.ok ? null : gitCheck.reason;
  }
  if (canonical.tokens[0] === 'gh') {
    const ghCheck = ghSubcommandAllowedViaBareGh(canonical.tokens);
    return ghCheck.ok ? null : ghCheck.reason;
  }
  return null;
}

/**
 * The rules shared by the string entry point and the argv entry point.
 *
 * @param {ToolPolicy} policy
 * @param {string[]} tokens
 * @param {{ argv: boolean, context: PathContext | null }} mode
 */
function evaluateTokens(policy, tokens, mode) {
  for (const token of tokens) {
    if (token === '--approve-mcps' || token.startsWith('--approve-mcps=')) {
      return { decision: 'deny', reason: 'forbidden_flag' };
    }
    for (const flag of policy.forbiddenFlags) {
      if (token === flag || token.startsWith(`${flag}=`)) {
        return { decision: 'deny', reason: 'forbidden_flag' };
      }
    }
  }
  if (tokens.length === 0) {
    return { decision: 'deny', reason: 'not_allowlisted' };
  }
  const denied = alwaysDeniedReason(policy, withNormalizedProgram(tokens), mode);
  if (denied !== null) {
    return { decision: 'deny', reason: denied };
  }
  if (isWrapperCommand(tokens)) {
    for (let start = 1; start < tokens.length; start += 1) {
      const wrapped = wrappedCommandDeniedReason(policy, tokens.slice(start), mode);
      if (wrapped !== null) {
        return { decision: 'deny', reason: wrapped };
      }
    }
  }
  const wrapperForm = wrapperFormDeniedReason(tokens);
  if (wrapperForm !== null) {
    return { decision: 'deny', reason: wrapperForm };
  }
  const canonical = canonicalTokens(withNormalizedProgram(tokens), mode);
  if (!canonical.ok) {
    return { decision: 'deny', reason: canonical.reason };
  }
  const matchTokens = mode.argv ? canonical.tokens : tokens;
  const normalized = withNormalizedProgram(matchTokens);
  let refusal = null;
  for (const entry of policy.shell.allow) {
    if (!tokensStartWith(matchTokens, entry)) {
      continue;
    }
    if (isBareShellAllowEntry(entry) && normalized[0] === 'git') {
      const gitCheck = gitSubcommandAllowedViaBareGit(normalized);
      if (!gitCheck.ok) {
        refusal ??= gitCheck.reason;
        continue;
      }
    }
    if (normalized[0] === 'gh') {
      const ghCheck = ghSubcommandAllowedViaBareGh(normalized);
      if (!ghCheck.ok) {
        return { decision: 'deny', reason: ghCheck.reason };
      }
    }
    return { decision: 'allow', reason: 'allowlisted' };
  }
  return { decision: 'deny', reason: refusal ?? 'not_allowlisted' };
}

/**
 * @param {ToolPolicy} policy
 * @param {string} command
 */
export function decideShell(policy, command) {
  if (typeof command !== 'string') {
    return { decision: 'deny', reason: 'invalid_command' };
  }
  if (METACHAR_RE.test(command)) {
    return { decision: 'deny', reason: 'shell_metacharacter' };
  }
  if (rawTokensSuspicious(command)) {
    return { decision: 'deny', reason: 'shell_metacharacter' };
  }
  if (referencesSensitivePath(command)) {
    return { decision: 'deny', reason: 'sensitive_path_reference' };
  }
  return evaluateTokens(policy, commandTokens(command), SHELL_MODE);
}

/** An option value that is an absolute path is judged by the path checks, not by its text. */
function argvTokenReferencesSensitivePath(token) {
  const value = token.replace(/^--?[\w-]+=/, '');
  if (value.startsWith('/') || value.startsWith('~')) {
    return false;
  }
  const lower = value.toLowerCase();
  return lower.includes('.ambrosio') || lower.includes('.cursor');
}

/**
 * Decides a command given as separate argument tokens. Tokens are never joined and parsed again,
 * so quotes, parentheses and spaces inside one token cannot change the decision. Every deny rule
 * of {@link decideShell} applies; git and gh global options are skipped before the subcommand is
 * matched. With a `context` the paths a writing command touches are resolved against `context.cwd`
 * and checked against the policy's absolute `writeRoots` and the sealed run files; without one,
 * output paths are judged as `decideShell` judges them.
 *
 * @param {ToolPolicy} policy
 * @param {string[]} argv
 * @param {PathContext | null} [context]
 */
export function decideArgv(policy, argv, context = null) {
  if (
    !Array.isArray(argv) ||
    argv.length === 0 ||
    !argv.every((token) => typeof token === 'string' && !token.includes('\0')) ||
    argv[0].length === 0
  ) {
    return { decision: 'deny', reason: 'invalid_command' };
  }
  if (argv.some(argvTokenReferencesSensitivePath)) {
    return { decision: 'deny', reason: 'sensitive_path_reference' };
  }
  return evaluateTokens(policy, argv, { argv: true, context });
}

function splitNameSegments(name) {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .split(/[-_.]+/)
    .map((s) => s.toLowerCase())
    .filter((s) => s.length > 0);
}

/** Generic fragments plus the policy's own, lower-cased. */
function writeServerFragments(policy) {
  const extra = Array.isArray(policy?.writeServers)
    ? policy.writeServers.map((name) => name.toLowerCase()).filter((name) => name.length > 0)
    : [];
  return [...new Set([...WRITE_SERVER_SUBSTRINGS, ...extra])];
}

function isServerToken(segment, fragments) {
  return fragments.includes(segment) || WRITE_SERVER_SEGMENTS.has(segment);
}

function isWriteServer(server, fragments) {
  const s = server.toLowerCase();
  if (fragments.some((token) => s.includes(token))) {
    return true;
  }
  return splitNameSegments(server).some((seg) => WRITE_SERVER_SEGMENTS.has(seg));
}

function isWriteToolName(tool, fragments) {
  const segments = splitNameSegments(tool);
  if (segments.some((seg) => WRITE_VERBS.has(seg))) {
    return true;
  }
  const leading = segments.find((seg) => !isServerToken(seg, fragments));
  return leading !== undefined && LEADING_WRITE_VERBS.has(leading);
}

/**
 * A tool on an external write server is treated as read-only only when its name carries a read
 * verb and no write verb; any other name (`link_to_epic`, `userInfo`) is denied.
 */
function isReadOnlyToolName(tool, fragments) {
  return (
    !isWriteToolName(tool, fragments) && splitNameSegments(tool).some((seg) => READ_VERBS.has(seg))
  );
}

/**
 * @param {ToolPolicy} policy
 * @param {{ server?: string, tool?: string }} grant
 */
export function decideMcp(policy, grant) {
  const server = grant?.server;
  const tool = grant?.tool;
  if (typeof server !== 'string' || server.length === 0 || server.includes('*')) {
    return { decision: 'deny', reason: 'invalid_mcp_input' };
  }
  if (typeof tool !== 'string' || tool.length === 0 || tool.includes('*')) {
    return { decision: 'deny', reason: 'invalid_mcp_input' };
  }
  const fragments = writeServerFragments(policy);
  if (isWriteServer(server, fragments) && !isReadOnlyToolName(tool, fragments)) {
    return { decision: 'deny', reason: 'external_write_denied' };
  }
  const allowed = policy.mcp.allow.some((g) => g.server === server && g.tool === tool);
  if (!allowed) {
    return { decision: 'deny', reason: 'not_on_allowlist' };
  }
  return { decision: 'allow', reason: 'allowlisted' };
}

/**
 * Maps absolute write roots under a worktree to worktree-relative paths for decideFileEdit.
 *
 * @param {string} worktreeRoot
 * @param {string[]} writeRoots
 * @returns {string[]}
 */
export function normalizeWriteRoots(worktreeRoot, writeRoots) {
  return writeRoots.map((root) => {
    if (typeof root !== 'string' || !root.startsWith('/')) {
      return root;
    }
    const rel = relative(worktreeRoot, root).replace(/\\/g, '/');
    if (rel === '' || rel === '.') {
      return '.';
    }
    return rel;
  });
}

/**
 * @param {ToolPolicy} policy
 * @param {string} relPath
 */
export function decideFileEdit(policy, relPath) {
  if (typeof relPath !== 'string' || relPath.length === 0) {
    return { decision: 'violation', reason: 'invalid_path' };
  }
  const normalized = relPath.replace(/\\/g, '/');
  const segments = normalized.split('/').filter((s) => s.length > 0);
  if (segments.some((seg) => seg === '..')) {
    return { decision: 'violation', reason: 'path_escape' };
  }
  if (normalized.startsWith('/')) {
    return { decision: 'violation', reason: 'absolute_path' };
  }
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (lower === '.ambrosio' || lower === '.cursor' || lower === '.git') {
      return { decision: 'violation', reason: 'protected_segment' };
    }
  }
  const inRoot = policy.writeRoots.some((root) => {
    if (root === '.' || root === '') {
      return true;
    }
    const r = root.endsWith('/') ? root : `${root}/`;
    const rootBare = root.replace(/\/$/, '');
    return normalized === rootBare || normalized.startsWith(r);
  });
  if (!inRoot) {
    return { decision: 'violation', reason: 'outside_write_roots' };
  }
  return { decision: 'recorded', reason: 'within_write_roots' };
}

/**
 * @param {string} text
 * @returns {{ found: boolean, kinds: string[] }}
 */
export function scanSecrets(text) {
  const kinds = [];
  if (PRIVATE_KEY_HEADER_RE.test(text)) {
    kinds.push('private_key');
  }
  PRIVATE_KEY_HEADER_RE.lastIndex = 0;
  if (GITHUB_TOKEN_RE.test(text)) {
    kinds.push('github_token');
  }
  GITHUB_TOKEN_RE.lastIndex = 0;
  if (SLACK_TOKEN_RE.test(text)) {
    kinds.push('slack_token');
  }
  SLACK_TOKEN_RE.lastIndex = 0;
  if (AWS_KEY_RE.test(text)) {
    kinds.push('aws_key');
  }
  AWS_KEY_RE.lastIndex = 0;
  if (API_KEY_ASSIGN_RE.test(text)) {
    kinds.push('api_key_assignment');
  }
  API_KEY_ASSIGN_RE.lastIndex = 0;
  return { found: kinds.length > 0, kinds };
}

/**
 * @param {string} text
 * @returns {{ email: number, phone: number }}
 */
export function scanPii(text) {
  const emails = text.match(EMAIL_RE);
  const phones = text.match(PHONE_RE);
  return { email: emails ? emails.length : 0, phone: phones ? phones.length : 0 };
}

/**
 * @param {string} text
 * @returns {string}
 */
export function redact(text) {
  let out = text;
  out = out.replace(PRIVATE_KEY_REDACT_RE, '[REDACTED]');
  out = out.replace(GITHUB_TOKEN_RE, '[REDACTED]');
  out = out.replace(SLACK_TOKEN_RE, '[REDACTED]');
  out = out.replace(AWS_KEY_RE, '[REDACTED]');
  out = out.replace(API_KEY_ASSIGN_RE, '[REDACTED]');
  return out;
}
