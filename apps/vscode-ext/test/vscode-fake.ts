// SPDX-License-Identifier: Apache-2.0
/** Minimal in-memory stand-in for the editor API, aliased as `vscode` in tests. */

export class Uri {
  readonly scheme: string;
  readonly fsPath: string;

  private constructor(scheme: string, fsPath: string) {
    this.scheme = scheme;
    this.fsPath = fsPath;
  }

  static file(path: string): Uri {
    return new Uri('file', path);
  }

  static parse(value: string): Uri {
    const url = new URL(value);
    return new Uri(url.protocol.replace(':', ''), value);
  }

  toString(): string {
    return this.scheme === 'file' ? `file://${this.fsPath}` : this.fsPath;
  }
}

export class Position {
  readonly line: number;
  readonly character: number;

  constructor(line: number, character: number) {
    this.line = line;
    this.character = character;
  }
}

export class Range {
  readonly start: Position;
  readonly end: Position;

  constructor(startLine: number, startCharacter: number, endLine: number, endCharacter: number) {
    this.start = new Position(startLine, startCharacter);
    this.end = new Position(endLine, endCharacter);
  }
}

export class ThemeColor {
  readonly id: string;

  constructor(id: string) {
    this.id = id;
  }
}

export class MarkdownString {
  isTrusted: boolean | { readonly enabledCommands: readonly string[] } | undefined;

  readonly value: string;

  constructor(value: string) {
    this.value = value;
  }
}

export class Hover {
  readonly contents: MarkdownString;

  constructor(contents: MarkdownString) {
    this.contents = contents;
  }
}

export const OverviewRulerLane = { Left: 1, Center: 2, Right: 4, Full: 7 } as const;

export const ConfigurationTarget = { Global: 1, Workspace: 2, WorkspaceFolder: 3 } as const;

type Disposable = { dispose: () => void };

export type FakeDocument = {
  readonly uri: Uri;
  getText: () => string;
  offsetAt: (position: Position) => number;
  positionAt: (offset: number) => Position;
  getWordRangeAtPosition: (position: Position) => Range | undefined;
};

export type FakeRepository = {
  readonly rootUri: Uri;
  hashObject: (data: string) => Promise<string>;
  diffWithHEAD: (path: string) => Promise<string>;
};

export type HoverProviderLike = {
  provideHover: (document: FakeDocument, position: Position) => Promise<Hover | undefined>;
};

export const fake = {
  commands: new Map<string, (...args: unknown[]) => unknown>(),
  executedCommands: [] as string[],
  hoverProviders: [] as HoverProviderLike[],
  textDocuments: [] as FakeDocument[],
  repositories: [] as FakeRepository[],
  inputs: [] as Array<string | undefined>,
  config: new Map<string, unknown>(),
  messages: { info: [] as string[], error: [] as string[] },
  openedExternal: [] as string[],
  decorations: [] as unknown[],
  activeTextEditor: undefined as
    | { document: FakeDocument; setDecorations: (type: unknown, ranges: unknown[]) => void }
    | undefined,
  reset(): void {
    this.commands.clear();
    this.executedCommands.length = 0;
    this.hoverProviders.length = 0;
    this.textDocuments.length = 0;
    this.repositories.length = 0;
    this.inputs.length = 0;
    this.config.clear();
    this.messages.info.length = 0;
    this.messages.error.length = 0;
    this.openedExternal.length = 0;
    this.decorations.length = 0;
    this.activeTextEditor = undefined;
  },
};

const noopDisposable: Disposable = { dispose: (): void => undefined };

export const commands = {
  registerCommand(id: string, handler: (...args: unknown[]) => unknown): Disposable {
    fake.commands.set(id, handler);
    return noopDisposable;
  },
  executeCommand(id: string, ...args: unknown[]): Promise<unknown> {
    fake.executedCommands.push(id);
    return Promise.resolve(fake.commands.get(id)?.(...args));
  },
};

export const languages = {
  registerHoverProvider(_selector: unknown, provider: HoverProviderLike): Disposable {
    fake.hoverProviders.push(provider);
    return noopDisposable;
  },
};

export const window = {
  createTextEditorDecorationType(): Disposable {
    return noopDisposable;
  },
  get activeTextEditor(): typeof fake.activeTextEditor {
    return fake.activeTextEditor;
  },
  onDidChangeActiveTextEditor(): Disposable {
    return noopDisposable;
  },
  showInputBox(): Promise<string | undefined> {
    return Promise.resolve(fake.inputs.shift());
  },
  showQuickPick(items: readonly string[]): Promise<string | undefined> {
    return Promise.resolve(items[0]);
  },
  showInformationMessage(message: string): Promise<undefined> {
    fake.messages.info.push(message);
    return Promise.resolve(undefined);
  },
  showErrorMessage(message: string): Promise<undefined> {
    fake.messages.error.push(message);
    return Promise.resolve(undefined);
  },
};

export const workspace = {
  get textDocuments(): readonly FakeDocument[] {
    return fake.textDocuments;
  },
  getConfiguration(): {
    get: <T>(key: string) => T | undefined;
    update: (key: string, value: unknown) => Promise<void>;
  } {
    return {
      get: <T>(key: string): T | undefined => fake.config.get(key) as T | undefined,
      update: (key: string, value: unknown): Promise<void> => {
        fake.config.set(key, value);
        return Promise.resolve();
      },
    };
  },
  onDidSaveTextDocument(): Disposable {
    return noopDisposable;
  },
};

export const extensions = {
  getExtension(id: string): { isActive: boolean; exports: unknown } | undefined {
    if (id !== 'vscode.git') {
      return undefined;
    }
    return { isActive: true, exports: { getAPI: () => ({ repositories: fake.repositories }) } };
  },
};

export const env = {
  openExternal(uri: Uri): Promise<boolean> {
    fake.openedExternal.push(uri.fsPath);
    return Promise.resolve(true);
  },
};

export function createFakeDocument(path: string, text: string): FakeDocument {
  const lineStarts = [0];
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '\n') {
      lineStarts.push(index + 1);
    }
  }
  const offsetAt = (position: Position): number =>
    (lineStarts[position.line] ?? 0) + position.character;
  const positionAt = (offset: number): Position => {
    let line = 0;
    while (line + 1 < lineStarts.length && (lineStarts[line + 1] ?? Infinity) <= offset) {
      line += 1;
    }
    return new Position(line, offset - (lineStarts[line] ?? 0));
  };
  return {
    uri: Uri.file(path),
    getText: () => text,
    offsetAt,
    positionAt,
    getWordRangeAtPosition: (position) => {
      const offset = offsetAt(position);
      let start = offset;
      let end = offset;
      while (start > 0 && /\w/.test(text[start - 1] ?? '')) {
        start -= 1;
      }
      while (end < text.length && /\w/.test(text[end] ?? '')) {
        end += 1;
      }
      if (start === end) {
        return undefined;
      }
      const from = positionAt(start);
      const to = positionAt(end);
      return new Range(from.line, from.character, to.line, to.character);
    },
  };
}
