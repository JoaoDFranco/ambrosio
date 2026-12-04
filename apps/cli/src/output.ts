// SPDX-License-Identifier: Apache-2.0
import { SECRET_PATTERNS, redactionMarker, type AppError } from '@ambrosio/kernel';

import type { ProblemDetails } from '@ambrosio/schemas';

/** Writable stream abstraction so tests can substitute buffers. */
export type OutputStream = {
  write(chunk: string): void;
};

export type CliOutput = {
  /** True when stdout is a TTY and colour is allowed; pass to `renderTable`. */
  readonly useColor: boolean;
  success(data: unknown, renderHuman: () => string): void;
  failure(error: AppError): void;
  /** Writes raw bytes for framework output (for example help text). */
  writeOut(text: string): void;
  writeErr(text: string): void;
};

export type TableColumn<T extends Record<string, unknown>> = {
  readonly header: string;
  readonly key: keyof T & string;
  readonly width?: number;
};

type CreateOutputInput = {
  readonly json: boolean;
  readonly stdout: OutputStream;
  readonly stderr: OutputStream;
  readonly isTty: boolean;
  readonly noColor: boolean;
};

const ESC = '\u001b';
const ANSI_PATTERN = new RegExp(`${ESC}\\[[0-9;]*m`, 'g');

function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, '');
}

function escapeCell(text: string): string {
  return text.replace(/\|/g, '\\|');
}

function padCell(text: string, width: number): string {
  if (text.length >= width) {
    return text;
  }
  return text + ' '.repeat(width - text.length);
}

/** Replaces known secret shapes so tokens never appear in CLI output. */
export function redactForCli(text: string): string {
  let out = text;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern.regex, redactionMarker(pattern.label));
  }
  const literalSession = 'session-token';
  out = out.split(literalSession).join(redactionMarker('session_token_path'));
  return out;
}

function redactDeep(value: unknown): unknown {
  if (typeof value === 'string') {
    return redactForCli(value);
  }
  if (Array.isArray(value)) {
    return value.map((item: unknown) => redactDeep(item));
  }
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [key, redactDeep(inner)]),
    );
  }
  return value;
}

function problemDetailsFromAppError(error: AppError): ProblemDetails {
  let details: Record<string, unknown> | undefined;
  if (error.details !== undefined) {
    const entries = Object.entries(error.details)
      .filter(([key]) => key !== 'cause')
      .map(([key, value]): [string, unknown] => [key, redactDeep(value)]);
    details = entries.length > 0 ? Object.fromEntries(entries) : undefined;
  }
  const statusFromDetails = details?.['status'];
  const status =
    typeof statusFromDetails === 'number' &&
    Number.isInteger(statusFromDetails) &&
    statusFromDetails >= 400 &&
    statusFromDetails <= 599
      ? statusFromDetails
      : 400;
  return {
    type: 'about:blank',
    title: error.message,
    status,
    detail: error.message,
    code: error.code,
    ...(details === undefined ? {} : { details }),
  };
}

export function createOutput(input: CreateOutputInput): CliOutput {
  return {
    useColor: input.isTty && !input.noColor,
    success(data: unknown, renderHuman: () => string): void {
      if (input.json) {
        input.stdout.write(`${JSON.stringify(data ?? null)}\n`);
        return;
      }
      input.stdout.write(`${renderHuman()}\n`);
    },
    failure(error: AppError): void {
      const safeMessage = redactForCli(error.message);
      if (input.json) {
        const payload = problemDetailsFromAppError({ ...error, message: safeMessage });
        input.stderr.write(`${JSON.stringify(payload)}\n`);
        return;
      }
      input.stderr.write(`error[${error.code}]: ${safeMessage}\n`);
      const hintRaw = error.details?.['hint'];
      if (typeof hintRaw === 'string' && hintRaw.length > 0) {
        input.stderr.write(`hint: ${redactForCli(hintRaw)}\n`);
      }
    },
    writeOut(text: string): void {
      input.stdout.write(text);
    },
    writeErr(text: string): void {
      input.stderr.write(text);
    },
  };
}

/**
 * Renders a plain-text table. Headers are bold only when `useColor` is set, which callers take
 * from `CliOutput.useColor`; without options the table carries no ANSI escapes.
 */
export function renderTable<T extends Record<string, unknown>>(
  rows: readonly T[],
  columns: readonly TableColumn<T>[],
  options: { readonly useColor: boolean } = { useColor: false },
): string {
  const headerStyle = (text: string): string =>
    options.useColor ? `${ESC}[1m${text}${ESC}[0m` : text;

  const widths: number[] = columns.map((col) => {
    const headerLen = escapeCell(stripAnsi(col.header)).length;
    const dataMax = rows.reduce((max, row) => {
      const cell = String(row[col.key] ?? '');
      return Math.max(max, escapeCell(stripAnsi(cell)).length);
    }, 0);
    const w = col.width ?? Math.max(headerLen, dataMax);
    return Math.max(w, 1);
  });

  const headerLine = columns
    .map((col, i) => {
      const w = widths[i] ?? 1;
      return headerStyle(padCell(escapeCell(stripAnsi(col.header)), w));
    })
    .join(' | ');
  const sep = columns.map((_, i) => '-'.repeat(widths[i] ?? 1)).join('-+-');
  const body = rows
    .map((row) =>
      columns
        .map((col, i) => {
          const w = widths[i] ?? 1;
          return padCell(escapeCell(stripAnsi(String(row[col.key] ?? ''))), w);
        })
        .join(' | '),
    )
    .join('\n');

  if (body.length === 0) {
    return `${headerLine}\n${sep}`;
  }
  return `${headerLine}\n${sep}\n${body}`;
}
