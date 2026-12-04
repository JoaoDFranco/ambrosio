// SPDX-License-Identifier: Apache-2.0
// Document converters for ingestion plus the converted-Markdown store and source file eraser.
// Conversion never fetches a remote resource and never returns empty text for an unsupported type.

import { mkdir, mkdtemp, rm, stat, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type {
  ConvertedMarkdownStore,
  DocumentConverter,
  SourceFileEraser,
} from '@ambrosio/app-knowledge';
import type { StructureCounts } from '@ambrosio/domain-knowledge';
import { appError, err, ok, sha256Hex, type Result } from '@ambrosio/kernel';
import { HOME_DIR_MODE, HOME_FILE_MODE } from '@ambrosio/schemas';
import TurndownService from 'turndown';

import { buildMinimalEnv } from '../system/env.js';
import { runProcess } from '../system/process.js';

import { writeFileAtomic } from './atomic.js';

export type ConverterConfig = {
  readonly markItDownPath?: string;
  readonly doclingPath?: string;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  /** Supplied at composition time so the adapter never imports domain conversion rules. */
  readonly countStructure: (text: string, kind: 'raw' | 'markdown') => StructureCounts;
};

type InputKind = 'markdown' | 'html' | 'text' | 'pdf' | 'docx';

const DOCX_MEDIA_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const SOURCES_DIR = 'sources';

const BLOCKED_ELEMENTS = ['script', 'style', 'iframe', 'object', 'embed'] as const;

function classify(mediaType: string): InputKind | null {
  const base = (mediaType.split(';')[0] ?? '').trim().toLowerCase();
  switch (base) {
    case 'text/markdown':
    case 'text/x-markdown':
      return 'markdown';
    case 'text/html':
    case 'application/xhtml+xml':
      return 'html';
    case 'text/plain':
    case 'text/vtt':
    case 'text/srt':
    case 'application/x-subrip':
      return 'text';
    case 'application/pdf':
      return 'pdf';
    case DOCX_MEDIA_TYPE:
      return 'docx';
    default:
      return null;
  }
}

function decodeUtf8(bytes: Uint8Array): Result<string> {
  try {
    return ok(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (cause) {
    return err(appError('validation_failed', 'Source is not valid UTF-8 text', undefined, cause));
  }
}

function normaliseNewlines(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

/** Removes active content and event-handler attributes from HTML before it is converted. */
function sanitiseHtml(html: string): string {
  let cleaned = html.replace(/<!--[\s\S]*?(?:-->|$)/g, '');
  for (const element of BLOCKED_ELEMENTS) {
    const block = new RegExp(`<${element}\\b[\\s\\S]*?(?:<\\/${element}\\s*>|$)`, 'gi');
    cleaned = cleaned.replace(block, '');
    cleaned = cleaned.replace(new RegExp(`<\\/?${element}\\b[^>]*>`, 'gi'), '');
  }
  return cleaned.replace(/[\s/]on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
}

function htmlToMarkdown(html: string): string {
  const service = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });
  service.remove([...BLOCKED_ELEMENTS]);
  return normaliseNewlines(service.turndown(sanitiseHtml(html)));
}

async function isUsableExecutable(candidate: string | undefined): Promise<string | null> {
  if (candidate === undefined || !path.isAbsolute(candidate)) {
    return null;
  }
  try {
    const info = await stat(candidate);
    return info.isFile() ? candidate : null;
  } catch {
    return null;
  }
}

/** Converts Markdown, HTML, text and subtitle files in-process; PDF and DOCX through a configured CLI. */
export class LocalDocumentConverter implements DocumentConverter {
  readonly #config: ConverterConfig;

  constructor(config: ConverterConfig) {
    this.#config = config;
  }

  async convert(input: {
    readonly bytes: Uint8Array;
    readonly mediaType: string;
  }): Promise<Result<{ readonly markdown: string; readonly rawStructure: StructureCounts }>> {
    const kind = classify(input.mediaType);
    if (kind === null) {
      return err(appError('unsupported', 'No converter handles this media type'));
    }
    if (kind === 'pdf' || kind === 'docx') {
      return this.#convertWithCli(input.bytes, kind);
    }
    const decoded = decodeUtf8(input.bytes);
    if (!decoded.ok) {
      return decoded;
    }
    const markdown =
      kind === 'html' ? htmlToMarkdown(decoded.value) : normaliseNewlines(decoded.value);
    return this.#finish(
      markdown,
      this.#config.countStructure(decoded.value, kind === 'markdown' ? 'markdown' : 'raw'),
    );
  }

  #finish(
    markdown: string,
    rawStructure: StructureCounts,
  ): Result<{ readonly markdown: string; readonly rawStructure: StructureCounts }> {
    if (Buffer.byteLength(markdown, 'utf8') > this.#config.maxOutputBytes) {
      return err(appError('validation_failed', 'Converted Markdown exceeds the output limit'));
    }
    return ok({ markdown, rawStructure });
  }

  async #convertWithCli(
    bytes: Uint8Array,
    kind: 'pdf' | 'docx',
  ): Promise<Result<{ readonly markdown: string; readonly rawStructure: StructureCounts }>> {
    const command =
      (await isUsableExecutable(this.#config.markItDownPath)) ??
      (await isUsableExecutable(this.#config.doclingPath));
    if (command === null) {
      return err(appError('unsupported', `No converter is configured for ${kind} sources`));
    }
    const env = buildMinimalEnv();
    if (!env.ok) {
      return env;
    }
    let workDir: string | undefined;
    try {
      workDir = await mkdtemp(path.join(os.tmpdir(), 'ambrosio-convert-'));
      const inputPath = path.join(workDir, `input.${kind}`);
      await writeFile(inputPath, bytes, { mode: HOME_FILE_MODE });
      const ran = await runProcess({
        command,
        args: [inputPath],
        cwd: workDir,
        timeoutMs: this.#config.timeoutMs,
        maxOutputBytes: this.#config.maxOutputBytes,
        env: env.value,
      });
      if (!ran.ok) {
        return ran;
      }
      if (ran.value.exitCode !== 0) {
        return err(appError('external_failed', 'Converter exited with a non-zero status'));
      }
      const markdown = normaliseNewlines(ran.value.stdout);
      if (markdown.trim().length === 0) {
        return err(appError('external_failed', 'Converter produced no text'));
      }
      return this.#finish(markdown, this.#config.countStructure(markdown, 'markdown'));
    } catch (cause) {
      return err(appError('unavailable', 'Could not run the converter', undefined, cause));
    } finally {
      if (workDir !== undefined) {
        await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }
}

function validateSourceId(sourceId: string): Result<string> {
  if (!UUID_PATTERN.test(sourceId)) {
    return err(appError('validation_failed', 'Source id must be a lower-case UUID'));
  }
  return ok(sourceId);
}

function sourcesDirOf(workspaceRoot: string): string {
  return path.join(workspaceRoot, SOURCES_DIR);
}

function errorCode(cause: unknown): string | undefined {
  if (typeof cause === 'object' && cause !== null && 'code' in cause) {
    const code = (cause as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

/** Keeps converted Markdown as `<workspace root>/sources/<source id>.md` with owner-only access. */
export class FsConvertedMarkdownStore implements ConvertedMarkdownStore {
  readonly #workspaceRoot: string;

  constructor(workspaceRoot: string) {
    this.#workspaceRoot = workspaceRoot;
  }

  async put(sourceId: string, markdown: string): Promise<Result<{ sha256: string }>> {
    const id = validateSourceId(sourceId);
    if (!id.ok) {
      return id;
    }
    const dir = sourcesDirOf(this.#workspaceRoot);
    try {
      await mkdir(dir, { recursive: true, mode: HOME_DIR_MODE });
    } catch (cause) {
      return err(
        appError('unavailable', 'Could not prepare the sources directory', undefined, cause),
      );
    }
    const written = await writeFileAtomic(path.join(dir, `${id.value}.md`), markdown, {
      mode: HOME_FILE_MODE,
    });
    if (!written.ok) {
      return written;
    }
    return ok({ sha256: `sha256:${sha256Hex(markdown)}` });
  }

  async get(sourceId: string): Promise<Result<string | null>> {
    const id = validateSourceId(sourceId);
    if (!id.ok) {
      return id;
    }
    try {
      return ok(
        await readFile(path.join(sourcesDirOf(this.#workspaceRoot), `${id.value}.md`), 'utf8'),
      );
    } catch (cause) {
      if (errorCode(cause) === 'ENOENT') {
        return ok(null);
      }
      return err(appError('unavailable', 'Could not read converted Markdown', undefined, cause));
    }
  }
}

/** Deletes a source snapshot and its converted Markdown; a missing file counts as erased. */
export class FsSourceFileEraser implements SourceFileEraser {
  readonly #workspaceRoot: string;

  constructor(workspaceRoot: string) {
    this.#workspaceRoot = workspaceRoot;
  }

  async erase(sourceId: string): Promise<Result<void>> {
    const id = validateSourceId(sourceId);
    if (!id.ok) {
      return id;
    }
    const dir = sourcesDirOf(this.#workspaceRoot);
    for (const target of [path.join(dir, id.value), path.join(dir, `${id.value}.md`)]) {
      try {
        await rm(target, { recursive: true, force: true });
      } catch (cause) {
        return err(
          appError(
            'external_failed',
            'Could not remove a source file',
            { leftover: target },
            cause,
          ),
        );
      }
    }
    return ok(undefined);
  }
}
