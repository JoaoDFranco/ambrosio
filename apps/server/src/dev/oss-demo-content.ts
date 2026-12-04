// SPDX-License-Identifier: Apache-2.0
// The brain content of the two demo workspaces. Every item is written through a service of the
// workspace container and found again by a natural key, so a second run changes nothing. An item
// whose service the container does not compose is reported as unavailable instead of being
// written around the service.

import type { UseCaseContext } from '@ambrosio/app-kit';
import type { LibraryService, LibrarySaveInput } from '@ambrosio/app-knowledge';
import type { AppError } from '@ambrosio/kernel';

export const OSS_FEATURE_SLUG = 'ws-oss-feature';
export const OSS_STUDY_SLUG = 'ws-oss-study';

export type DemoArtefactKind =
  | 'staged-changeset'
  | 'contest'
  | 'study-book'
  | 'signal-card'
  | 'transfer-book'
  | 'collab-room'
  | 'workspace-services';

export type DemoArtefactOutcome = {
  readonly workspace: string;
  readonly kind: DemoArtefactKind;
  readonly key: string;
} & (
  | { readonly status: 'created' | 'present' }
  | { readonly status: 'unavailable'; readonly reason: string }
  | { readonly status: 'failed'; readonly code: string; readonly message: string }
);

/** The part of a workspace container the demo content needs. */
export type DemoContentServices = {
  readonly ctx: UseCaseContext;
  readonly knowledge: { readonly library: Pick<LibraryService, 'get' | 'save'> };
};

type BookAst = LibrarySaveInput['ast'];
type Chapter = BookAst['children'][number];
type Block = Chapter['children'][number];

type DemoBook = {
  readonly workspace: string;
  readonly kind: 'study-book' | 'transfer-book';
  readonly input: LibrarySaveInput;
};

type MissingArtefact = {
  readonly workspace: string;
  readonly kind: Exclude<DemoArtefactKind, 'study-book' | 'transfer-book' | 'workspace-services'>;
  readonly key: string;
  readonly reason: string;
};

function paragraph(text: string): Block {
  return { kind: 'paragraph', children: [{ kind: 'text', value: text }] };
}

function heading(text: string): Block {
  return { kind: 'heading', depth: 2, children: [{ kind: 'text', value: text }] };
}

function bookOf(slug: string, title: string, chapters: readonly Chapter[]): BookAst {
  return {
    kind: 'book',
    frontmatter: {
      slug,
      title,
      shelf: 'Study & Mastery',
      collections: [],
      tags: [],
      book_kind: 'study',
      current_rev: 0,
    },
    children: [...chapters],
  };
}

const RETRIES_SLUG = 'idempotent-retries-primer';
const HANDOVER_SLUG = 'orders-service-handover';

const STUDY_BOOK: DemoBook = {
  workspace: OSS_STUDY_SLUG,
  kind: 'study-book',
  input: {
    slug: RETRIES_SLUG,
    shelf: 'Study & Mastery',
    collections: ['Reliability'],
    tags: ['topic:idempotency', 'level:intro'],
    bookKind: 'study',
    expectedRev: 0,
    ast: bookOf(RETRIES_SLUG, 'Idempotent retries: a primer', [
      {
        kind: 'chapter',
        title: 'Why a retry needs a key',
        children: [
          heading('The problem'),
          paragraph(
            'A client that does not hear back cannot tell a lost request from a lost reply, so it sends the request again.',
          ),
          {
            kind: 'list',
            ordered: false,
            items: [
              [{ kind: 'text', value: 'The first attempt may have been applied.' }],
              [{ kind: 'text', value: 'The second attempt must not apply it twice.' }],
            ],
          },
        ],
      },
      {
        kind: 'chapter',
        title: 'A worked example',
        children: [
          heading('Reusing the first key'),
          {
            kind: 'code_block',
            lang: 'ts',
            value:
              'export function nextKey(previous: string | null, fresh: string): string {\n' +
              '  return previous ?? fresh;\n' +
              '}',
          },
          {
            kind: 'callout',
            tone: 'tip',
            title: 'Store the key before sending',
            children: [paragraph('Persist the key first so a crash between attempts still reuses it.')],
          },
          {
            kind: 'quiz_card',
            prompt: 'Which key does a retried request carry?',
            answer: 'The key of the first attempt.',
            cardRef: null,
          },
        ],
      },
    ]),
  },
};

const TRANSFER_BOOK: DemoBook = {
  workspace: OSS_FEATURE_SLUG,
  kind: 'transfer-book',
  input: {
    slug: HANDOVER_SLUG,
    shelf: 'Study & Mastery',
    collections: ['Onboarding'],
    tags: ['topic:orders', 'audience:new-maintainer'],
    bookKind: 'transfer',
    expectedRev: 0,
    ast: bookOf(HANDOVER_SLUG, 'Orders service handover', [
      {
        kind: 'chapter',
        title: 'What to know first',
        children: [
          heading('Totals'),
          paragraph(
            'An order total is the sum of price times quantity over its lines, and prices are integers in the smallest currency unit.',
          ),
          {
            kind: 'callout',
            tone: 'note',
            title: 'No rounding',
            children: [paragraph('Because prices are integers, the total never needs rounding.')],
          },
        ],
      },
      {
        kind: 'chapter',
        title: 'Where to look',
        children: [
          heading('Files'),
          {
            kind: 'list',
            ordered: true,
            items: [
              [{ kind: 'code', value: 'src/total.ts' }, { kind: 'text', value: ' holds the calculation.' }],
              [{ kind: 'code', value: 'docs/decisions.md' }, { kind: 'text', value: ' records the price format.' }],
            ],
          },
        ],
      },
    ]),
  },
};

const DEMO_BOOKS: readonly DemoBook[] = [TRANSFER_BOOK, STUDY_BOOK];

const NO_MODEL_PROVIDER =
  'The container composes no model provider, so a source cannot be captured and extracted into proposals';

const MISSING_ARTEFACTS: readonly MissingArtefact[] = [
  {
    workspace: OSS_FEATURE_SLUG,
    kind: 'staged-changeset',
    key: 'refund-limit-changeset',
    reason: NO_MODEL_PROVIDER,
  },
  {
    workspace: OSS_FEATURE_SLUG,
    kind: 'contest',
    key: 'refund-limit-contest',
    reason: 'A contest challenges a published unit, and none can be published before a changeset is staged',
  },
  {
    workspace: OSS_FEATURE_SLUG,
    kind: 'collab-room',
    key: 'orders-room',
    reason: 'The container composes no collaboration service',
  },
  {
    workspace: OSS_STUDY_SLUG,
    kind: 'signal-card',
    key: 'retry-reading-signal',
    reason: 'The container composes no signal inbox service',
  },
];

function failed(book: DemoBook, error: AppError): DemoArtefactOutcome {
  return {
    workspace: book.workspace,
    kind: book.kind,
    key: book.input.slug,
    status: 'failed',
    code: error.code,
    message: error.message,
  };
}

async function ensureBook(
  services: DemoContentServices,
  book: DemoBook,
): Promise<DemoArtefactOutcome> {
  const library = services.knowledge.library;
  const base = { workspace: book.workspace, kind: book.kind, key: book.input.slug } as const;
  const existing = await library.get(services.ctx, book.input.slug);
  if (existing.ok) {
    return { ...base, status: 'present' };
  }
  if (existing.error.code !== 'not_found') {
    return failed(book, existing.error);
  }
  const saved = await library.save(services.ctx, book.input);
  if (saved.ok) {
    return { ...base, status: 'created' };
  }
  if (saved.error.code === 'conflict') {
    return { ...base, status: 'present' };
  }
  return failed(book, saved.error);
}

/** Writes the demo content that belongs to one workspace and reports what each item came to. */
export async function seedDemoContent(
  workspace: string,
  services: DemoContentServices,
): Promise<readonly DemoArtefactOutcome[]> {
  const outcomes: DemoArtefactOutcome[] = [];
  for (const book of DEMO_BOOKS) {
    if (book.workspace === workspace) {
      outcomes.push(await ensureBook(services, book));
    }
  }
  for (const missing of MISSING_ARTEFACTS) {
    if (missing.workspace === workspace) {
      outcomes.push({
        workspace,
        kind: missing.kind,
        key: missing.key,
        status: 'unavailable',
        reason: missing.reason,
      });
    }
  }
  return outcomes;
}
