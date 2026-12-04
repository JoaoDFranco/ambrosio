// SPDX-License-Identifier: Apache-2.0
/** Sandboxed iframe for less-trusted agent HTML. */

import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { SANDBOX_CSP, SandboxedFrame } from './sandboxed-frame.js';

describe('SandboxedFrame', () => {
  it('uses a sandbox token list of allow-scripts only', () => {
    render(<SandboxedFrame html="<p>Hi</p>" title="Preview" enabled height={240} />);

    const frame = screen.getByTitle('Preview');
    expect(frame.tagName).toBe('IFRAME');
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame.getAttribute('sandbox')).not.toContain('allow-same-origin');
  });

  it('prefixes srcdoc with the network-blocking CSP meta and shows the less-trusted banner', () => {
    render(<SandboxedFrame html="<p>Hi</p>" title="Preview" enabled height={240} />);

    const frame = screen.getByTitle('Preview');
    const srcdoc = frame.getAttribute('srcDoc') ?? frame.getAttribute('srcdoc') ?? '';
    expect(srcdoc.startsWith('<meta http-equiv="Content-Security-Policy" content=')).toBe(true);
    expect(srcdoc).toContain(SANDBOX_CSP);
    expect(screen.getByText('Less trusted: agent-generated HTML')).toBeInTheDocument();
  });

  it('renders a notice instead of an iframe when disabled', () => {
    render(<SandboxedFrame html="<p>Hi</p>" title="Preview" enabled={false} height={240} />);

    expect(screen.queryByTitle('Preview')).not.toBeInTheDocument();
    expect(screen.getByText(/free-form explainers are off/i)).toBeInTheDocument();
  });
});
