// SPDX-License-Identifier: Apache-2.0
/** Library: shelves, collections, tags, facets, project mounts and the book reader. */

import { BOOK_SHELVES, type BookShelf, type LibraryBookSummary } from '@ambrosio/schemas';
import { useState } from 'react';
import { Link, useParams } from 'react-router';

import { useLibraryBooks, useMountProjectBook } from '../../api/hooks/knowledge';
import { useProjects } from '../../api/hooks/projects';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogFooter } from '../../components/ui/dialog';
import { EmptyState } from '../../components/ui/empty-state';
import { Input } from '../../components/ui/input';
import { Skeleton } from '../../components/ui/skeleton';
import { Tabs, TabsList, TabsTrigger } from '../../components/ui/tabs';
import { useWorkspacePath } from '../../lib/workspace-path';
import { BookReaderPane } from './book-reader-pane';
import { shelfKey } from './shelf-key';

type MountAccess = 'read_only' | 'read_write';

const ALL_SHELVES = 'all';

type MountDialogProps = {
  readonly book: LibraryBookSummary | undefined;
  readonly onClose: () => void;
};

function MountDialog({ book, onClose }: MountDialogProps): React.JSX.Element {
  const projectsQuery = useProjects({ limit: 100 });
  const mount = useMountProjectBook();
  const [projectSlug, setProjectSlug] = useState('');
  const [access, setAccess] = useState<MountAccess>('read_only');
  const [message, setMessage] = useState<string | undefined>();
  const projects = projectsQuery.data?.items ?? [];

  const handleMount = async (): Promise<void> => {
    if (book === undefined || projectSlug.length === 0) {
      return;
    }
    setMessage(undefined);
    try {
      await mount.mutateAsync({ slug: projectSlug, key: book.key, access });
      onClose();
    } catch {
      setMessage('The book could not be mounted.');
    }
  };

  return (
    <Dialog
      open={book !== undefined}
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
    >
      <DialogContent
        title="Mount on project"
        description="A mount is a reference to the book. It does not copy content and always follows the latest revision."
        testId="library-mount-dialog"
      >
        <div className="stack" data-gap="3">
          <label className="stack" data-gap="1">
            <span className="field-label">Project</span>
            <select
              className="input"
              data-testid="library-mount-project"
              value={projectSlug}
              onChange={(event) => {
                setProjectSlug(event.target.value);
              }}
            >
              <option value="">Choose a project</option>
              {projects.map((project) => (
                <option key={project.id} value={project.slug}>
                  {project.title}
                </option>
              ))}
            </select>
          </label>
          <label className="stack" data-gap="1">
            <span className="field-label">Access</span>
            <select
              className="input"
              data-testid="library-mount-access"
              value={access}
              onChange={(event) => {
                setAccess(event.target.value as MountAccess);
              }}
            >
              <option value="read_only">Read only</option>
              <option value="read_write">Read and write</option>
            </select>
          </label>
          {message !== undefined ? (
            <p role="alert" data-testid="library-mount-error">
              {message}
            </p>
          ) : null}
        </div>
        <DialogFooter>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            data-testid="library-mount-confirm"
            disabled={projectSlug.length === 0}
            loading={mount.isPending}
            onClick={() => {
              void handleMount();
            }}
          >
            Mount
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function LibraryPage(): React.JSX.Element {
  const workspacePath = useWorkspacePath();
  const params = useParams();
  const bookSlug = params['bookSlug'];
  const [shelf, setShelf] = useState<BookShelf | typeof ALL_SHELVES>(ALL_SHELVES);
  const [collection, setCollection] = useState('');
  const [tag, setTag] = useState('');
  const [facet, setFacet] = useState('');
  const [mountBook, setMountBook] = useState<LibraryBookSummary | undefined>();

  const query = useLibraryBooks({
    limit: 50,
    ...(shelf !== ALL_SHELVES ? { shelf } : {}),
    ...(collection.length > 0 ? { collection } : {}),
    ...(tag.length > 0 ? { tag } : {}),
    ...(facet.trim().length > 0 ? { facet: facet.trim() } : {}),
  });
  const books = query.data?.pages.flatMap((page) => page.items) ?? [];
  const collections = [...new Set(books.flatMap((book) => book.collections))];
  const tags = [...new Set(books.flatMap((book) => book.tags))];

  return (
    <div className="stack" data-gap="4" data-testid="library-page">
      <h1>Library</h1>
      <Tabs
        value={shelf === ALL_SHELVES ? ALL_SHELVES : shelfKey(shelf)}
        onValueChange={(value) => {
          setShelf(BOOK_SHELVES.find((candidate) => shelfKey(candidate) === value) ?? ALL_SHELVES);
        }}
      >
        <TabsList aria-label="Shelves">
          <TabsTrigger value={ALL_SHELVES} testId="library-shelf-all">
            All shelves
          </TabsTrigger>
          {BOOK_SHELVES.map((name) => (
            <TabsTrigger
              key={name}
              value={shelfKey(name)}
              testId={`library-shelf-${shelfKey(name)}`}
            >
              {name}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>
      <div className="cluster" data-gap="3">
        <label className="cluster" data-gap="2">
          <span className="field-label">Collection</span>
          <select
            className="input"
            data-testid="library-filter-collection"
            value={collection}
            onChange={(event) => {
              setCollection(event.target.value);
            }}
          >
            <option value="">Any</option>
            {collections.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <label className="cluster" data-gap="2">
          <span className="field-label">Tag</span>
          <select
            className="input"
            data-testid="library-filter-tag"
            value={tag}
            onChange={(event) => {
              setTag(event.target.value);
            }}
          >
            <option value="">Any</option>
            {tags.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <Input
          aria-label="Facet"
          placeholder="Facet"
          data-testid="library-filter-facet"
          value={facet}
          onChange={(event) => {
            setFacet(event.target.value);
          }}
        />
      </div>
      <div className="library-layout">
        {query.isLoading ? (
          <Skeleton />
        ) : query.isError ? (
          <p role="alert">Books could not be loaded.</p>
        ) : books.length === 0 ? (
          <EmptyState title="Empty shelf" description="No books match these filters." />
        ) : (
          <ul className="work-list stack" data-gap="2" data-testid="library-books">
            {books.map((book) => (
              <li
                key={book.key}
                className="work-row stack"
                data-gap="2"
                data-testid={`library-book-${book.key}`}
              >
                <div className="cluster" data-gap="2">
                  <Link to={workspacePath(`library/books/${encodeURIComponent(book.key)}`)}>
                    {book.title}
                  </Link>
                  <Badge tone="neutral">{book.kind}</Badge>
                  <span className="muted">{book.updatedAt}</span>
                </div>
                <div className="cluster" data-gap="2">
                  {book.tags.map((name) => (
                    <Badge key={name} tone="info">
                      {name}
                    </Badge>
                  ))}
                  <Button
                    size="sm"
                    data-testid={`library-mount-${book.key}`}
                    onClick={() => {
                      setMountBook(book);
                    }}
                  >
                    Mount on project
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
        {bookSlug !== undefined ? <BookReaderPane bookKey={bookSlug} /> : null}
      </div>
      <MountDialog
        book={mountBook}
        onClose={() => {
          setMountBook(undefined);
        }}
      />
    </div>
  );
}
