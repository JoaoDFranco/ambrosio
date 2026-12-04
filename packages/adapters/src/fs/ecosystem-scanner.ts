// SPDX-License-Identifier: Apache-2.0
// Read-only scan of agent configuration under the home directory and code roots. Secret values are
// never read into any result: credential files are not classified, and configuration that may carry
// credentials is reduced to names.

import { createHash } from 'node:crypto';
import { constants as fsConstants, existsSync } from 'node:fs';
import { lstat, open, readdir, stat } from 'node:fs/promises';
import path from 'node:path';

import type { EcosystemScanner } from '@ambrosio/app-platform';
import type { EcosystemScanItem } from '@ambrosio/domain-platform';
import { estimateTokens, ok, sha256Hex, type Result } from '@ambrosio/kernel';
import type {
  EcosystemItemKind,
  EcosystemManifestEntry,
  EcosystemOwner,
  EcosystemScope,
  EcosystemTool,
} from '@ambrosio/schemas';

import { runProcess as defaultRunProcess } from '../system/process.js';
import type { ProcessResult, ProcessSpec } from '../system/process.js';

import { resolveInside } from './safe-path.js';

/** Default chosen: eight levels reach nested guidance files in a monorepo without walking unbounded trees. */
export const SCAN_MAX_DEPTH = 8;

/** Default chosen: caps total files visited so one huge checkout cannot stall a scan. */
export const SCAN_MAX_FILES = 20_000;

/** Default chosen: guidance, rule and skill files above 256 KiB are truncated rather than skipped. */
export const SCAN_MAX_FILE_BYTES = 262_144;

const SKIPPED_DIRECTORIES: ReadonlySet<string> = new Set(['.git', 'node_modules']);
const READ_CHUNK_BYTES = 65_536;
const GIT_LIST_TIMEOUT_MS = 30_000;
const TILDE = '~';

export type McpToolListing = {
  readonly name: string;
  readonly capability: 'read' | 'write' | 'unknown';
};

/** Lists the tools one MCP server offers; implemented by the harness adapters. */
export interface McpToolLister {
  listTools(server: string): Promise<Result<readonly McpToolListing[]>>;
}

export type EcosystemScannerLogger = {
  warn(message: string, fields?: Record<string, unknown>): void;
};

export type FsEcosystemScannerDeps = {
  readonly homeDir: string;
  readonly codeRoots: readonly string[];
  readonly toolLister?: McpToolLister;
  readonly logger: EcosystemScannerLogger;
  readonly runProcess?: (spec: ProcessSpec) => Promise<Result<ProcessResult>>;
};

export type McpAuthMethod = 'env' | 'header' | 'url_credentials' | 'none';

/** Names and shapes of one configured MCP server; never values of env, headers, args or URLs. */
export type McpServerSummary = {
  readonly configPath: string;
  readonly name: string;
  readonly transport: 'command' | 'url' | 'unknown';
  readonly authMethods: readonly McpAuthMethod[];
  readonly envNames: readonly string[];
  readonly headerNames: readonly string[];
  readonly toolCount: number | null;
  readonly writeToolNames: readonly string[] | null;
};

export type EcosystemScanError = {
  readonly path: string;
  readonly status: 'error';
  readonly reason: string;
};

export type EcosystemScanReport = {
  readonly items: readonly EcosystemScanItem[];
  readonly errors: readonly EcosystemScanError[];
  readonly mcpServers: readonly McpServerSummary[];
};

type Classification = {
  readonly kind: EcosystemItemKind;
  readonly tool: EcosystemTool;
  readonly readText: boolean;
};

type WalkedFile = {
  readonly absolute: string;
  readonly display: string;
  readonly scope: EcosystemScope;
  readonly classification: Classification;
  readonly checkoutRoot: string | null;
  readonly relativeToCheckout: string;
};

type ScanState = {
  files: number;
  readonly walked: WalkedFile[];
  readonly errors: EcosystemScanError[];
};

const MARKDOWN_EXTENSIONS: ReadonlySet<string> = new Set(['.md', '.mdc']);

function extensionOf(file: string): string {
  return path.extname(file).toLowerCase();
}

function classifyAgentTree(tool: EcosystemTool, relative: string): Classification | null {
  const segments = relative.split('/');
  const first = segments[0] ?? '';
  const base = segments[segments.length - 1] ?? '';
  const markdown = MARKDOWN_EXTENSIONS.has(extensionOf(base));
  switch (first) {
    case 'rules':
      return markdown ? { kind: 'rule', tool, readText: true } : null;
    case 'skills':
      return markdown ? { kind: 'skill', tool, readText: true } : null;
    case 'agents':
      return markdown ? { kind: 'agent', tool, readText: true } : null;
    case 'commands':
    case 'prompts':
      return markdown
        ? { kind: 'command', tool, readText: true }
        : { kind: 'command', tool, readText: false };
    case 'hooks':
      return segments.length > 1 ? { kind: 'hook', tool, readText: false } : null;
    case 'plugins':
      return segments.length === 2 && extensionOf(base) === '.json'
        ? { kind: 'plugin', tool, readText: false }
        : null;
    default:
      break;
  }
  if (segments.length === 1) {
    if (relative === 'hooks.json') {
      return { kind: 'hook', tool, readText: false };
    }
    if (relative === 'mcp.json') {
      return { kind: 'mcp-server', tool, readText: false };
    }
    if (relative === 'CLAUDE.md' || relative === 'AGENTS.md' || relative === 'GEMINI.md') {
      return { kind: 'guidance', tool, readText: true };
    }
    if (/^settings(\.local)?\.json$/.test(relative) || relative === 'config.toml') {
      return { kind: 'settings', tool, readText: false };
    }
  }
  return null;
}

function classifyNestedGuidance(base: string): Classification | null {
  if (base === 'AGENTS.md') {
    return { kind: 'guidance', tool: 'other', readText: true };
  }
  if (base === 'CLAUDE.md') {
    return { kind: 'guidance', tool: 'claude-code', readText: true };
  }
  return null;
}

function classifyRepoFile(relativeToCheckout: string): Classification | null {
  const segments = relativeToCheckout.split('/');
  const base = segments[segments.length - 1] ?? '';
  const top = segments[0] ?? '';
  if (segments.length > 1 && (top === '.cursor' || top === '.claude')) {
    const tool: EcosystemTool = top === '.cursor' ? 'cursor' : 'claude-code';
    return classifyAgentTree(tool, segments.slice(1).join('/'));
  }
  return classifyNestedGuidance(base);
}

function isoDate(mtimeMs: number): string {
  return new Date(mtimeMs).toISOString().slice(0, 10);
}

function toErrorReason(cause: unknown): string {
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' ? code : 'unreadable';
}

async function readBounded(
  absolute: string,
): Promise<{ readonly sha256: string; readonly head: Buffer; readonly bytes: number }> {
  const handle = await open(absolute, fsConstants.O_RDONLY);
  try {
    const hash = createHash('sha256');
    const kept: Buffer[] = [];
    let keptBytes = 0;
    let total = 0;
    const chunk = Buffer.alloc(READ_CHUNK_BYTES);
    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, READ_CHUNK_BYTES, null);
      if (bytesRead === 0) {
        break;
      }
      const slice = chunk.subarray(0, bytesRead);
      hash.update(slice);
      total += bytesRead;
      if (keptBytes < SCAN_MAX_FILE_BYTES) {
        const take = Math.min(bytesRead, SCAN_MAX_FILE_BYTES - keptBytes);
        kept.push(Buffer.from(slice.subarray(0, take)));
        keptBytes += take;
      }
    }
    return { sha256: hash.digest('hex'), head: Buffer.concat(kept), bytes: total };
  } finally {
    await handle.close();
  }
}

function parseAlwaysApply(text: string): boolean | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (match === null) {
    return undefined;
  }
  const line = /^alwaysApply:\s*(true|false)\s*$/m.exec(match[1] ?? '');
  if (line === null) {
    return undefined;
  }
  return line[1] === 'true';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function urlHasCredentials(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.username !== '' || url.password !== '' || url.search !== '';
  } catch {
    return true;
  }
}

function summariseServer(
  configPath: string,
  name: string,
  raw: unknown,
): Omit<McpServerSummary, 'toolCount' | 'writeToolNames'> {
  if (!isRecord(raw)) {
    return {
      configPath,
      name,
      transport: 'unknown',
      authMethods: ['none'],
      envNames: [],
      headerNames: [],
    };
  }
  const envNames = isRecord(raw.env) ? Object.keys(raw.env).sort() : [];
  const headerNames = isRecord(raw.headers) ? Object.keys(raw.headers).sort() : [];
  const transport: McpServerSummary['transport'] =
    typeof raw.command === 'string' ? 'command' : typeof raw.url === 'string' ? 'url' : 'unknown';
  const authMethods: McpAuthMethod[] = [];
  if (envNames.length > 0) {
    authMethods.push('env');
  }
  if (headerNames.length > 0) {
    authMethods.push('header');
  }
  if (typeof raw.url === 'string' && urlHasCredentials(raw.url)) {
    authMethods.push('url_credentials');
  }
  if (authMethods.length === 0) {
    authMethods.push('none');
  }
  return { configPath, name, transport, authMethods, envNames, headerNames };
}

function tokenFields(
  kind: EcosystemItemKind,
  text: string,
  alwaysApply: boolean | undefined,
): { readonly alwaysOnTokens: number; readonly onDemandTokens: number } {
  const tokens = estimateTokens(text);
  if (kind === 'guidance' || (kind === 'rule' && alwaysApply !== false)) {
    return { alwaysOnTokens: tokens, onDemandTokens: 0 };
  }
  if (kind === 'rule' || kind === 'skill' || kind === 'agent' || kind === 'command') {
    return { alwaysOnTokens: 0, onDemandTokens: tokens };
  }
  return { alwaysOnTokens: 0, onDemandTokens: 0 };
}

/** Scans Cursor, Claude Code, Codex, Gemini and repository agent configuration without writing. */
export class FsEcosystemScanner implements EcosystemScanner {
  readonly #deps: FsEcosystemScannerDeps;

  constructor(deps: FsEcosystemScannerDeps) {
    this.#deps = deps;
  }

  async scan(): Promise<Result<readonly EcosystemScanItem[]>> {
    const report = await this.scanReport();
    if (!report.ok) {
      return report;
    }
    return ok(report.value.items);
  }

  /** Full scan result: items, unreadable paths and MCP server summaries (names only). */
  async scanReport(): Promise<Result<EcosystemScanReport>> {
    const state: ScanState = { files: 0, walked: [], errors: [] };
    const homeDir = this.#deps.homeDir;
    const homeRoots: readonly [string, EcosystemTool][] = [
      ['.cursor', 'cursor'],
      ['.claude', 'claude-code'],
      ['.codex', 'codex'],
      ['.gemini', 'gemini'],
    ];
    for (const [dirName, tool] of homeRoots) {
      const root = path.join(homeDir, dirName);
      if (!(await isDirectory(root))) {
        continue;
      }
      await this.#walkHome(root, root, '', tool, state, 0);
    }
    for (const codeRoot of this.#deps.codeRoots) {
      if (!(await isDirectory(codeRoot))) {
        continue;
      }
      await this.#walkRepo(codeRoot, codeRoot, codeRoot, hasGitDirectoryMarker(codeRoot), state, 0);
    }

    const trackedByCheckout = await this.#trackedFiles(state.walked);
    const items: EcosystemScanItem[] = [];
    const servers: McpServerSummary[] = [];
    for (const file of state.walked) {
      const built = await this.#buildItems(file, trackedByCheckout, state.errors);
      items.push(...built.items);
      servers.push(...built.servers);
    }
    items.sort((left, right) =>
      left.entry.path < right.entry.path ? -1 : left.entry.path > right.entry.path ? 1 : 0,
    );
    state.errors.sort((left, right) =>
      left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
    );
    return ok({ items, errors: state.errors, mcpServers: servers });
  }

  display(absolute: string): string {
    const relative = path.relative(this.#deps.homeDir, absolute);
    if (relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)) {
      return `${TILDE}/${relative.split(path.sep).join('/')}`;
    }
    return absolute;
  }

  async #walkHome(
    root: string,
    dir: string,
    relative: string,
    tool: EcosystemTool,
    state: ScanState,
    depth: number,
  ): Promise<void> {
    if (depth > SCAN_MAX_DEPTH) {
      return;
    }
    const entries = await this.#listDirectory(dir, state);
    for (const entry of entries) {
      if (state.files >= SCAN_MAX_FILES) {
        return;
      }
      if (entry.isDirectory() && SKIPPED_DIRECTORIES.has(entry.name)) {
        continue;
      }
      const rel = relative === '' ? entry.name : `${relative}/${entry.name}`;
      const absolute = path.join(dir, entry.name);
      const resolved = await this.#resolveEntry(root, absolute, rel, entry.isSymbolicLink());
      if (resolved === null) {
        continue;
      }
      if (resolved.directory) {
        await this.#walkHome(root, absolute, rel, tool, state, depth + 1);
        continue;
      }
      state.files += 1;
      const classification = classifyAgentTree(tool, rel);
      if (classification === null) {
        continue;
      }
      state.walked.push({
        absolute: resolved.target,
        display: this.display(absolute),
        scope: 'global',
        classification,
        checkoutRoot: null,
        relativeToCheckout: rel,
      });
    }
  }

  async #walkRepo(
    codeRoot: string,
    dir: string,
    checkoutRoot: string,
    checkoutIsRepo: boolean,
    state: ScanState,
    depth: number,
  ): Promise<void> {
    if (depth > SCAN_MAX_DEPTH) {
      return;
    }
    const entries = await this.#listDirectory(dir, state);
    for (const entry of entries) {
      if (state.files >= SCAN_MAX_FILES) {
        return;
      }
      if (entry.isDirectory() && SKIPPED_DIRECTORIES.has(entry.name)) {
        continue;
      }
      const absolute = path.join(dir, entry.name);
      const rel = path.relative(codeRoot, absolute).split(path.sep).join('/');
      const resolved = await this.#resolveEntry(codeRoot, absolute, rel, entry.isSymbolicLink());
      if (resolved === null) {
        continue;
      }
      if (resolved.directory) {
        const nestedIsRepo = hasGitDirectoryMarker(absolute);
        await this.#walkRepo(
          codeRoot,
          absolute,
          nestedIsRepo ? absolute : checkoutRoot,
          nestedIsRepo ? true : checkoutIsRepo,
          state,
          depth + 1,
        );
        continue;
      }
      state.files += 1;
      const relativeToCheckout = path.relative(checkoutRoot, absolute).split(path.sep).join('/');
      const classification = classifyRepoFile(relativeToCheckout);
      if (classification === null) {
        continue;
      }
      state.walked.push({
        absolute: resolved.target,
        display: this.display(absolute),
        scope: 'repo',
        classification,
        checkoutRoot: checkoutIsRepo ? checkoutRoot : null,
        relativeToCheckout,
      });
    }
  }

  async #listDirectory(dir: string, state: ScanState) {
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      return entries.sort((left, right) =>
        left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
      );
    } catch (cause) {
      state.errors.push({ path: this.display(dir), status: 'error', reason: toErrorReason(cause) });
      return [];
    }
  }

  async #resolveEntry(
    root: string,
    absolute: string,
    relative: string,
    symlink: boolean,
  ): Promise<{ readonly directory: boolean; readonly target: string } | null> {
    if (!symlink) {
      try {
        const info = await lstat(absolute);
        if (info.isDirectory()) {
          return { directory: true, target: absolute };
        }
        return info.isFile() ? { directory: false, target: absolute } : null;
      } catch {
        return { directory: false, target: absolute };
      }
    }
    const inside = await resolveInside(root, relative);
    if (!inside.ok) {
      this.#deps.logger.warn('ecosystem scan skipped a link that leaves the scanned root', {
        path: this.display(absolute),
      });
      return null;
    }
    try {
      const info = await stat(inside.value);
      if (info.isDirectory()) {
        return null;
      }
      return info.isFile() ? { directory: false, target: inside.value } : null;
    } catch {
      return null;
    }
  }

  async #trackedFiles(
    files: readonly WalkedFile[],
  ): Promise<ReadonlyMap<string, ReadonlySet<string>>> {
    const runner = this.#deps.runProcess ?? defaultRunProcess;
    const checkouts = new Set<string>();
    for (const file of files) {
      if (file.checkoutRoot !== null) {
        checkouts.add(file.checkoutRoot);
      }
    }
    const tracked = new Map<string, ReadonlySet<string>>();
    for (const checkout of [...checkouts].sort()) {
      const result = await runner({
        command: 'git',
        args: ['-C', checkout, 'ls-files', '-z'],
        cwd: checkout,
        timeoutMs: GIT_LIST_TIMEOUT_MS,
      });
      if (!result.ok || result.value.exitCode !== 0) {
        this.#deps.logger.warn('ecosystem scan could not list tracked files', {
          path: this.display(checkout),
        });
        tracked.set(checkout, new Set());
        continue;
      }
      tracked.set(
        checkout,
        new Set(result.value.stdout.split('\0').filter((entry) => entry.length > 0)),
      );
    }
    return tracked;
  }

  async #buildItems(
    file: WalkedFile,
    tracked: ReadonlyMap<string, ReadonlySet<string>>,
    errors: EcosystemScanError[],
  ): Promise<{ items: EcosystemScanItem[]; servers: McpServerSummary[] }> {
    let info;
    let content;
    try {
      info = await stat(file.absolute);
      content = await readBounded(file.absolute);
    } catch (cause) {
      errors.push({ path: file.display, status: 'error', reason: toErrorReason(cause) });
      return { items: [], servers: [] };
    }
    const trackedInGit =
      file.checkoutRoot !== null &&
      (tracked.get(file.checkoutRoot)?.has(file.relativeToCheckout) ?? false);
    const owner: EcosystemOwner = trackedInGit ? 'repo' : 'me';
    const base = {
      tool: file.classification.tool,
      scope: file.scope,
      owner,
      lastModified: isoDate(info.mtimeMs),
    };
    if (file.classification.kind === 'mcp-server') {
      return this.#buildMcpItems(file, content, base, trackedInGit);
    }
    const kind = file.classification.kind;
    const text = file.classification.readText ? content.head.toString('utf8') : null;
    const alwaysApply = text === null ? undefined : parseAlwaysApply(text);
    const entry = {
      path: file.display,
      kind,
      ...base,
      bytes: content.bytes,
      ...tokenFields(kind, text ?? '', alwaysApply),
      duplicateGroup: null,
      mcpWriteTools: null,
      decision: null,
    } satisfies EcosystemManifestEntry;
    const shared = {
      contentHash: content.sha256,
      trackedInGit,
      lastUsedAt: null,
      ...(alwaysApply === undefined ? {} : { alwaysApply }),
    };
    if (text === null) {
      return {
        items: [{ ...shared, entry: entry as EcosystemManifestEntry & { kind: 'settings' } }],
        servers: [],
      };
    }
    return {
      items: [
        {
          ...shared,
          entry: entry as EcosystemManifestEntry & { kind: 'guidance' },
          content: text,
        },
      ],
      servers: [],
    };
  }

  async #buildMcpItems(
    file: WalkedFile,
    content: { readonly head: Buffer; readonly bytes: number },
    base: Pick<EcosystemManifestEntry, 'tool' | 'scope' | 'owner' | 'lastModified'>,
    trackedInGit: boolean,
  ): Promise<{ items: EcosystemScanItem[]; servers: McpServerSummary[] }> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(content.head.toString('utf8')) as unknown;
    } catch {
      this.#deps.logger.warn('ecosystem scan found an MCP configuration that is not valid JSON', {
        path: file.display,
      });
      return { items: [], servers: [] };
    }
    const serverMap = isRecord(parsed) && isRecord(parsed.mcpServers) ? parsed.mcpServers : {};
    const items: EcosystemScanItem[] = [];
    const servers: McpServerSummary[] = [];
    for (const name of Object.keys(serverMap).sort()) {
      const summary = summariseServer(file.display, name, serverMap[name]);
      let tools: readonly McpToolListing[] | null = null;
      if (this.#deps.toolLister !== undefined) {
        const listed = await this.#deps.toolLister.listTools(name);
        tools = listed.ok ? listed.value : null;
      }
      const writeToolNames =
        tools === null
          ? null
          : tools
              .filter((tool) => tool.capability !== 'read')
              .map((tool) => tool.name)
              .sort();
      servers.push({
        ...summary,
        toolCount: tools === null ? null : tools.length,
        writeToolNames,
      });
      const descriptor = JSON.stringify({
        name,
        transport: summary.transport,
        auth: summary.authMethods,
        env: summary.envNames,
        headers: summary.headerNames,
      });
      items.push({
        entry: {
          path: `${file.display}#${name}`,
          kind: 'mcp-server',
          ...base,
          bytes: Buffer.byteLength(descriptor, 'utf8'),
          alwaysOnTokens: 0,
          onDemandTokens: 0,
          duplicateGroup: null,
          mcpWriteTools: writeToolNames,
          decision: null,
        },
        contentHash: sha256Hex(descriptor),
        trackedInGit,
        lastUsedAt: null,
        ...(tools === null
          ? {}
          : {
              mcpTools: tools.map((tool) => ({ name: tool.name, capability: tool.capability })),
            }),
      });
    }
    return { items, servers };
  }
}

async function isDirectory(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isDirectory();
  } catch {
    return false;
  }
}

function hasGitDirectoryMarker(dir: string): boolean {
  return existsSync(path.join(dir, '.git'));
}
