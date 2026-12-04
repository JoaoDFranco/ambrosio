// SPDX-License-Identifier: Apache-2.0
// The only door to GitHub: argument arrays handed to the `gh` executable through `runProcess`.
// Read subcommands, the comment-only write endpoints, the ticket issue endpoints and one named
// project status mutation are allowed; everything else is refused before a process is spawned.

import { Value } from '@sinclair/typebox/value';
import type { TSchema, Static } from '@sinclair/typebox';

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import type { ApprovalAction } from '@ambrosio/schemas';

import { buildMinimalEnv } from '../system/env.js';
import { redactSecrets } from '../system/logger.js';
import { runProcess, type ProcessResult, type ProcessSpec } from '../system/process.js';

export const GH_TIMEOUT_MS = 60_000;
export const GH_MAX_OUTPUT_BYTES = 8_388_608;

export const GH_OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
export const GH_REPO_NAME_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;
export const GH_REPO_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
export const GH_BRANCH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/;
export const GH_JSON_FIELDS_PATTERN = /^[A-Za-z]+(?:,[A-Za-z]+)*$/;
export const GH_POSITIVE_INTEGER_PATTERN = /^[1-9][0-9]{0,9}$/;

type AllowedWrite = {
  readonly method: 'POST' | 'PATCH';
  readonly path: RegExp;
  readonly action: readonly ApprovalAction[];
};

const ALLOWED_WRITES: readonly AllowedWrite[] = [
  {
    method: 'POST',
    path: /^repos\/[^/]+\/[^/]+\/pulls\/\d+\/reviews$/,
    action: ['github.review.own', 'github.review.colleague'],
  },
  {
    method: 'POST',
    path: /^repos\/[^/]+\/[^/]+\/issues\/\d+\/comments$/,
    action: ['github.comment.blockers', 'ticket.comment.create'],
  },
  {
    method: 'POST',
    path: /^repos\/[^/]+\/[^/]+\/issues$/,
    action: ['ticket.issue.create'],
  },
  {
    method: 'PATCH',
    path: /^repos\/[^/]+\/[^/]+\/issues\/\d+$/,
    action: ['ticket.issue.update', 'ticket.issue.transition'],
  },
  {
    method: 'POST',
    path: /^repos\/[^/]+\/[^/]+\/issues\/\d+\/labels$/,
    action: ['github.comment.blockers'],
  },
];

type FlagKind = 'repo' | 'branch' | 'jsonFields' | 'integer' | 'text' | 'bool' | 'header' | 'field';

const PR_FLAGS: Readonly<Record<string, Readonly<Record<string, FlagKind>>>> = {
  list: {
    '--repo': 'repo',
    '-R': 'repo',
    '--state': 'text',
    '-s': 'text',
    '--limit': 'integer',
    '-L': 'integer',
    '--json': 'jsonFields',
    '--search': 'text',
    '-S': 'text',
    '--author': 'text',
    '--base': 'branch',
    '-B': 'branch',
    '--head': 'branch',
    '-H': 'branch',
    '--label': 'text',
    '-l': 'text',
    '--draft': 'bool',
  },
  view: {
    '--repo': 'repo',
    '-R': 'repo',
    '--json': 'jsonFields',
  },
  diff: {
    '--repo': 'repo',
    '-R': 'repo',
    '--name-only': 'bool',
    '--patch': 'bool',
  },
  create: {
    '--repo': 'repo',
    '-R': 'repo',
    '--title': 'text',
    '-t': 'text',
    '--body-file': 'text',
    '-F': 'text',
    '--base': 'branch',
    '-B': 'branch',
    '--head': 'branch',
    '-H': 'branch',
    '--draft': 'bool',
    '--label': 'text',
    '-l': 'text',
  },
};

const API_FLAGS: Readonly<Record<string, FlagKind>> = {
  '--method': 'text',
  '-X': 'text',
  '--paginate': 'bool',
  '--slurp': 'bool',
  '--include': 'bool',
  '-i': 'bool',
  '--header': 'header',
  '-H': 'header',
  '--raw-field': 'field',
  '-f': 'field',
  '--field': 'field',
  '-F': 'field',
  '--input': 'text',
  '--jq': 'text',
  '-q': 'text',
};

const ENDPOINT_PATTERN =
  /^(?:graphql|search\/issues|repos\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._%:@-]+)*)$/;

/**
 * The one GraphQL mutation `gh` may send: it moves a project item to a status option. The
 * document is compared as a whole (whitespace-insensitive), so a changed or extra field is refused.
 */
export const UPDATE_PROJECT_ITEM_STATUS_MUTATION = `mutation UPDATE_PROJECT_ITEM_STATUS($projectId: ID!, $itemId: ID!, $fieldId: ID!, $optionId: String!) {
  updateProjectV2ItemFieldValue(input: {projectId: $projectId, itemId: $itemId, fieldId: $fieldId, value: {singleSelectOptionId: $optionId}}) {
    projectV2Item {
      id
    }
  }
}`;

const PROJECT_MUTATION_VARIABLES: ReadonlySet<string> = new Set([
  'projectId',
  'itemId',
  'fieldId',
  'optionId',
]);

function squashWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function validateProjectStatusMutation(
  fieldArgs: readonly string[],
  options: GhRunOptions,
): Result<void> {
  if (options.action !== 'ticket.issue.transition') {
    return forbidden('Write endpoint is not covered by the supplied approval action');
  }
  const names = fieldArgs.map((entry) => entry.slice(0, Math.max(entry.indexOf('='), 0)));
  const variableNames = names.filter((name) => name !== 'query');
  if (
    variableNames.length !== PROJECT_MUTATION_VARIABLES.size ||
    new Set(variableNames).size !== variableNames.length ||
    variableNames.some((name) => !PROJECT_MUTATION_VARIABLES.has(name))
  ) {
    return invalid('The project status mutation needs exactly its four variables');
  }
  if (options.stdin !== undefined) {
    return invalid('GraphQL requests carry their variables as fields');
  }
  return ok(undefined);
}

export type GhRunOptions = {
  /** Request body; sent through standard input, never as an argument. */
  readonly stdin?: string;
  /** Approval action that authorises a write endpoint. */
  readonly action?: ApprovalAction;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
};

export type GhOutput = {
  readonly stdout: string;
  readonly stderr: string;
};

export type GhTokenSource = () => Promise<Result<string | null>>;

export type GhCliOptions = {
  readonly cwd: string;
  /** Supplies the workspace GitHub token; null means `gh` uses its own login. */
  readonly tokenSource?: GhTokenSource;
  readonly run?: (spec: ProcessSpec) => Promise<Result<ProcessResult>>;
};

function forbidden(message: string): Result<never> {
  return err(appError('forbidden', message));
}

function invalid(message: string): Result<never> {
  return err(appError('validation_failed', message));
}

type GraphqlScan = { readonly words: readonly string[]; readonly firstToken: string };

/**
 * Single-pass GraphQL lexer: skips comments, quoted strings and block strings in source order so a
 * quote inside a comment (or a hash inside a string) cannot hide later tokens. Returns null when a
 * string is left unterminated.
 */
function scanGraphql(document: string): GraphqlScan | null {
  const words: string[] = [];
  let firstToken = '';
  const note = (token: string): void => {
    if (firstToken === '') {
      firstToken = token;
    }
  };
  let index = 0;
  while (index < document.length) {
    const char = document[index] ?? '';
    if (char === '#') {
      while (index < document.length && document[index] !== '\n' && document[index] !== '\r') {
        index += 1;
      }
    } else if (document.startsWith('"""', index)) {
      note('"');
      index += 3;
      for (;;) {
        if (index >= document.length) {
          return null;
        }
        if (document.startsWith('\\"""', index)) {
          index += 4;
        } else if (document.startsWith('"""', index)) {
          index += 3;
          break;
        } else {
          index += 1;
        }
      }
    } else if (char === '"') {
      note('"');
      index += 1;
      for (;;) {
        const current = document[index];
        if (current === undefined || current === '\n' || current === '\r') {
          return null;
        }
        if (current === '\\') {
          index += 2;
        } else if (current === '"') {
          index += 1;
          break;
        } else {
          index += 1;
        }
      }
    } else if (/[A-Za-z_]/.test(char)) {
      let end = index + 1;
      while (end < document.length && /[A-Za-z0-9_]/.test(document[end] ?? '')) {
        end += 1;
      }
      const word = document.slice(index, end);
      note(word);
      words.push(word);
      index = end;
    } else {
      if (!/[\s,\uFEFF]/.test(char)) {
        note(char);
      }
      index += 1;
    }
  }
  return { words, firstToken };
}

/** Refuses any GraphQL document that is not a pure query. */
export function validateGraphqlQuery(document: string): Result<void> {
  const scanned = scanGraphql(document);
  if (scanned === null) {
    return invalid('GraphQL document has an unterminated string');
  }
  if (scanned.words.some((word) => word === 'mutation' || word === 'subscription')) {
    return forbidden('GraphQL mutations and subscriptions are not allowed');
  }
  if (!['query', '{', 'fragment'].includes(scanned.firstToken)) {
    return invalid('GraphQL document must be a query');
  }
  return ok(undefined);
}

function validateFlagValue(kind: FlagKind, value: string): Result<void> {
  switch (kind) {
    case 'repo':
      return GH_REPO_PATTERN.test(value) ? ok(undefined) : invalid('Repository name is invalid');
    case 'branch':
      return GH_BRANCH_PATTERN.test(value) && !value.includes('..')
        ? ok(undefined)
        : invalid('Branch name is invalid');
    case 'jsonFields':
      return GH_JSON_FIELDS_PATTERN.test(value)
        ? ok(undefined)
        : invalid('JSON fields are invalid');
    case 'integer':
      return GH_POSITIVE_INTEGER_PATTERN.test(value)
        ? ok(undefined)
        : invalid('Value must be a positive integer');
    case 'text':
    case 'header':
    case 'field':
      return value.includes('\0') ? invalid('Value must not contain NUL bytes') : ok(undefined);
    case 'bool':
      return ok(undefined);
  }
}

type ParsedFlags = {
  readonly positionals: readonly string[];
  readonly values: ReadonlyMap<string, readonly string[]>;
  readonly bools: ReadonlySet<string>;
};

function parseFlags(
  args: readonly string[],
  table: Readonly<Record<string, FlagKind>>,
): Result<ParsedFlags> {
  const positionals: string[] = [];
  const values = new Map<string, string[]>();
  const bools = new Set<string>();
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index] ?? '';
    if (!token.startsWith('-')) {
      positionals.push(token);
      continue;
    }
    const kind = table[token];
    if (kind === undefined) {
      return invalid('Argument is not allowed');
    }
    if (kind === 'bool') {
      bools.add(token);
      continue;
    }
    const next = args[index + 1];
    if (next === undefined) {
      return invalid('Flag is missing its value');
    }
    index += 1;
    const checked = validateFlagValue(kind, next);
    if (!checked.ok) {
      return checked;
    }
    values.set(token, [...(values.get(token) ?? []), next]);
  }
  return ok({ positionals, values, bools });
}

function firstValue(parsed: ParsedFlags, ...names: readonly string[]): string | undefined {
  for (const name of names) {
    const found = parsed.values.get(name);
    if (found !== undefined && found.length > 0) {
      return found[0];
    }
  }
  return undefined;
}

function validatePrCommand(args: readonly string[]): Result<void> {
  const subcommand = args[1];
  const table = subcommand === undefined ? undefined : PR_FLAGS[subcommand];
  if (subcommand === undefined || table === undefined) {
    return forbidden('This gh pull request subcommand is not allowed');
  }
  const parsed = parseFlags(args.slice(2), table);
  if (!parsed.ok) {
    return parsed;
  }
  const expected = subcommand === 'view' || subcommand === 'diff' ? 1 : 0;
  if (parsed.value.positionals.length !== expected) {
    return invalid('Unexpected positional arguments');
  }
  for (const positional of parsed.value.positionals) {
    if (!GH_POSITIVE_INTEGER_PATTERN.test(positional)) {
      return invalid('Pull request number must be a positive integer');
    }
  }
  return ok(undefined);
}

function validateApiCommand(args: readonly string[], options: GhRunOptions): Result<void> {
  const parsed = parseFlags(args.slice(1), API_FLAGS);
  if (!parsed.ok) {
    return parsed;
  }
  const { positionals, values } = parsed.value;
  if (positionals.length !== 1) {
    return invalid('gh api needs exactly one endpoint');
  }
  const endpoint = positionals[0] ?? '';
  if (!ENDPOINT_PATTERN.test(endpoint) || endpoint.includes('..')) {
    return invalid('API endpoint is invalid');
  }
  const method = (firstValue(parsed.value, '--method', '-X') ?? '').toUpperCase();
  const fieldArgs = [
    ...(values.get('-f') ?? []),
    ...(values.get('--raw-field') ?? []),
    ...(values.get('-F') ?? []),
    ...(values.get('--field') ?? []),
  ];
  const input = firstValue(parsed.value, '--input');
  if (input !== undefined && input !== '-') {
    return invalid('Request bodies must come from standard input');
  }

  if (endpoint === 'graphql') {
    if (method !== '' && method !== 'POST' && method !== 'GET') {
      return forbidden('GraphQL requests must be queries');
    }
    if (input !== undefined) {
      return forbidden('GraphQL requests must carry the query as a field');
    }
    const queryFields = fieldArgs.filter((entry) => entry.startsWith('query='));
    if (queryFields.length !== 1) {
      return invalid('GraphQL requests need exactly one query field');
    }
    const queryField = queryFields[0];
    if (queryField === undefined) {
      return invalid('GraphQL requests need a query field');
    }
    if (fieldArgs.some((entry) => entry.startsWith('operationName='))) {
      return forbidden('GraphQL operation names are not allowed');
    }
    const document = queryField.slice('query='.length);
    if (squashWhitespace(document) === squashWhitespace(UPDATE_PROJECT_ITEM_STATUS_MUTATION)) {
      return validateProjectStatusMutation(fieldArgs, options);
    }
    return validateGraphqlQuery(document);
  }

  if (method === 'GET' || (method === '' && fieldArgs.length === 0 && input === undefined)) {
    if (input !== undefined) {
      return forbidden('Read requests carry no body');
    }
    return ok(undefined);
  }
  if (method === '' && (fieldArgs.length > 0 || input !== undefined)) {
    return forbidden('Requests with a body must name their method explicitly');
  }
  const write = ALLOWED_WRITES.find(
    (candidate) => candidate.method === method && candidate.path.test(endpoint),
  );
  if (write === undefined) {
    return forbidden('This GitHub endpoint is not an allowed write');
  }
  if (options.action === undefined || !write.action.includes(options.action)) {
    return forbidden('Write endpoint is not covered by the supplied approval action');
  }
  if (input !== '-' || options.stdin === undefined || fieldArgs.length > 0) {
    return invalid('Writes send their JSON body through standard input');
  }
  return ok(undefined);
}

/** Validates an argument array against the gh allowlist; no process is involved. */
export function validateGhArgs(args: readonly string[], options: GhRunOptions = {}): Result<void> {
  const head = args[0];
  if (head === undefined) {
    return invalid('gh arguments must not be empty');
  }
  for (const arg of args) {
    if (arg.includes('\0')) {
      return invalid('Arguments must not contain NUL bytes');
    }
    if (arg === '--approve' || arg.startsWith('--approve=') || arg === '--request-changes') {
      return forbidden('Approving or requesting changes is not allowed');
    }
  }
  switch (head) {
    case 'pr':
      return validatePrCommand(args);
    case 'api':
      return validateApiCommand(args, options);
    case 'auth': {
      if (args[1] !== 'status') {
        return forbidden('This gh auth subcommand is not allowed');
      }
      const parsed = parseFlags(args.slice(2), { '--hostname': 'text' });
      return parsed.ok ? ok(undefined) : parsed;
    }
    default:
      return forbidden('This gh command is not allowed');
  }
}

/** Splits `owner/name`, validating both halves. */
export function splitRepo(repo: string): Result<{ readonly owner: string; readonly name: string }> {
  if (!GH_REPO_PATTERN.test(repo)) {
    return invalid('Repository must look like owner/name');
  }
  const [owner = '', name = ''] = repo.split('/');
  return ok({ owner, name });
}

export function requirePositiveInteger(value: number, label: string): Result<number> {
  return Number.isSafeInteger(value) && value > 0
    ? ok(value)
    : invalid(`${label} must be a positive integer`);
}

/** Parses JSON text and validates it against a schema; failures are `schema_mismatch`. */
export function parseJsonWith<T extends TSchema>(
  schema: T,
  text: string,
  label: string,
): Result<Static<T>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return err(appError('schema_mismatch', `${label} is not valid JSON`));
  }
  if (!Value.Check(schema, parsed)) {
    return err(appError('schema_mismatch', `${label} does not match the expected shape`));
  }
  return ok(parsed);
}

export class GhCli {
  private readonly cwd: string;
  private readonly tokenSource: GhTokenSource | undefined;
  private readonly run: (spec: ProcessSpec) => Promise<Result<ProcessResult>>;

  constructor(options: GhCliOptions) {
    this.cwd = options.cwd;
    this.tokenSource = options.tokenSource;
    this.run = options.run ?? runProcess;
  }

  /** Runs one validated gh invocation. Forbidden or malformed requests never spawn a process. */
  async exec(args: readonly string[], options: GhRunOptions = {}): Promise<Result<GhOutput>> {
    const checked = validateGhArgs(args, options);
    if (!checked.ok) {
      return checked;
    }
    let token: string | null = null;
    if (this.tokenSource !== undefined) {
      const fetched = await this.tokenSource();
      if (!fetched.ok) {
        return fetched;
      }
      token = fetched.value;
    }
    const env = buildMinimalEnv({
      GH_PROMPT_DISABLED: '1',
      GH_NO_UPDATE_NOTIFIER: '1',
      ...(token === null || token === '' ? {} : { GH_TOKEN: token }),
    });
    if (!env.ok) {
      return env;
    }
    const result = await this.run({
      command: 'gh',
      args,
      cwd: this.cwd,
      env: env.value,
      timeoutMs: options.timeoutMs ?? GH_TIMEOUT_MS,
      maxOutputBytes: options.maxOutputBytes ?? GH_MAX_OUTPUT_BYTES,
      ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
    });
    if (!result.ok) {
      return err(scrubError(result.error, token));
    }
    return ok({
      stdout: scrubText(result.value.stdout, token),
      stderr: scrubText(result.value.stderr, token),
    });
  }
}

function scrubText(text: string, token: string | null): string {
  const replaced = token === null || token === '' ? text : text.split(token).join('[REDACTED]');
  return redactSecrets(replaced);
}

function scrubError(error: AppError, token: string | null): AppError {
  const details =
    error.details === undefined
      ? undefined
      : (JSON.parse(scrubText(JSON.stringify(error.details), token)) as Record<string, unknown>);
  return appError(error.code, scrubText(error.message, token), details);
}
