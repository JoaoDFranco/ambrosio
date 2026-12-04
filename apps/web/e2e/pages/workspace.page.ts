// SPDX-License-Identifier: Apache-2.0
import type { Locator, Page } from '@playwright/test';

export const WORKSPACE_TEST_IDS = {
  switcher: 'workspace-switcher',
  switcherMenu: 'workspace-switcher-menu',
  parkModal: 'park-and-switch-modal',
  parkBreadcrumb: 'park-breadcrumb',
  parkSubmit: 'park-submit',
  parkStep: 'park-step',
  chooseStep: 'choose-step',
  resumePacket: 'resume-packet',
  resumeWhere: 'resume-where',
  resumeNext: 'resume-next',
  resumeChanged: 'resume-changed',
  projectsPage: 'projects-page',
  projectsNew: 'projects-new',
  projectsNewDialog: 'projects-new-dialog',
  projectsNewTitle: 'projects-new-title',
  projectsNewSlug: 'projects-new-slug',
  projectsNewTemplate: 'projects-new-template',
  projectsNewConfirm: 'projects-new-confirm',
} as const;

export class WorkspacePage {
  private readonly page: Page;

  constructor(page: Page) {
    this.page = page;
  }

  async openProjects(workspace: string): Promise<void> {
    await this.page.goto(`/ws/${workspace}/projects`);
    await this.projectsPage().waitFor();
  }

  projectsPage(): Locator {
    return this.page.getByTestId(WORKSPACE_TEST_IDS.projectsPage);
  }

  projectCard(slug: string): Locator {
    return this.page.getByTestId(`project-card-${slug}`);
  }

  async createProject(input: { title: string; slug: string }): Promise<void> {
    await this.page.getByTestId(WORKSPACE_TEST_IDS.projectsNew).click();
    await this.page.getByTestId(WORKSPACE_TEST_IDS.projectsNewTitle).fill(input.title);
    await this.page.getByTestId(WORKSPACE_TEST_IDS.projectsNewSlug).fill(input.slug);
    await this.page.getByTestId(WORKSPACE_TEST_IDS.projectsNewConfirm).click();
  }

  async openParkAndSwitch(): Promise<void> {
    await this.page.keyboard.press('ControlOrMeta+P');
    await this.page.getByTestId(WORKSPACE_TEST_IDS.parkModal).waitFor();
  }

  async parkWithBreadcrumb(text: string): Promise<void> {
    await this.page.getByTestId(WORKSPACE_TEST_IDS.parkBreadcrumb).fill(text);
    await this.page.getByTestId(WORKSPACE_TEST_IDS.parkSubmit).click();
  }

  chooseStep(): Locator {
    return this.page.getByTestId(WORKSPACE_TEST_IDS.chooseStep);
  }

  parkTarget(projectSlug: string): Locator {
    return this.page.getByTestId(`park-target-${projectSlug}`);
  }

  remoteTarget(workspaceSlug: string): Locator {
    return this.page.getByTestId(`park-remote-${workspaceSlug}`);
  }

  resumePacket(): Locator {
    return this.page.getByTestId(WORKSPACE_TEST_IDS.resumePacket);
  }

  resumeWhere(): Locator {
    return this.page.getByTestId(WORKSPACE_TEST_IDS.resumeWhere);
  }

  resumeNext(): Locator {
    return this.page.getByTestId(WORKSPACE_TEST_IDS.resumeNext);
  }
}
