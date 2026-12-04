// SPDX-License-Identifier: Apache-2.0
// ~/.ambrosio config.yaml shape. Holds no secrets (those live in the OS keychain) and binds the
// server to localhost only.

import { Type, type Static } from '@sinclair/typebox';

import { DEFAULT_SERVER_PORT, RunnerKindSchema } from '../common';

const objectOptions = { additionalProperties: false as const };

export const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];
const LogLevelSchema = Type.Union(LOG_LEVELS.map((value) => Type.Literal(value)));

export const HomeConfig = Type.Object(
  {
    version: Type.Literal(1),
    server: Type.Object(
      {
        host: Type.Literal('127.0.0.1'),
        port: Type.Integer({ minimum: 1024, maximum: 65535 }),
      },
      objectOptions,
    ),
    database: Type.Object(
      {
        host: Type.String({ minLength: 1 }),
        port: Type.Integer(),
        name: Type.String({ minLength: 1 }),
        user: Type.String({ minLength: 1 }),
      },
      objectOptions,
    ),
    workspace: Type.String({ minLength: 1 }),
    codeRoot: Type.String({ minLength: 1 }),
    packs: Type.Object({ paths: Type.Array(Type.String()) }, objectOptions),
    runner: Type.Object({ kind: RunnerKindSchema }, objectOptions),
    logging: Type.Object({ level: LogLevelSchema }, objectOptions),
  },
  objectOptions,
);
export type HomeConfig = Static<typeof HomeConfig>;

/** Default chosen: localhost services on standard ports and the local Cursor CLI runner. */
export const HOME_CONFIG_DEFAULTS: HomeConfig = {
  version: 1,
  server: {
    host: '127.0.0.1',
    port: DEFAULT_SERVER_PORT,
  },
  database: {
    host: '127.0.0.1',
    port: 5432,
    name: 'ambrosio',
    user: 'ambrosio_owner',
  },
  workspace: 'default',
  codeRoot: '~/src',
  packs: { paths: [] },
  runner: { kind: 'cursor-cli' },
  logging: { level: 'info' },
};

export const AMBROSIO_HOME_DEFAULT = '~/.ambrosio' as const;
export const HOME_DIR_MODE = 0o700 as const;
export const HOME_FILE_MODE = 0o600 as const;

/** One-time browser exchange file written by the server at startup (0600). */
export const BROWSER_EXCHANGE_TOKEN_FILE = 'browser-exchange-token' as const;
/** Maximum age of the exchange file before the CLI treats it as expired. */
export const BROWSER_EXCHANGE_TOKEN_TTL_SECONDS = 120 as const;
/** URL fragment key that carries the exchange token to the console. */
export const BROWSER_EXCHANGE_FRAGMENT_KEY = 'token' as const;

/** Workspace slug part of an exchange token. */
export const ExchangeTokenSlugSchema = Type.String({ pattern: '^[a-z0-9][a-z0-9-]{1,30}$' });

/** Single-use browser exchange token: a workspace slug, a dot and 32 random bytes in base64url. */
export const ExchangeTokenSchema = Type.String({
  pattern: '^[a-z0-9][a-z0-9-]{1,30}\\.[A-Za-z0-9_-]{43}$',
});
export type ExchangeToken = Static<typeof ExchangeTokenSchema>;

export const HOME_FILES = ['config.yaml', 'session-token'] as const;
export type HomeFile = (typeof HOME_FILES)[number];

export const HOME_DIRS = [
  'packs',
  'runs',
  'sources',
  'notes',
  'brain-mirror',
  'exports',
  'backups',
  'archive',
  'scratch',
  'catalogues',
  'agents',
  'logs',
] as const;
export type HomeDir = (typeof HOME_DIRS)[number];

/** Supervisor registry of every workspace, relative to the Ambrosio home directory. */
export const SUPERVISOR_REGISTRY_RELATIVE_PATH = 'supervisor/workspaces.json' as const;
/** Directory under the Ambrosio home that holds one root per workspace. */
export const WORKSPACES_DIR = 'workspaces' as const;
/** Directory under the Ambrosio home where staged shell exports are written, one file per workspace. */
export const SHELL_EXPORTS_DIR = 'exports/shell' as const;

/** Files created at the top of a workspace root (mode 0600). */
export const WORKSPACE_FILES = ['config.yaml'] as const;
export type WorkspaceFile = (typeof WORKSPACE_FILES)[number];

/** Directories created inside a workspace root (mode 0700). */
export const WORKSPACE_DIRS = [
  'sources',
  'okf-mirror',
  'repos',
  'projects',
  'sidecars',
  'runs',
  'backups',
  'archive',
  'signals',
  'migrations',
] as const;
export type WorkspaceDir = (typeof WORKSPACE_DIRS)[number];
