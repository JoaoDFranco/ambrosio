// SPDX-License-Identifier: Apache-2.0
/** Ingest: structured form, file upload or pasted text, then the proposals it produced. */

import { assertNever } from '@ambrosio/kernel';
import { useState } from 'react';
import { Link } from 'react-router';

import { isApiError } from '../../api/errors';
import { useIngest, useIngestProposals } from '../../api/hooks/knowledge';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs';
import { Textarea } from '../../components/ui/textarea';
import { useWorkspacePath } from '../../lib/workspace-path';

export const INGEST_TAB_KEYS = ['form', 'upload', 'paste'] as const;
type IngestTabKey = (typeof INGEST_TAB_KEYS)[number];

const TAB_LABELS: Readonly<Record<IngestTabKey, string>> = {
  form: 'Form',
  upload: 'Upload',
  paste: 'Paste',
};

const RESTRICTED_MESSAGE =
  'This content is classified restricted and was refused. Nothing was stored, and the text is not shown here.';

type Outcome =
  | { readonly kind: 'idle' }
  | { readonly kind: 'accepted'; readonly id: string; readonly status: string }
  | { readonly kind: 'restricted' }
  | { readonly kind: 'failed'; readonly message: string };

function isRestrictedRefusal(error: unknown): boolean {
  if (!isApiError(error)) {
    return false;
  }
  if (error.details?.['classification'] === 'restricted') {
    return true;
  }
  return /restricted/i.test(`${error.title} ${error.detail ?? ''}`);
}

function textFile(name: string, text: string): File {
  return new File([text], name, { type: 'text/markdown' });
}

function safeFileName(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `${slug.length > 0 ? slug : 'note'}.md`;
}

export function IngestPage(): React.JSX.Element {
  const workspacePath = useWorkspacePath();
  const ingest = useIngest();
  const [tab, setTab] = useState<IngestTabKey>('form');
  const [title, setTitle] = useState('');
  const [formBody, setFormBody] = useState('');
  const [note, setNote] = useState('');
  const [pasted, setPasted] = useState('');
  const [file, setFile] = useState<File | undefined>();
  const [outcome, setOutcome] = useState<Outcome>({ kind: 'idle' });

  const ingestId = outcome.kind === 'accepted' ? outcome.id : undefined;
  const proposalsQuery = useIngestProposals(ingestId);
  const proposals = proposalsQuery.data?.pages.flatMap((page) => page.items) ?? [];

  const buildFile = (): File | undefined => {
    switch (tab) {
      case 'form':
        return formBody.trim().length === 0
          ? undefined
          : textFile(
              safeFileName(title),
              title.trim().length > 0 ? `# ${title.trim()}\n\n${formBody}` : formBody,
            );
      case 'upload':
        return file;
      case 'paste':
        return pasted.trim().length === 0 ? undefined : textFile('pasted.md', pasted);
      default:
        return assertNever(tab);
    }
  };

  const candidate = buildFile();

  const clearInputs = (): void => {
    setTitle('');
    setFormBody('');
    setNote('');
    setPasted('');
    setFile(undefined);
  };

  const handleSubmit = async (): Promise<void> => {
    const toSend = buildFile();
    if (toSend === undefined) {
      return;
    }
    try {
      const response = await ingest.mutateAsync({
        file: toSend,
        fields: note.trim().length > 0 ? { note: note.trim() } : {},
      });
      if (/restricted|refused/i.test(response.status)) {
        clearInputs();
        setOutcome({ kind: 'restricted' });
        return;
      }
      setOutcome({ kind: 'accepted', id: response.id, status: response.status });
    } catch (error) {
      if (isRestrictedRefusal(error)) {
        clearInputs();
        setOutcome({ kind: 'restricted' });
      } else {
        setOutcome({ kind: 'failed', message: 'The ingest could not be started.' });
      }
    }
  };

  return (
    <div className="stack" data-gap="4" data-testid="ingest-page">
      <h1>Ingest</h1>
      <Tabs
        value={tab}
        onValueChange={(value) => {
          setTab(value as IngestTabKey);
        }}
      >
        <TabsList>
          {INGEST_TAB_KEYS.map((key) => (
            <TabsTrigger key={key} value={key} testId={`ingest-tab-${key}`}>
              {TAB_LABELS[key]}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value="form">
          <label className="stack" data-gap="1">
            <span className="field-label">Title</span>
            <Input
              data-testid="ingest-title"
              value={title}
              onChange={(event) => {
                setTitle(event.target.value);
              }}
            />
          </label>
          <label className="stack" data-gap="1">
            <span className="field-label">Content</span>
            <Textarea
              data-testid="ingest-form-body"
              value={formBody}
              onChange={(event) => {
                setFormBody(event.target.value);
              }}
            />
          </label>
        </TabsContent>
        <TabsContent value="upload">
          <label className="stack" data-gap="1">
            <span className="field-label">File</span>
            <input
              type="file"
              data-testid="ingest-file"
              onChange={(event) => {
                setFile(event.target.files?.[0]);
              }}
            />
          </label>
        </TabsContent>
        <TabsContent value="paste">
          <label className="stack" data-gap="1">
            <span className="field-label">Pasted text</span>
            <Textarea
              data-testid="ingest-paste"
              value={pasted}
              onChange={(event) => {
                setPasted(event.target.value);
              }}
            />
          </label>
        </TabsContent>
      </Tabs>
      <label className="stack" data-gap="1">
        <span className="field-label">Note (optional)</span>
        <Input
          data-testid="ingest-note"
          value={note}
          onChange={(event) => {
            setNote(event.target.value);
          }}
        />
      </label>
      <div className="cluster" data-gap="2">
        <Button
          variant="primary"
          data-testid="ingest-submit"
          disabled={candidate === undefined}
          loading={ingest.isPending}
          onClick={() => {
            void handleSubmit();
          }}
        >
          Submit
        </Button>
      </div>

      {outcome.kind === 'restricted' ? (
        <div role="alert" data-testid="ingest-restricted">
          {RESTRICTED_MESSAGE}
        </div>
      ) : null}
      {outcome.kind === 'failed' ? (
        <div role="alert" data-testid="ingest-error">
          {outcome.message}
        </div>
      ) : null}
      {outcome.kind === 'accepted' ? (
        <section
          className="stack"
          data-gap="2"
          data-testid="ingest-result"
          aria-label="Ingest result"
        >
          <p className="cluster" data-gap="2">
            <span>Classification and ingest status:</span>
            <Badge tone="info" data-testid="ingest-status">
              {outcome.status}
            </Badge>
          </p>
          {proposals.length === 0 ? (
            <p className="muted">No proposals yet.</p>
          ) : (
            <ul className="work-list stack" data-gap="2">
              {proposals.map((item) => (
                <li key={item.id} className="work-row" data-testid={`ingest-proposal-${item.id}`}>
                  <Link to={workspacePath('brain/proposals')}>{item.proposal.target}</Link>{' '}
                  <span className="muted">{item.proposal.rationale}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : null}
    </div>
  );
}
