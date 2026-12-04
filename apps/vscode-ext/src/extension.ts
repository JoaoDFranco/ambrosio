// SPDX-License-Identifier: Apache-2.0
/** VS Code entry point: wires the pure hover and gutter logic to the editor API. */

import { appError, err } from '@ambrosio/kernel';
import {
  AMBROSIO_HOME_DEFAULT,
  HOME_CONFIG_DEFAULTS,
  HOVER_QUESTION_MAX_LENGTH,
} from '@ambrosio/schemas';
import * as vscode from 'vscode';

import {
  createAmbrosioClient,
  createHoverService,
  HOVER_COMMANDS,
  HoverCache,
  parseLoopbackServerUrl,
  parseUnifiedDiffHunks,
  type AmbrosioClient,
  type ChangedHunk,
  type EditorHost,
  type HoverTab,
  type HoverTarget,
} from './hover-and-gutter-provider';

const TOKEN_SECRET_PREFIX = 'ambrosio.sessionToken';

/** Secret-storage key holding the session token of one workspace. */
export function tokenSecretKey(workspace: string): string {
  return `${TOKEN_SECRET_PREFIX}.${workspace}`;
}

const DEFAULT_SERVER_URL = 'http://127.0.0.1:3000';
const NOT_CONNECTED = 'Run "Ambrosio: Connect to local server" first.';

type GitRepository = {
  readonly rootUri: vscode.Uri;
  readonly hashObject: (data: string) => Promise<string>;
  readonly diffWithHEAD: (path: string) => Promise<string>;
};

type GitApi = { readonly repositories: readonly GitRepository[] };

type GitExtensionExports = { readonly getAPI: (version: 1) => GitApi };

type FollowUpArgument = { readonly cardId: string };

type LockArgument = { readonly cardId: string; readonly payloadHash: string };

function isFollowUpArgument(value: unknown): value is FollowUpArgument {
  return (
    typeof value === 'object' && value !== null && typeof Reflect.get(value, 'cardId') === 'string'
  );
}

function isLockArgument(value: unknown): value is LockArgument {
  return isFollowUpArgument(value) && typeof Reflect.get(value, 'payloadHash') === 'string';
}

function readSettings(): { readonly serverUrl: string; readonly workspace: string } {
  const config = vscode.workspace.getConfiguration('ambrosio');
  return {
    serverUrl: config.get<string>('serverUrl') ?? DEFAULT_SERVER_URL,
    workspace: config.get<string>('workspace') ?? '',
  };
}

function workspaceOf(settings: { readonly workspace: string }): string {
  return settings.workspace === '' ? HOME_CONFIG_DEFAULTS.workspace : settings.workspace;
}

function gitApi(): GitApi | undefined {
  const extension = vscode.extensions.getExtension<GitExtensionExports>('vscode.git');
  return extension?.isActive === true ? extension.exports.getAPI(1) : undefined;
}

function repositoryFor(uri: vscode.Uri): GitRepository | undefined {
  const root = (repository: GitRepository): string => repository.rootUri.fsPath;
  return gitApi()
    ?.repositories.filter((repository) => uri.fsPath.startsWith(root(repository)))
    .sort((left, right) => root(right).length - root(left).length)[0];
}

function relativeFilePath(repository: GitRepository, uri: vscode.Uri): string {
  return uri.fsPath
    .slice(repository.rootUri.fsPath.length)
    .replace(/^[\\/]+/, '')
    .replace(/\\/g, '/');
}

function repoSlugOf(repository: GitRepository): string {
  const segments = repository.rootUri.fsPath.split(/[\\/]/).filter((segment) => segment !== '');
  return segments.at(-1) ?? 'repository';
}

function createEditorHost(): EditorHost {
  const documentFor = (key: string): vscode.TextDocument | undefined =>
    vscode.workspace.textDocuments.find((document) => document.uri.toString() === key);

  return {
    locate: async (key, offset): Promise<HoverTarget | undefined> => {
      const document = documentFor(key);
      if (document === undefined) {
        return undefined;
      }
      const repository = repositoryFor(document.uri);
      if (repository === undefined) {
        return undefined;
      }
      const position = document.positionAt(offset);
      const word = document.getWordRangeAtPosition(position);
      if (word === undefined) {
        return undefined;
      }
      const text = document.getText();
      const startOffset = document.offsetAt(word.start);
      const endOffset = document.offsetAt(word.end);
      return {
        repoSlug: repoSlugOf(repository),
        filePath: relativeFilePath(repository, document.uri),
        blobSha: await repository.hashObject(text),
        line: position.line,
        character: position.character,
        startByte: Buffer.byteLength(text.slice(0, startOffset), 'utf8'),
        endByte: Buffer.byteLength(text.slice(0, endOffset), 'utf8'),
      };
    },
    changedHunks: async (key): Promise<readonly ChangedHunk[]> => {
      const document = documentFor(key);
      const repository = document === undefined ? undefined : repositoryFor(document.uri);
      if (document === undefined || repository === undefined) {
        return [];
      }
      const diff = await repository.diffWithHEAD(document.uri.fsPath);
      return parseUnifiedDiffHunks(diff);
    },
  };
}

export function activate(context: vscode.ExtensionContext): void {
  let tab: HoverTab = 'what';
  const host = createEditorHost();

  const createClient = (): AmbrosioClient | undefined => {
    const settings = readSettings();
    const url = parseLoopbackServerUrl(settings.serverUrl);
    if (!url.ok) {
      return undefined;
    }
    return createAmbrosioClient({
      baseUrl: url.value,
      workspace: workspaceOf(settings),
      getToken: async () => context.secrets.get(tokenSecretKey(workspaceOf(settings))),
      fetchImpl: (input, init) => fetch(input, init),
    });
  };

  const makeCache = (): HoverCache =>
    new HoverCache({
      hoverExplain: async (request) => {
        const client = createClient();
        return client === undefined
          ? err(appError('forbidden', NOT_CONNECTED))
          : client.hoverExplain(request);
      },
    });
  let service = createHoverService(host, makeCache());

  const resetCache = (): void => {
    service = createHoverService(host, makeCache());
  };

  const decoration = vscode.window.createTextEditorDecorationType({
    isWholeLine: false,
    overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.modifiedForeground'),
    overviewRulerLane: vscode.OverviewRulerLane.Left,
  });

  const refreshGutter = async (editor: vscode.TextEditor | undefined): Promise<void> => {
    if (editor === undefined || editor.document.uri.scheme !== 'file') {
      return;
    }
    const pills = await service.gutter(editor.document.uri.toString());
    editor.setDecorations(
      decoration,
      pills.map((pill) => ({
        range: new vscode.Range(pill.startLine, 0, pill.endLine, 0),
        renderOptions: {
          after: {
            contentText: ` ${pill.label}`,
            color: new vscode.ThemeColor('editorCodeLens.foreground'),
            margin: '0 0 0 1.5em',
          },
        },
      })),
    );
  };

  const requireClient = (): AmbrosioClient | undefined => {
    const client = createClient();
    if (client === undefined) {
      void vscode.window.showErrorMessage(NOT_CONNECTED);
    }
    return client;
  };

  const connect = async (): Promise<void> => {
    const entered = await vscode.window.showInputBox({
      prompt: 'Ambrosio server URL (loopback only)',
      value: readSettings().serverUrl,
      validateInput: (value) => {
        const parsed = parseLoopbackServerUrl(value);
        return parsed.ok ? undefined : parsed.error.message;
      },
    });
    if (entered === undefined) {
      return;
    }
    const url = parseLoopbackServerUrl(entered);
    if (!url.ok) {
      void vscode.window.showErrorMessage(url.error.message);
      return;
    }
    const workspace = (
      await vscode.window.showInputBox({
        prompt: 'Ambrosio workspace slug',
        value: workspaceOf(readSettings()),
      })
    )?.trim();
    if (workspace === undefined || workspace === '') {
      return;
    }
    const token = await vscode.window.showInputBox({
      prompt: `Paste the contents of ${AMBROSIO_HOME_DEFAULT}/workspaces/${workspace}/session-token`,
      password: true,
      ignoreFocusOut: true,
    });
    if (token === undefined || token.trim() === '') {
      return;
    }
    await vscode.workspace
      .getConfiguration('ambrosio')
      .update('serverUrl', url.value.origin, vscode.ConfigurationTarget.Global);
    await vscode.workspace
      .getConfiguration('ambrosio')
      .update('workspace', workspace, vscode.ConfigurationTarget.Global);
    await context.secrets.store(tokenSecretKey(workspace), token.trim());
    resetCache();
    void vscode.window.showInformationMessage('Ambrosio is connected.');
    await refreshGutter(vscode.window.activeTextEditor);
  };

  const selectWorkspace = async (): Promise<void> => {
    const client = requireClient();
    if (client === undefined) {
      return;
    }
    const listed = await client.listWorkspaces();
    if (!listed.ok) {
      void vscode.window.showErrorMessage(listed.error.message);
      return;
    }
    const picked = await vscode.window.showQuickPick([...listed.value], {
      placeHolder: 'Choose an Ambrosio workspace',
    });
    if (picked === undefined) {
      return;
    }
    if ((await context.secrets.get(tokenSecretKey(picked))) === undefined) {
      void vscode.window.showInformationMessage(
        `No session token is stored for workspace ${picked}. Connect to it first.`,
      );
      await connect();
      return;
    }
    await vscode.workspace
      .getConfiguration('ambrosio')
      .update('workspace', picked, vscode.ConfigurationTarget.Global);
    resetCache();
    await refreshGutter(vscode.window.activeTextEditor);
  };

  const askFollowUp = async (argument: unknown): Promise<void> => {
    if (!isFollowUpArgument(argument)) {
      void vscode.window.showInformationMessage('Use "Ask a follow-up" from an Ambrosio hover.');
      return;
    }
    const question = await vscode.window.showInputBox({
      prompt: 'Ask Ambrosio about this code',
      validateInput: (value) =>
        value.length > HOVER_QUESTION_MAX_LENGTH
          ? `Keep the question under ${HOVER_QUESTION_MAX_LENGTH} characters.`
          : undefined,
    });
    const client = requireClient();
    if (question === undefined || question.trim() === '' || client === undefined) {
      return;
    }
    const answer = await client.followUp({ cardId: argument.cardId, question: question.trim() });
    if (answer.ok) {
      void vscode.window.showInformationMessage(answer.value.answer);
    } else {
      void vscode.window.showErrorMessage(answer.error.message);
    }
  };

  const lockPreference = async (argument: unknown): Promise<void> => {
    if (!isLockArgument(argument)) {
      void vscode.window.showInformationMessage(
        'Use "Lock as my preference" from an Ambrosio hover.',
      );
      return;
    }
    const client = requireClient();
    if (client === undefined) {
      return;
    }
    const locked = await client.lockPreference({
      cardId: argument.cardId,
      baseRev: 0,
      payloadHash: argument.payloadHash,
    });
    if (locked.ok) {
      void vscode.window.showInformationMessage(
        `Preference proposal ${locked.value.proposalId} was created for review.`,
      );
    } else {
      void vscode.window.showErrorMessage(locked.error.message);
    }
  };

  const openCockpit = async (): Promise<void> => {
    const settings = readSettings();
    const url = parseLoopbackServerUrl(settings.serverUrl);
    if (!url.ok) {
      void vscode.window.showErrorMessage(url.error.message);
      return;
    }
    const workspace = workspaceOf(settings);
    await vscode.env.openExternal(
      vscode.Uri.parse(`${url.value.origin}/ws/${encodeURIComponent(workspace)}/`),
    );
  };

  const hoverProvider: vscode.HoverProvider = {
    provideHover: async (document, position) => {
      const markdown = await service.hover(
        document.uri.toString(),
        document.offsetAt(position),
        tab,
      );
      if (markdown === undefined) {
        return undefined;
      }
      const content = new vscode.MarkdownString(markdown);
      content.isTrusted = { enabledCommands: [...HOVER_COMMANDS] };
      return new vscode.Hover(content);
    },
  };

  context.subscriptions.push(
    decoration,
    vscode.languages.registerHoverProvider({ scheme: 'file' }, hoverProvider),
    vscode.commands.registerCommand('ambrosio.connect', connect),
    vscode.commands.registerCommand('ambrosio.disconnect', async () => {
      await context.secrets.delete(tokenSecretKey(workspaceOf(readSettings())));
      resetCache();
      void vscode.window.showInformationMessage('Ambrosio token removed.');
    }),
    vscode.commands.registerCommand('ambrosio.selectWorkspace', selectWorkspace),
    vscode.commands.registerCommand('ambrosio.askFollowUp', askFollowUp),
    vscode.commands.registerCommand('ambrosio.lockPreference', lockPreference),
    vscode.commands.registerCommand('ambrosio.openCockpit', openCockpit),
    vscode.commands.registerCommand('ambrosio.toggleHoverTab', async () => {
      tab = tab === 'what' ? 'why' : 'what';
      await vscode.commands.executeCommand('editor.action.showHover');
    }),
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      void refreshGutter(editor);
    }),
    vscode.workspace.onDidSaveTextDocument(() => {
      resetCache();
      void refreshGutter(vscode.window.activeTextEditor);
    }),
  );
  void refreshGutter(vscode.window.activeTextEditor);
}

export function deactivate(): void {
  return undefined;
}
