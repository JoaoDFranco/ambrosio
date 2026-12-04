// SPDX-License-Identifier: Apache-2.0
// Tree-sitter node capture with exact byte and position ranges, for callers that index syntax.

import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { Language, Parser, Query } from 'web-tree-sitter';

export type SyntaxNodeCapture = {
  readonly capture: string;
  readonly text: string;
  readonly startByte: number;
  readonly endByte: number;
  readonly startLine: number;
  readonly startCol: number;
  readonly endLine: number;
  readonly endCol: number;
};

/** Returns every node a query captures, in document order, with zero-based positions. */
export interface SyntaxNodeEngine {
  captureNodes(input: {
    language: string;
    source: string;
    query: string;
  }): Result<readonly SyntaxNodeCapture[]>;
}

/**
 * Loads grammars from caller-supplied bytes and returns an engine that reports captured nodes
 * with byte offsets and positions taken directly from the syntax tree.
 */
export async function createTreeSitterNodeEngine(
  languages: Readonly<Record<string, Uint8Array>>,
): Promise<Result<SyntaxNodeEngine>> {
  const loaded = new Map<string, Language>();
  try {
    await Parser.init();
    for (const [name, bytes] of Object.entries(languages)) {
      loaded.set(name, await Language.load(bytes));
    }
  } catch (cause) {
    return err(
      appError('unavailable', 'Tree-sitter runtime or grammar failed to load', undefined, cause),
    );
  }
  const parser = new Parser();
  const engine: SyntaxNodeEngine = {
    captureNodes(input) {
      const language = loaded.get(input.language);
      if (language === undefined) {
        return err(
          appError('unsupported', `No grammar loaded for ${input.language}`, {
            language: input.language,
          }),
        );
      }
      try {
        parser.setLanguage(language);
        const tree = parser.parse(input.source);
        if (tree === null) {
          return err(appError('external_failed', 'Tree-sitter produced no syntax tree'));
        }
        try {
          const query = new Query(language, input.query);
          try {
            const captures = query.captures(tree.rootNode);
            const nodes = captures.map((capture) => ({
              capture: capture.name,
              text: capture.node.text,
              startByte: Buffer.byteLength(input.source.slice(0, capture.node.startIndex), 'utf8'),
              endByte: Buffer.byteLength(input.source.slice(0, capture.node.endIndex), 'utf8'),
              startLine: capture.node.startPosition.row,
              startCol: capture.node.startPosition.column,
              endLine: capture.node.endPosition.row,
              endCol: capture.node.endPosition.column,
            }));
            return ok(nodes);
          } finally {
            query.delete();
          }
        } finally {
          tree.delete();
        }
      } catch (cause) {
        return err(appError('validation_failed', 'Tree-sitter query failed', undefined, cause));
      }
    },
  };
  return ok(engine);
}
