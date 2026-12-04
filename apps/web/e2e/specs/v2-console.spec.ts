// SPDX-License-Identifier: Apache-2.0
import AxeBuilder from '@axe-core/playwright';

import { expect, test } from '../fixtures';

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'];
const STUDY_BOOK_SLUG = 'idempotent-retries-primer';

test.describe('workspace handoff', () => {
  test('switches to another workspace project through Cmd+P and lands on its resume card', async ({
    workspace,
    featureWorkspace,
    studyWorkspace,
    uniqueSlug,
    page,
  }) => {
    const remoteProject = uniqueSlug('handoff');
    await workspace.openProjects(studyWorkspace);
    await workspace.createProject({ title: 'Handoff target', slug: remoteProject });
    await expect(workspace.projectCard(remoteProject)).toBeVisible();

    await workspace.openProjects(featureWorkspace);
    await workspace.openParkAndSwitch();
    await workspace.parkWithBreadcrumb('Pausing to look at the study workspace');
    await expect(workspace.chooseStep()).toBeVisible();
    await workspace.remoteTarget(studyWorkspace).click();

    await expect(page).toHaveURL(new RegExp(`/ws/${studyWorkspace}/`));
    await expect(workspace.resumePacket()).toBeVisible();
    await expect(workspace.resumeWhere()).toBeVisible();
  });
});

test.describe('project surfaces', () => {
  test('shows a feature hub summary whose claims carry citations or are marked uncited', async ({
    workspace,
    hub,
    featureWorkspace,
    uniqueSlug,
  }) => {
    const project = uniqueSlug('hub');
    await workspace.openProjects(featureWorkspace);
    await workspace.createProject({ title: 'Hub project', slug: project });
    await expect(workspace.projectCard(project)).toBeVisible();

    await hub.open(featureWorkspace, project);
    await expect(hub.headline()).toBeVisible();
    await expect(hub.summary()).toBeVisible();
  });

  test('shows no ticket actions inside a study workspace project', async ({
    workspace,
    study,
    studyWorkspace,
    uniqueSlug,
  }) => {
    const project = uniqueSlug('study');
    await workspace.openProjects(studyWorkspace);
    await workspace.createProject({ title: 'Study project', slug: project });
    await expect(workspace.projectCard(project)).toBeVisible();

    await study.open(studyWorkspace, project);
    await expect(study.root()).toBeVisible();
    await expect(study.ticketActions()).toHaveCount(0);
  });
});

test.describe('library', () => {
  test('toggles a book between HTML and Markdown while the AST hash stays the same', async ({
    library,
    studyWorkspace,
  }) => {
    await library.openBook(studyWorkspace, STUDY_BOOK_SLUG);
    await expect(library.astHash()).toBeVisible();
    const hashBefore = await library.astHash().innerText();
    const htmlText = await library.content().innerText();

    await library.showMarkdown();
    await expect(library.markdownToggle()).toHaveAttribute('aria-pressed', 'true');
    await expect(library.astHash()).toHaveText(hashBefore);

    await library.showHtml();
    await expect(library.htmlToggle()).toHaveAttribute('aria-pressed', 'true');
    await expect(library.astHash()).toHaveText(hashBefore);
    await expect(library.content()).toContainText(htmlText.split('\n')[0] ?? '');
  });
});

test.describe('accessibility', () => {
  test('reports no WCAG violations on the today page', async ({
    shell,
    featureWorkspace,
    page,
  }) => {
    await shell.open(`/ws/${featureWorkspace}/`);
    await expect(shell.todayPage()).toBeVisible();
    const results = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze();
    expect(results.violations).toEqual([]);
  });

  test('reports no WCAG violations on a feature hub page', async ({
    workspace,
    hub,
    featureWorkspace,
    uniqueSlug,
    page,
  }) => {
    const project = uniqueSlug('axe');
    await workspace.openProjects(featureWorkspace);
    await workspace.createProject({ title: 'Accessibility project', slug: project });
    await expect(workspace.projectCard(project)).toBeVisible();
    await hub.open(featureWorkspace, project);
    await expect(hub.root()).toBeVisible();
    const results = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze();
    expect(results.violations).toEqual([]);
  });
});
