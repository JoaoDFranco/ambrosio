// SPDX-License-Identifier: Apache-2.0
/** Run notes grouped by kind; agent HTML renders only inside the sandboxed frame. */

/* eslint-disable react-refresh/only-export-components -- note kind parsing is shared with the run page */

import { assertNever } from '@ambrosio/kernel';
import type { AddRunNoteRequest } from '@ambrosio/schemas';
import { useState } from 'react';

import { Markdown } from '../../components/ai/markdown';
import { SandboxedFrame } from '../../components/ai/sandboxed-frame';
import { Button } from '../../components/ui/button';
import { Textarea } from '../../components/ui/textarea';

export type RunNoteKind = AddRunNoteRequest['kind'];

export type RunNoteView = {
  readonly id: string;
  readonly kind: RunNoteKind;
  readonly body: string;
  readonly stepId?: string | undefined;
  readonly html?: string | undefined;
};

export type NotesPanelProps = {
  readonly notes: readonly RunNoteView[];
  readonly htmlEnabled: boolean;
  readonly adding: boolean;
  readonly onAddInstruction: (body: string) => void;
};

const NOTE_KINDS: readonly RunNoteKind[] = [
  'finding',
  'knowledge_gap',
  'question',
  'instruction',
  'decision',
];

export function parseNoteKind(value: unknown): RunNoteKind | null {
  return NOTE_KINDS.find((kind) => kind === value) ?? null;
}

function noteKindLabel(kind: RunNoteKind): string {
  switch (kind) {
    case 'finding':
      return 'Findings';
    case 'knowledge_gap':
      return 'Knowledge gaps';
    case 'question':
      return 'Questions';
    case 'instruction':
      return 'Instructions';
    case 'decision':
      return 'Decisions';
    default:
      return assertNever(kind);
  }
}

export function NotesPanel({
  notes,
  htmlEnabled,
  adding,
  onAddInstruction,
}: NotesPanelProps): React.JSX.Element {
  const [draft, setDraft] = useState('');
  return (
    <section className="stack" data-gap="3" data-testid="run-notes" aria-label="Notes">
      <h3>Notes</h3>
      {notes.length === 0 ? <p className="muted">No notes yet.</p> : null}
      {NOTE_KINDS.map((kind) => {
        const group = notes.filter((note) => note.kind === kind);
        if (group.length === 0) {
          return null;
        }
        return (
          <div key={kind} className="stack" data-gap="2" data-testid={`run-notes-${kind}`}>
            <h4>{noteKindLabel(kind)}</h4>
            <ul className="stack work-list" data-gap="2">
              {group.map((note) => (
                <li key={note.id} className="work-row stack" data-gap="1">
                  <Markdown source={note.body} />
                  {note.html !== undefined ? (
                    <SandboxedFrame
                      html={note.html}
                      title={`Agent note ${note.id}`}
                      enabled={htmlEnabled}
                      height={200}
                    />
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        );
      })}
      <div className="stack" data-gap="2">
        <Textarea
          aria-label="Instruction for the agents"
          value={draft}
          data-testid="run-note-input"
          onChange={(event) => {
            setDraft(event.target.value);
          }}
        />
        <div>
          <Button
            disabled={adding || draft.trim().length === 0}
            data-testid="run-note-add"
            onClick={() => {
              onAddInstruction(draft.trim());
              setDraft('');
            }}
          >
            Add instruction
          </Button>
        </div>
      </div>
    </section>
  );
}
