// SPDX-License-Identifier: Apache-2.0
/** Sanitised Markdown for AI artifacts. */

import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';

import { Markdown } from './markdown.js';

describe('Markdown', () => {
  it('does not render raw script or iframe HTML as live elements', () => {
    render(
      <Markdown
        source={
          '<script>alert(1)</script>\n\n<iframe src="https://evil.test"></iframe>\n\nSafe text.'
        }
      />,
    );

    expect(document.querySelector('script')).not.toBeInTheDocument();
    expect(document.querySelector('iframe')).not.toBeInTheDocument();
    expect(screen.getByText('Safe text.')).toBeInTheDocument();
  });

  it('strips javascript links and turns remote images into text links', () => {
    render(
      <Markdown
        source={'[click me](javascript:alert(1))\n\n![remote](https://cdn.example.com/p.png)'}
      />,
    );

    expect(screen.queryByRole('link', { name: 'click me' })).not.toBeInTheDocument();
    const remoteLink = screen.getByRole('link', { name: 'remote' });
    expect(remoteLink).toHaveAttribute('href', 'https://cdn.example.com/p.png');
    expect(remoteLink).toHaveAttribute('rel', 'noopener noreferrer');
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
  });

  it('does not render data or vbscript links as navigable anchors', () => {
    render(
      <Markdown
        source={
          '[data link](data:text/plain,hello)\n\n[vbscript link](vbscript:msgbox("x"))\n\n[external](https://example.com/)'
        }
      />,
    );

    expect(screen.queryByRole('link', { name: 'data link' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'vbscript link' })).not.toBeInTheDocument();
    const external = screen.getByRole('link', { name: 'external' });
    expect(external).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('renders fenced code through CodeBlock with a working copy control', async () => {
    const user = userEvent.setup();

    render(<Markdown source={'```ts\nconst answer = 42;\n```'} />);

    expect(screen.getByText('const answer = 42;')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Copy code' }));

    await waitFor(() => {
      expect(screen.getByText('Copied')).toBeInTheDocument();
    });
  });
});
