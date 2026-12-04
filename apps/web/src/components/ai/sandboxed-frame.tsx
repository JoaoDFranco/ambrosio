// SPDX-License-Identifier: Apache-2.0
/** Sandboxed iframe for less-trusted agent HTML. */

/* eslint-disable react-refresh/only-export-components -- CSP constant is part of the public API */

import { ShieldAlert } from 'lucide-react';

export const SANDBOX_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'";

export type SandboxedFrameProps = {
  html: string;
  title: string;
  enabled: boolean;
  height: number;
};

function escapeHtmlAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

function buildSrcDoc(html: string): string {
  const content = escapeHtmlAttribute(SANDBOX_CSP);
  return `<meta http-equiv="Content-Security-Policy" content="${content}">${html}`;
}

export function SandboxedFrame({
  html,
  title,
  enabled,
  height,
}: SandboxedFrameProps): React.JSX.Element {
  if (!enabled) {
    return (
      <p className="muted" role="status">
        Sandboxed free-form explainers are off. Enable the explainers.freeform toggle to preview
        agent HTML here.
      </p>
    );
  }

  return (
    <div className="stack" data-gap="3">
      <p className="cluster" data-gap="2">
        <ShieldAlert aria-hidden="true" focusable="false" size={16} />
        <span>Less trusted: agent-generated HTML</span>
      </p>
      <iframe
        title={title}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        srcDoc={buildSrcDoc(html)}
        style={{ height: `${height}px`, width: '100%' }}
      />
    </div>
  );
}
