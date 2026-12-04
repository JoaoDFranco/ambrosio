// SPDX-License-Identifier: Apache-2.0
import type { LucideIcon } from 'lucide-react';
import {
  BookOpen,
  Bot,
  Brain,
  Download,
  FileCode2,
  FlaskConical,
  FolderKanban,
  GitPullRequest,
  Globe,
  HeartPulse,
  Home,
  Import,
  Inbox,
  Layers,
  Library,
  Lightbulb,
  ListTodo,
  Mail,
  Moon,
  Network,
  Radio,
  Settings,
  ShieldCheck,
  Share2,
  Sparkles,
  TestTubeDiagonal,
  Ticket,
  Users,
} from 'lucide-react';

export type NavGroup = 'work' | 'reviews' | 'knowledge' | 'agents' | 'learning' | 'platform';

export type NavItem = {
  readonly id: string;
  readonly label: string;
  readonly path: string;
  readonly icon: LucideIcon;
  readonly group: NavGroup;
  readonly keywords: readonly string[];
};

export const NAV_GROUPS: readonly NavGroup[] = [
  'work',
  'reviews',
  'knowledge',
  'agents',
  'learning',
  'platform',
];

export const NAV_GROUP_LABELS: Readonly<Record<NavGroup, string>> = {
  work: 'Work',
  reviews: 'Reviews',
  knowledge: 'Knowledge',
  agents: 'Agents',
  learning: 'Learning',
  platform: 'Platform',
};

export const SIDEBAR_STORAGE_KEY = 'ambrosio.sidebar-mode';

export const NAV_ITEMS: readonly NavItem[] = [
  {
    id: 'today',
    label: 'Today',
    path: '/',
    icon: Home,
    group: 'work',
    keywords: ['home', 'dashboard', 'today'],
  },
  {
    id: 'tickets',
    label: 'Tickets',
    path: '/tickets',
    icon: Ticket,
    group: 'work',
    keywords: ['ticket', 'studio', 'draft'],
  },
  {
    id: 'import',
    label: 'Import',
    path: '/import',
    icon: Import,
    group: 'work',
    keywords: ['tracker', 'import', 'existing'],
  },
  {
    id: 'projects',
    label: 'Projects',
    path: '/projects',
    icon: FolderKanban,
    group: 'work',
    keywords: ['project', 'hub', 'handoff', 'park'],
  },
  {
    id: 'signals',
    label: 'Signals',
    path: '/signals',
    icon: Radio,
    group: 'work',
    keywords: ['signals', 'attention', 'interruptions'],
  },
  {
    id: 'queue',
    label: 'Queue',
    path: '/queue',
    icon: ListTodo,
    group: 'work',
    keywords: ['queue', 'runs', 'work items'],
  },
  {
    id: 'prs',
    label: 'Pull requests',
    path: '/prs',
    icon: GitPullRequest,
    group: 'reviews',
    keywords: ['pr', 'pull request', 'review'],
  },
  {
    id: 'pr-graph',
    label: 'PR graph',
    path: '/pr-graph',
    icon: Network,
    group: 'reviews',
    keywords: ['graph', 'stack', 'dependencies'],
  },
  {
    id: 'brain',
    label: 'Brain',
    path: '/brain',
    icon: Brain,
    group: 'knowledge',
    keywords: ['knowledge', 'memory', 'search'],
  },
  {
    id: 'brain-proposals',
    label: 'Proposals',
    path: '/brain/proposals',
    icon: Inbox,
    group: 'knowledge',
    keywords: ['proposals', 'inbox', 'brain'],
  },
  {
    id: 'ingest',
    label: 'Ingest',
    path: '/ingest',
    icon: Download,
    group: 'knowledge',
    keywords: ['ingest', 'upload', 'document'],
  },
  {
    id: 'book',
    label: 'Book',
    path: '/book',
    icon: BookOpen,
    group: 'knowledge',
    keywords: ['book', 'shelves', 'chapters'],
  },
  {
    id: 'blueprints',
    label: 'Blueprints',
    path: '/blueprints',
    icon: Layers,
    group: 'knowledge',
    keywords: ['blueprint', 'template', 'workflow'],
  },
  {
    id: 'library',
    label: 'Library',
    path: '/library',
    icon: Library,
    group: 'knowledge',
    keywords: ['library', 'shared', 'packages'],
  },
  {
    id: 'agents',
    label: 'Agents',
    path: '/agents',
    icon: Bot,
    group: 'agents',
    keywords: ['agent', 'roster', 'catalogue'],
  },
  {
    id: 'learning',
    label: 'Learning',
    path: '/learning',
    icon: Lightbulb,
    group: 'learning',
    keywords: ['learning', 'retrospective', 'study'],
  },
  {
    id: 'digests',
    label: 'Digests',
    path: '/digests',
    icon: Mail,
    group: 'learning',
    keywords: ['digest', 'overnight', 'summary'],
  },
  {
    id: 'dream',
    label: 'Dream',
    path: '/dream',
    icon: Moon,
    group: 'agents',
    keywords: ['dream', 'overnight', 'shadow'],
  },
  {
    id: 'federation',
    label: 'Federation',
    path: '/federation',
    icon: Share2,
    group: 'platform',
    keywords: ['federation', 'teams', 'routing'],
  },
  {
    id: 'eval',
    label: 'Eval',
    path: '/eval',
    icon: TestTubeDiagonal,
    group: 'platform',
    keywords: ['eval', 'golden', 'verification'],
  },
  {
    id: 'workspace-admin',
    label: 'Workspace admin',
    path: '/admin',
    icon: ShieldCheck,
    group: 'platform',
    keywords: ['workspace', 'admin', 'access', 'hibernate'],
  },
  {
    id: 'models',
    label: 'Models',
    path: '/models',
    icon: FlaskConical,
    group: 'platform',
    keywords: ['model', 'profile', 'bake-off'],
  },
  {
    id: 'sql',
    label: 'SQL',
    path: '/sql',
    icon: FileCode2,
    group: 'platform',
    keywords: ['sql', 'query', 'database'],
  },
  {
    id: 'outbox',
    label: 'Outbox',
    path: '/outbox',
    icon: Mail,
    group: 'platform',
    keywords: ['outbox', 'slack', 'draft'],
  },
  {
    id: 'ecosystem',
    label: 'Ecosystem',
    path: '/ecosystem',
    icon: Globe,
    group: 'platform',
    keywords: ['ecosystem', 'scan', 'drift'],
  },
  {
    id: 'profiles',
    label: 'Profiles',
    path: '/profiles',
    icon: Users,
    group: 'platform',
    keywords: ['profile', 'team', 'values'],
  },
  {
    id: 'exports',
    label: 'Exports',
    path: '/exports',
    icon: Download,
    group: 'platform',
    keywords: ['export', 'backup', 'pack'],
  },
  {
    id: 'settings',
    label: 'Settings',
    path: '/settings',
    icon: Settings,
    group: 'platform',
    keywords: ['settings', 'preferences', 'workspace'],
  },
  {
    id: 'health',
    label: 'Health',
    path: '/health',
    icon: HeartPulse,
    group: 'platform',
    keywords: ['health', 'status', 'diagnostics'],
  },
];

const GROUP_ICONS: Readonly<Record<NavGroup, LucideIcon>> = {
  work: Sparkles,
  reviews: GitPullRequest,
  knowledge: Brain,
  agents: Bot,
  learning: Lightbulb,
  platform: Settings,
};

export function navItemsForGroup(group: NavGroup): readonly NavItem[] {
  return NAV_ITEMS.filter((item) => item.group === group);
}

export function firstNavItemInGroup(group: NavGroup): NavItem {
  const items = navItemsForGroup(group);
  const first = items[0];
  if (first === undefined) {
    throw new Error(`nav group has no items: ${group}`);
  }
  return first;
}

export function iconForNavGroup(group: NavGroup): LucideIcon {
  return GROUP_ICONS[group];
}

/** Resolves a nav item to its path inside one workspace: `/ws/<slug><path>`. */
export function workspaceNavPath(slug: string, item: NavItem): string {
  return `/ws/${slug}${item.path}`;
}

export function isNavItemActive(item: NavItem, pathname: string): boolean {
  if (item.path === '/') {
    return pathname === '/';
  }
  return pathname === item.path || pathname.startsWith(`${item.path}/`);
}

export function isNavGroupActive(group: NavGroup, pathname: string): boolean {
  return navItemsForGroup(group).some((item) => isNavItemActive(item, pathname));
}
