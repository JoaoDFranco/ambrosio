// SPDX-License-Identifier: Apache-2.0
/* eslint-disable react-hooks/rules-of-hooks, no-empty-pattern -- Playwright fixtures hand their value over with a function named `use`, and a fixture without dependencies declares an empty destructuring pattern */
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { test as base, expect, type BrowserContext } from '@playwright/test';

import { CataloguePage } from './pages/catalogue.page';
import { ChangesetPage } from './pages/changeset.page';
import { CockpitPage } from './pages/cockpit.page';
import { CollabPage } from './pages/collab.page';
import { ContestPage } from './pages/contest.page';
import { DebatePage } from './pages/debate.page';
import { HubPage } from './pages/hub.page';
import { IntakePage } from './pages/intake.page';
import { LibraryPage } from './pages/library.page';
import { OutboxPage } from './pages/outbox.page';
import { PlanPage } from './pages/plan.page';
import { ReviewPage } from './pages/review.page';
import { ShellPage } from './pages/shell.page';
import { StudyPage } from './pages/study.page';
import { TicketStudioPage } from './pages/ticket-studio.page';
import { WorkspacePage } from './pages/workspace.page';
import { E2E_BASE_URL, E2E_HOME, FEATURE_WORKSPACE, STUDY_WORKSPACE } from './support/paths.ts';

const CSRF_HEADER = 'x-ambrosio-csrf';
const CSRF_VALUE = 'same-origin';

type StorageState = Awaited<ReturnType<BrowserContext['storageState']>>;

export type WorkspaceApi = {
  get(workspace: string, route: string): Promise<unknown>;
  post(workspace: string, route: string, body: Record<string, unknown>): Promise<unknown>;
};

type PageObjects = {
  shell: ShellPage;
  workspace: WorkspacePage;
  ticketStudio: TicketStudioPage;
  intake: IntakePage;
  plan: PlanPage;
  review: ReviewPage;
  outbox: OutboxPage;
  hub: HubPage;
  study: StudyPage;
  library: LibraryPage;
  contest: ContestPage;
  changeset: ChangesetPage;
  catalogue: CataloguePage;
  cockpit: CockpitPage;
  debate: DebatePage;
  collab: CollabPage;
};

type TestFixtures = PageObjects & {
  api: WorkspaceApi;
  featureWorkspace: string;
  studyWorkspace: string;
  uniqueSlug: (prefix: string) => string;
};

type WorkerFixtures = {
  authenticatedState: StorageState;
};

async function mintExchangeToken(slug: string): Promise<string> {
  const bearer = (
    await readFile(path.join(E2E_HOME, 'workspaces', slug, 'session-token'), 'utf8')
  ).trim();
  const response = await fetch(`${E2E_BASE_URL}/api/v2/ws/${slug}/session/exchange-token`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${bearer}` },
  });
  if (!response.ok) {
    throw new Error(`exchange-token failed (${String(response.status)}): ${await response.text()}`);
  }
  const body = (await response.json()) as { exchangeToken: string };
  return body.exchangeToken;
}

export const test = base.extend<TestFixtures, WorkerFixtures>({
  // One real exchange per worker: the one-time token from the temporary home is opened through
  // the console's own fragment flow, and the resulting cookie jar is reused by every test.
  authenticatedState: [
    async ({ browser }, use) => {
      const context = await browser.newContext({ baseURL: E2E_BASE_URL });
      const page = await context.newPage();
      const slug = FEATURE_WORKSPACE;
      const token = await mintExchangeToken(slug);
      await page.goto(`/ws/${slug}/#token=${encodeURIComponent(token)}`);
      await expect(page).not.toHaveURL(/#token=/);
      await expect(page.getByTestId('app-shell')).toBeVisible();
      const state = await context.storageState();
      await context.close();
      await use(state);
    },
    { scope: 'worker' },
  ],

  storageState: async ({ authenticatedState }, use) => {
    await use(authenticatedState);
  },

  api: async ({ context }, use) => {
    const headers = { [CSRF_HEADER]: CSRF_VALUE };
    const base = (workspace: string, route: string): string =>
      `${E2E_BASE_URL}/api/v2/ws/${workspace}${route}`;
    await use({
      get: async (workspace, route) => {
        const response = await context.request.get(base(workspace, route), { headers });
        expect(response.ok(), `GET ${route} responded ${String(response.status())}`).toBe(true);
        return (await response.json()) as unknown;
      },
      post: async (workspace, route, body) => {
        const response = await context.request.post(base(workspace, route), {
          headers,
          data: body,
        });
        expect(response.ok(), `POST ${route} responded ${String(response.status())}`).toBe(true);
        return (await response.json()) as unknown;
      },
    });
  },

  featureWorkspace: async ({}, use) => {
    await use(FEATURE_WORKSPACE);
  },
  studyWorkspace: async ({}, use) => {
    await use(STUDY_WORKSPACE);
  },

  // The seed cannot be reset between tests, so each test that creates data names it uniquely.
  uniqueSlug: async ({}, use, testInfo) => {
    let counter = 0;
    await use((prefix) => {
      counter += 1;
      return `${prefix}-${String(testInfo.workerIndex)}${String(testInfo.repeatEachIndex)}${String(testInfo.retry)}${String(counter)}`;
    });
  },

  shell: async ({ page }, use) => {
    await use(new ShellPage(page));
  },
  workspace: async ({ page }, use) => {
    await use(new WorkspacePage(page));
  },
  ticketStudio: async ({ page }, use) => {
    await use(new TicketStudioPage(page));
  },
  intake: async ({ page }, use) => {
    await use(new IntakePage(page));
  },
  plan: async ({ page }, use) => {
    await use(new PlanPage(page));
  },
  review: async ({ page }, use) => {
    await use(new ReviewPage(page));
  },
  outbox: async ({ page }, use) => {
    await use(new OutboxPage(page));
  },
  hub: async ({ page }, use) => {
    await use(new HubPage(page));
  },
  study: async ({ page }, use) => {
    await use(new StudyPage(page));
  },
  library: async ({ page }, use) => {
    await use(new LibraryPage(page));
  },
  contest: async ({ page }, use) => {
    await use(new ContestPage(page));
  },
  changeset: async ({ page }, use) => {
    await use(new ChangesetPage(page));
  },
  catalogue: async ({ page }, use) => {
    await use(new CataloguePage(page));
  },
  cockpit: async ({ page }, use) => {
    await use(new CockpitPage(page));
  },
  debate: async ({ page }, use) => {
    await use(new DebatePage(page));
  },
  collab: async ({ page }, use) => {
    await use(new CollabPage(page));
  },
});

export { expect };
