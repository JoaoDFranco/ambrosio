// SPDX-License-Identifier: Apache-2.0
/** Page shown when no route matches the requested path. */

import { Link, useLocation } from 'react-router';

import { Kbd } from '../components/ui/kbd';

export function NotFoundPage(): React.JSX.Element {
  const location = useLocation();
  return (
    <main className="stack" data-gap="4" data-testid="not-found-page">
      <h1>This page is not on the chart</h1>
      <p>
        Nothing lives at <code data-testid="not-found-path">{location.pathname}</code>.
      </p>
      <p>
        <Link to="/">Go to Today</Link>
      </p>
      <p>
        Tip: press <Kbd>Ctrl/Cmd+K</Kbd> to open the command palette and jump anywhere.
      </p>
    </main>
  );
}
