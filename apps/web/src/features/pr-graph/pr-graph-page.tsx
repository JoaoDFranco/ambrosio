// SPDX-License-Identifier: Apache-2.0
/** PR dependency graph with an accessible table, a link form that refuses cycles and blocker notes. */

import { PR_DEPENDENCY_KINDS, type PrDependencyKind } from '@ambrosio/schemas';
import { useMemo, useState } from 'react';

import { useCreatePrDependency, usePrGraph } from '../../api/hooks/reviews';
import { PrGraph } from '../../components/graph/pr-graph';
import { Button } from '../../components/ui/button';
import { EmptyState } from '../../components/ui/empty-state';
import { Field } from '../../components/ui/field';
import { Skeleton } from '../../components/ui/skeleton';
import { dependencyTarget, graphDependencies, prRef } from '../prs/pr-derivations';

const CYCLE_MESSAGE = 'this link would create a cycle';

function isDependencyKind(value: string): value is PrDependencyKind {
  return (PR_DEPENDENCY_KINDS as readonly string[]).includes(value);
}

/** Renders the PR graph screen. */
export function PrGraphPage(): React.JSX.Element {
  const graphQuery = usePrGraph();
  const createDependency = useCreatePrDependency();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [fromPr, setFromPr] = useState('');
  const [toPr, setToPr] = useState('');
  const [kind, setKind] = useState<PrDependencyKind>('stacked_on');
  const [formError, setFormError] = useState<string | null>(null);

  const nodes = useMemo(() => graphQuery.data?.nodes ?? [], [graphQuery.data]);
  const dependencies = useMemo(() => graphDependencies(nodes), [nodes]);
  const refs = useMemo(() => nodes.map(prRef), [nodes]);
  const blocked = useMemo(() => nodes.filter((node) => node.blockedBy.length > 0), [nodes]);

  const canSubmit = fromPr.length > 0 && toPr.length > 0 && fromPr !== toPr;

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (!canSubmit) {
      return;
    }
    setFormError(null);
    createDependency.mutate(
      { fromPr, toPr, kind },
      {
        onSuccess: () => {
          setFromPr('');
          setToPr('');
        },
        onError: (error) => {
          setFormError(
            error.status === 409 && error.code === 'conflict' ? CYCLE_MESSAGE : error.title,
          );
        },
      },
    );
  };

  return (
    <div className="stack" data-gap="4" data-testid="pr-graph-page">
      <h1>PR graph</h1>
      {graphQuery.isLoading ? <Skeleton lines={4} /> : null}
      {graphQuery.isError ? (
        <div role="alert" className="stack" data-gap="2">
          <p>{graphQuery.error.title}</p>
          <Button
            type="button"
            size="sm"
            onClick={() => {
              void graphQuery.refetch();
            }}
          >
            Retry
          </Button>
        </div>
      ) : null}

      {graphQuery.data !== undefined ? (
        <>
          {nodes.length === 0 ? (
            <EmptyState title="No pull requests in the graph" />
          ) : (
            <PrGraph
              prs={nodes}
              dependencies={dependencies}
              selectedId={selectedId}
              onSelect={setSelectedId}
            />
          )}

          <section className="stack" data-gap="2" aria-label="Graph as a table">
            <h2>Nodes and edges</h2>
            <table data-testid="pr-graph-table">
              <caption className="sr-only">Pull requests and their dependency edges</caption>
              <thead>
                <tr>
                  <th scope="col">Pull request</th>
                  <th scope="col">Depends on</th>
                </tr>
              </thead>
              <tbody>
                {nodes.map((node) => {
                  const ref = prRef(node);
                  const outgoing = dependencies.filter((dependency) => dependency.from === ref);
                  return (
                    <tr
                      key={ref}
                      data-testid={`pr-node-${ref}`}
                      data-selected={selectedId === ref ? 'true' : 'false'}
                    >
                      <th scope="row">
                        <button
                          type="button"
                          className="link-button"
                          onClick={() => {
                            setSelectedId(ref);
                          }}
                        >
                          {ref}
                        </button>
                        <span className="muted"> {node.pr.title}</span>
                      </th>
                      <td>
                        {outgoing.length === 0 ? (
                          <span className="muted">none</span>
                        ) : (
                          <ul>
                            {outgoing.map((dependency) => {
                              const target = dependencyTarget(dependency) ?? '';
                              return (
                                <li
                                  key={`${target}-${dependency.kind}`}
                                  data-testid={`pr-edge-${ref}-${target}`}
                                >
                                  {dependency.kind} {target} ({dependency.status})
                                </li>
                              );
                            })}
                          </ul>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </section>

          <section
            className="stack"
            data-gap="2"
            aria-label="Blockers"
            data-testid="pr-graph-blockers"
          >
            <h2>Blockers</h2>
            {blocked.length === 0 ? (
              <p className="muted">No pull request is blocked.</p>
            ) : (
              <ul className="stack" data-gap="2">
                {blocked.map((node) => (
                  <li key={prRef(node)} data-testid={`pr-blockers-${prRef(node)}`}>
                    <strong>{prRef(node)}</strong>
                    <ul>
                      {node.blockedBy.map((reason) => (
                        <li key={reason}>{reason}</li>
                      ))}
                    </ul>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <form
            className="stack"
            data-gap="3"
            data-testid="pr-graph-link"
            aria-label="Link PRs"
            onSubmit={handleSubmit}
          >
            <h2>Link PRs</h2>
            <Field label="From">
              <select
                aria-label="From"
                value={fromPr}
                onChange={(event) => {
                  setFromPr(event.target.value);
                }}
              >
                <option value="">Select a pull request</option>
                {refs.map((ref) => (
                  <option key={ref} value={ref}>
                    {ref}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Kind">
              <select
                aria-label="Kind"
                value={kind}
                onChange={(event) => {
                  if (isDependencyKind(event.target.value)) {
                    setKind(event.target.value);
                  }
                }}
              >
                {PR_DEPENDENCY_KINDS.map((value) => (
                  <option key={value} value={value}>
                    {value.replaceAll('_', ' ')}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="To">
              <select
                aria-label="To"
                value={toPr}
                onChange={(event) => {
                  setToPr(event.target.value);
                }}
              >
                <option value="">Select a pull request</option>
                {refs.map((ref) => (
                  <option key={ref} value={ref}>
                    {ref}
                  </option>
                ))}
              </select>
            </Field>
            {formError !== null ? (
              <p role="alert" data-testid="pr-graph-link-error">
                {formError}
              </p>
            ) : null}
            <Button
              type="submit"
              variant="primary"
              disabled={!canSubmit}
              loading={createDependency.isPending}
            >
              Add link
            </Button>
          </form>
        </>
      ) : null}
    </div>
  );
}
