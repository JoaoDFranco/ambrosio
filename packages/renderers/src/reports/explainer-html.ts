// SPDX-License-Identifier: Apache-2.0
// Self-contained offline HTML export for validated explainer documents.

import { appError, assertNever, err, ok, type Result } from '@ambrosio/kernel';
import {
  ExplainerDocument as ExplainerDocumentSchema,
  compileValidator,
  type ExplainerBlock,
  type ExplainerDocument,
} from '@ambrosio/schemas';

const validateExplainerDocument = compileValidator(ExplainerDocumentSchema);

/** Trusted inline script for self-check reveal interactions; hashed in {@link EXPLAINER_EXPORT_CSP}. */
export const EXPLAINER_EXPORT_SCRIPT =
  '(function(){document.querySelectorAll("[data-check-toggle]").forEach(function(button){button.addEventListener("click",function(){var answer=button.parentElement.querySelector(".check-answer");if(answer){answer.hidden=false;}button.hidden=true;});});})();';

/** Content-Security-Policy for non-freeform explainer export (inline styles and trusted script only). */
export const EXPLAINER_EXPORT_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-58whKZ0waNNDZD655AU9MUbqGQ7c+ubuzQtOdwqJ8aE='; connect-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'";

export type ExplainerHtmlOptions = {
  readonly freeformEnabled: boolean;
  readonly exportedAt: string;
};

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeSrcdoc(text: string): string {
  return escapeHtml(text).replace(/`/g, '&#96;');
}

function renderCiteChips(cites: readonly string[]): string {
  return cites.map((cite) => `<span class="cite">${escapeHtml(cite)}</span>`).join('');
}

function renderBlock(block: ExplainerBlock): string {
  switch (block.type) {
    case 'heading': {
      const level = Math.min(Math.max(block.level, 1), 6);
      return `<h${level}>${escapeHtml(block.text)}</h${level}>`;
    }
    case 'paragraph':
      return `<p>${escapeHtml(block.text)}</p>`;
    case 'summary':
      return `<section class="summary"><p>${escapeHtml(block.text)}</p><p class="cites">${renderCiteChips(block.cites)}</p></section>`;
    case 'callout':
      return `<aside class="callout">${escapeHtml(block.text)}</aside>`;
    case 'list': {
      const tag = block.ordered ? 'ol' : 'ul';
      const items = block.items.map((item) => `<li>${escapeHtml(item)}</li>`).join('');
      return `<${tag}>${items}</${tag}>`;
    }
    case 'table': {
      const headerCells = block.headers.map((cell) => `<th>${escapeHtml(cell)}</th>`).join('');
      const rows = block.rows
        .map((row) => `<tr>${row.map((cell) => `<td>${escapeHtml(cell)}</td>`).join('')}</tr>`)
        .join('');
      return `<table><thead><tr>${headerCells}</tr></thead><tbody>${rows}</tbody></table>`;
    }
    case 'code': {
      const caption = `${block.repo}/${block.path} @ ${block.sha}:${block.lines[0]}-${block.lines[1]}`;
      return `<figure class="code"><figcaption><a href="#">${escapeHtml(caption)}</a></figcaption></figure>`;
    }
    case 'diagram':
      // Default chosen: diagram source is escaped text only; no diagram runtime in the export.
      return `<section class="diagram"><pre class="diagram-source">${escapeHtml(block.source)}</pre><p class="cites">${renderCiteChips(block.cites)}</p></section>`;
    case 'data-flow': {
      const steps = block.steps
        .map(
          (step) =>
            `<li><strong>${escapeHtml(step.label)}</strong>: ${escapeHtml(step.detail)}</li>`,
        )
        .join('');
      return `<ol class="data-flow">${steps}</ol>`;
    }
    case 'timeline': {
      const events = block.events
        .map(
          (event) => `<li><time>${escapeHtml(event.when)}</time> ${escapeHtml(event.label)}</li>`,
        )
        .join('');
      return `<ul class="timeline">${events}</ul>`;
    }
    case 'comparison': {
      const [left, right] = block.columns;
      const rows = block.rows
        .map((row) => `<tr><td>${escapeHtml(row[0])}</td><td>${escapeHtml(row[1])}</td></tr>`)
        .join('');
      return `<table class="comparison"><thead><tr><th>${escapeHtml(left)}</th><th>${escapeHtml(right)}</th></tr></thead><tbody>${rows}</tbody></table>`;
    }
    case 'check':
      return `<section class="check"><p class="check-question">${escapeHtml(block.question)}</p><p class="check-answer" hidden>${renderCiteChips(block.answerCites)}</p><button type="button" data-check-toggle>Show answer cites</button></section>`;
    default:
      return assertNever(block);
  }
}

function renderFreeformFrame(html: string): string {
  const inner = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'none'; frame-src 'none'"></head><body>${html}</body></html>`;
  return `<section class="freeform-less-trusted"><h2>Free-form content (less trusted)</h2><iframe sandbox="allow-scripts" title="Free-form explainer content" srcdoc="${escapeSrcdoc(inner)}"></iframe></section>`;
}

function renderStyles(): string {
  return [
    'body{font-family:system-ui,sans-serif;line-height:1.5;margin:1.5rem;color:#111}',
    '.cite{display:inline-block;margin:0 .25rem .25rem 0;padding:.1rem .4rem;border:1px solid #ccc;border-radius:.25rem;font-size:.85rem}',
    '.callout{padding:.75rem;border-left:4px solid #666;background:#f6f6f6}',
    '.diagram-source{white-space:pre-wrap;background:#f4f4f4;padding:.75rem}',
    '.freeform-less-trusted iframe{width:100%;min-height:12rem;border:1px solid #ccc}',
    '.notice{padding:.75rem;border:1px solid #999;background:#fff8e6}',
  ].join('');
}

/**
 * Renders one offline HTML document for an explainer. Text is escaped; agent HTML stays inside a
 * sandboxed iframe when free-form mode is enabled.
 */
export function renderExplainerHtml(
  doc: ExplainerDocument,
  options: ExplainerHtmlOptions,
): Result<string> {
  if (!validateExplainerDocument.check(doc)) {
    return err(appError('schema_mismatch', 'explainer document failed schema validation'));
  }

  const blockHtml = doc.blocks.map((block) => renderBlock(block)).join('\n');
  const subject = `${doc.subject.kind}: ${doc.subject.ref}`;

  const extras: string[] = [];
  if (doc.freeform) {
    if (options.freeformEnabled) {
      extras.push(renderFreeformFrame(doc.html));
    } else {
      extras.push(
        '<p class="notice">Free-form explainer content is disabled; only typed blocks are shown.</p>',
      );
    }
  }

  const html = [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${EXPLAINER_EXPORT_CSP}">`,
    `<title>${escapeHtml(doc.explainerId)}</title>`,
    `<style>${renderStyles()}</style>`,
    '</head>',
    '<body>',
    `<header><p class="exported-at">${escapeHtml(options.exportedAt)}</p><p class="subject">${escapeHtml(subject)}</p></header>`,
    '<main>',
    blockHtml,
    ...extras,
    '</main>',
    `<script>${EXPLAINER_EXPORT_SCRIPT}</script>`,
    '</body>',
    '</html>',
  ].join('\n');

  return ok(`${html}\n`);
}
