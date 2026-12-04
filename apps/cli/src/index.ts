// SPDX-License-Identifier: Apache-2.0
// Package root of the command line client: the command registry and the program builders that
// other workspace packages (contract tests, tooling) read without reaching into `src/`.

export { COMMAND_MODULES, listCommandOptions, listCommandPaths } from './commands/index.js';
export type { ApiClient } from './client.js';
export type { CliContext, CommandModule } from './context.js';
export { buildProgram, EXIT_FAILURE, EXIT_OK, EXIT_USAGE, runCli } from './program.js';
