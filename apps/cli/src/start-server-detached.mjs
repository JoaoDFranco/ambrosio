// SPDX-License-Identifier: Apache-2.0
/**
 * Spawns the Ambrosio server detached from the CLI and records its process group id in the home pid file.
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fchmodSync, mkdirSync, openSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import path from 'node:path';

/** Matches SERVER_LAUNCHER_EXIT_NO_ENTRY in infra-server-process.ts */
const EXIT_NO_SERVER_ENTRY = 2;

const marker = process.argv.indexOf('--');
if (marker === -1 || process.argv.length < marker + 5) {
  process.exit(1);
}

const repoRoot = process.argv[marker + 1];
const homeDir = process.argv[marker + 2];
const devFlag = process.argv[marker + 3];
const pidFileName = process.argv[marker + 4];
const ossDemo = process.argv[marker + 5] === 'oss-demo';

if (
  typeof repoRoot !== 'string' ||
  typeof homeDir !== 'string' ||
  typeof devFlag !== 'string' ||
  typeof pidFileName !== 'string'
) {
  process.exit(1);
}

/** Loads `KEY=value` lines from a dotenv file into `target` without overriding existing keys. */
function mergeDotenvFile(target, filePath) {
  if (!existsSync(filePath)) {
    return;
  }
  const text = readFileSync(filePath, 'utf8');
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) {
      continue;
    }
    const equals = trimmed.indexOf('=');
    if (equals === -1) {
      continue;
    }
    const key = trimmed.slice(0, equals).trim();
    const value = trimmed.slice(equals + 1).trim();
    if (key.length > 0 && target[key] === undefined) {
      target[key] = value;
    }
  }
}

const dev = devFlag === 'true';
const filter = '@ambrosio/server';
const serverDist = path.join(repoRoot, 'apps', 'server', 'dist', 'main.js');
const serverSrc = path.join(repoRoot, 'apps', 'server', 'src', 'main.ts');
let pnpmArgs;
if (dev) {
  pnpmArgs = ['--filter', filter, 'run', 'dev'];
} else if (existsSync(serverSrc)) {
  // Workspace packages resolve to TypeScript sources; run through tsx until dist bundles them.
  pnpmArgs = ['--filter', filter, 'exec', 'tsx', 'src/main.ts'];
} else if (existsSync(serverDist)) {
  pnpmArgs = ['--filter', filter, 'exec', 'node', 'dist/main.js'];
} else {
  process.stderr.write(
    'Ambrosio server build output not found (apps/server/dist/main.js). Build the server package, use `ambrosio up --dev`, or run the server dev script manually.\n',
  );
  process.exit(EXIT_NO_SERVER_ENTRY);
}

const childEnv = { ...process.env };
mergeDotenvFile(childEnv, path.join(repoRoot, '.env'));
delete childEnv.AMBROSIO_DEV;
delete childEnv.AMBROSIO_OSS_DEMO;
if (dev) {
  childEnv.AMBROSIO_DEV = '1';
}
if (ossDemo) {
  childEnv.AMBROSIO_OSS_DEMO = '1';
}

mkdirSync(homeDir, { recursive: true, mode: 0o700 });
const logDir = path.join(homeDir, 'logs');
mkdirSync(logDir, { recursive: true, mode: 0o700 });
const logPath = path.join(logDir, 'server-start.log');
const logFd = openSync(logPath, 'w', 0o600);
fchmodSync(logFd, 0o600);

const child = spawn('pnpm', pnpmArgs, {
  cwd: repoRoot,
  detached: true,
  stdio: ['ignore', logFd, logFd],
  env: childEnv,
});

const pid = child.pid;
if (pid === undefined || pid <= 0) {
  process.exit(1);
}
const pidPath = path.join(homeDir, pidFileName);
const pidTemp = `${pidPath}.tmp`;
try {
  unlinkSync(pidTemp);
} catch (cause) {
  if (cause && typeof cause === 'object' && 'code' in cause && cause.code !== 'ENOENT') {
    throw cause;
  }
}
const pidFd = openSync(pidTemp, 'wx', 0o600);
writeSync(pidFd, `${pid}\n`);
fchmodSync(pidFd, 0o600);
renameSync(pidTemp, pidPath);
child.unref();
