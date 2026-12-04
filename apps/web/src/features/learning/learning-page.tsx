// SPDX-License-Identifier: Apache-2.0
/** Learning home: digests, Dream and cards in tabs with a summary of pending proposals. */

import type { DreamRiskClass } from '@ambrosio/schemas';
import { useMemo } from 'react';
import { Link } from 'react-router';

import { useDreamRuns } from '../../api/hooks/learning';
import { Badge } from '../../components/ui/badge';
import { Card } from '../../components/ui/card';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs';
import { useWorkspacePath } from '../../lib/workspace-path';
import { CardsReview } from './cards-review';
import { DigestsPage } from './digests-page';
import { DreamPage, groupProposals } from './dream-page';

const REVIEW_CLASSES: readonly DreamRiskClass[] = ['B', 'C', 'D'];

export function LearningPage(): React.JSX.Element {
  const workspacePath = useWorkspacePath();
  const runs = useDreamRuns();

  const pending = useMemo(() => {
    const proposals = (runs.data?.pages ?? [])
      .flatMap((page) => page.items)
      .filter((run) => run.shadow !== true)
      .flatMap((run) => run.proposals ?? []);
    return groupProposals(proposals);
  }, [runs.data]);

  return (
    <div className="stack" data-gap="6" data-testid="learning-page">
      <h1>Learning</h1>
      <Card heading="Pending proposals" data-testid="learning-pending">
        <div className="cluster" data-gap="3" data-wrap="true">
          {REVIEW_CLASSES.map((riskClass) => (
            <Badge key={riskClass} data-testid={`learning-pending-${riskClass}`}>
              Class {riskClass}: {pending.get(riskClass)?.length ?? 0}
            </Badge>
          ))}
          <Link to={workspacePath('brain/proposals')}>Review proposals</Link>
        </div>
        <p className="muted" data-testid="learning-pending-auto">
          Class A: {pending.get('A')?.length ?? 0} applied automatically and logged.
        </p>
      </Card>
      <Tabs defaultValue="digests">
        <TabsList>
          <TabsTrigger value="digests" testId="learning-tab-digests">
            Digests
          </TabsTrigger>
          <TabsTrigger value="dream" testId="learning-tab-dream">
            Dream
          </TabsTrigger>
          <TabsTrigger value="cards" testId="learning-tab-cards">
            Cards
          </TabsTrigger>
        </TabsList>
        <TabsContent value="digests">
          <DigestsPage />
        </TabsContent>
        <TabsContent value="dream">
          <DreamPage />
        </TabsContent>
        <TabsContent value="cards">
          <CardsReview />
        </TabsContent>
      </Tabs>
    </div>
  );
}
