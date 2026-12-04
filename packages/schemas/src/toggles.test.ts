// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import { SETTING_KEYS } from './settings';
import {
  LOCKED_POLICY_KEYS,
  TOGGLE_CATEGORIES,
  TOGGLE_KEYS,
  TOGGLES,
  TOGGLES_V2,
  TOGGLES_V2_KEYS,
  ToggleCategorySchema,
  isLockedToggle,
  isToggleModeOn,
} from './toggles';

/** Toggles that gate external writes; every one must default to off. */
const EXTERNAL_WRITE_TOGGLE_KEYS = [
  'tickets.writes.enabled',
  'github.posting.enabled',
  'github.prCreation.enabled',
  'slack.post',
  'review.others.post',
  'sql.execute',
  'ecosystem.apply',
  'prsync.commentBlockers',
  'intake.writeBack',
  'intake.externalQuestions',
  'slack.selfDmException',
] as const satisfies readonly (keyof typeof TOGGLES)[];

const V1_TOGGLE_DEFAULTS: Record<string, string> = {
  'tickets.writes.enabled': 'off',
  'github.prCreation.enabled': 'off',
  'github.posting.enabled': 'off',
  'runs.cloud.enabled': 'off',
  'brain.embeddings.enabled': 'off',
  'maintenance.schedule.enabled': 'off',
  'improver.enabled': 'off',
  'export.allowConfidential': 'off',
  'ecosystem.scan': 'on',
  'ecosystem.apply': 'off',
  'orchestrator.enabled': 'on',
  'intake.enabled': 'locked_on',
  'intake.attachments.content': 'off',
  'intake.externalQuestions': 'off',
  'intake.writeBack': 'off',
  'prsync.enabled': 'on',
  'prsync.commentBlockers': 'off',
  'retrieval.semantic': 'off',
  'retrieval.rerank': 'off',
  'mcp.server': 'off',
  'sweep.daily': 'on',
  'dream.enabled': 'shadow',
  'dream.autoApplyClassA': 'off',
  'models.local': 'on',
  'models.api': 'off',
  'explainers.freeform': 'off',
  'sql.execute': 'off',
  'slack.post': 'off',
  'slack.selfDmException': 'off',
  'agents.import': 'trial',
  'agents.scripts': 'off',
  'agents.catalogue.team': 'off',
  'bags.enabled': 'on',
  'bags.useCandidates': 'off',
  'bags.autoApplyMetadata': 'off',
  'review.others': 'on',
  'review.others.post': 'off',
  'review.others.execute': 'off',
  'review.others.disclosure': 'on',
  'learning.fromColleagueCode': 'off',
};

const V2_TOGGLE_DEFAULTS: Record<string, string> = {
  'supervisor.concurrentWorkspaces': 'off',
  'attention.ste100Contract': 'locked_on',
  'attention.focusShield': 'on',
  'truth.updateClassifier': 'on',
  'judges.close': 'on',
  'brain.federation.enabled': 'off',
  'brain.t3AutoRetirementProbe': 'off',
  'signals.enabled': 'on',
  'workspace.airgap': 'off',
  'retrieval.ppr': 'off',
  'security.skillSpectorGate': 'locked_on',
  'selfImprovement.enabled': 'off',
  'ui.hoverExplainer': 'on',
  'ui.verificationCockpit': 'on',
  'collab.multiplayerEnabled': 'off',
  'models.local.airgapSidecars': 'locked_on',
  'brain.causalDecisionGraph': 'on',
  'brain.allenAlgebra': 'locked_on',
  'models.finetune': 'off',
  'ingest.contextHeaders': 'locked_on',
  'ingest.dlqReplay': 'locked_on',
  'retrieval.shadowReindex': 'on',
  'projects.multiTeamRouting': 'locked_on',
  'admission.dualHorizonGate': 'locked_on',
  'admission.ephemeralMode': 'locked_on',
  'library.transferBookStudio': 'off',
};

describe('TOGGLES registry', () => {
  it('has exactly the 66 toggle keys with the documented defaults', () => {
    const expected = { ...V1_TOGGLE_DEFAULTS, ...V2_TOGGLE_DEFAULTS };
    expect(TOGGLE_KEYS).toHaveLength(66);
    expect(Object.keys(expected)).toHaveLength(66);
    expect([...TOGGLE_KEYS].sort()).toEqual(Object.keys(expected).sort());
    for (const [key, mode] of Object.entries(expected)) {
      expect(TOGGLES[key as keyof typeof TOGGLES].default).toBe(mode);
    }
  });

  it('exports exactly the 26 added toggle keys through TOGGLES_V2_KEYS', () => {
    expect(TOGGLES_V2_KEYS).toHaveLength(26);
    expect([...TOGGLES_V2_KEYS].sort()).toEqual(Object.keys(V2_TOGGLE_DEFAULTS).sort());
    for (const key of TOGGLES_V2_KEYS) {
      expect(TOGGLES[key]).toBe(TOGGLES_V2[key]);
    }
  });

  it('lists the nine added locked_on toggles beside intake.enabled as the only locked entries', () => {
    const locked = TOGGLE_KEYS.filter((key) => isLockedToggle(key)).sort();
    expect(locked).toEqual(
      [
        'intake.enabled',
        'attention.ste100Contract',
        'security.skillSpectorGate',
        'models.local.airgapSidecars',
        'brain.allenAlgebra',
        'ingest.contextHeaders',
        'ingest.dlqReplay',
        'projects.multiTeamRouting',
        'admission.dualHorizonGate',
        'admission.ephemeralMode',
      ].sort(),
    );
    for (const key of locked) {
      expect(TOGGLES[key].default).toBe('locked_on');
    }
    for (const key of TOGGLE_KEYS) {
      if (TOGGLES[key].default === 'locked_on') {
        expect(isLockedToggle(key)).toBe(true);
      }
    }
  });

  it('carries a plain category label and no section metadata on every entry', () => {
    for (const key of TOGGLE_KEYS) {
      const entry: Record<string, unknown> = TOGGLES[key];
      expect(Object.keys(entry).sort()).toEqual(['category', 'default', 'description', 'locked']);
      expect(TOGGLE_CATEGORIES as readonly string[]).toContain(entry['category']);
      expect(Value.Check(ToggleCategorySchema, entry['category'])).toBe(true);
      expect('section' in entry).toBe(false);
    }
  });

  it('lists the 19 toggle categories without duplicates and uses every one', () => {
    expect(TOGGLE_CATEGORIES).toHaveLength(19);
    expect(new Set(TOGGLE_CATEGORIES).size).toBe(19);
    const used = new Set<string>(TOGGLE_KEYS.map((key) => TOGGLES[key].category));
    for (const category of TOGGLE_CATEGORIES) {
      expect(used.has(category)).toBe(true);
    }
  });

  it('retires the cursor-only gateway lock and renames the ticket write switch', () => {
    expect(TOGGLE_KEYS as readonly string[]).not.toContain('gateway.cursorOnly');
    expect(TOGGLE_KEYS as readonly string[]).not.toContain('legacy.writes.enabled');
    expect(TOGGLES['tickets.writes.enabled'].default).toBe('off');
  });

  it('defaults local models to on', () => {
    expect(TOGGLES['models.local'].default).toBe('on');
  });

  it('never reuses a toggle key as a setting key', () => {
    const settingKeys = new Set<string>(SETTING_KEYS);
    for (const key of TOGGLE_KEYS) {
      expect(settingKeys.has(key)).toBe(false);
    }
  });

  it('isToggleModeOn is true for on and locked_on and false for off, shadow and trial', () => {
    expect(isToggleModeOn('on')).toBe(true);
    expect(isToggleModeOn('locked_on')).toBe(true);
    for (const mode of ['off', 'shadow', 'trial'] as const) {
      expect(isToggleModeOn(mode)).toBe(false);
    }
  });

  it('every external-write toggle defaults to off', () => {
    for (const key of EXTERNAL_WRITE_TOGGLE_KEYS) {
      expect(TOGGLES[key].default).toBe('off');
    }
  });

  it('breadth toggles that add outbound traffic, spend or a write path default off', () => {
    for (const key of [
      'brain.federation.enabled',
      'brain.t3AutoRetirementProbe',
      'selfImprovement.enabled',
      'library.transferBookStudio',
      'models.finetune',
      'collab.multiplayerEnabled',
      'supervisor.concurrentWorkspaces',
      'workspace.airgap',
      'retrieval.ppr',
    ] as const) {
      expect(TOGGLES[key].default).toBe('off');
    }
  });

  it('LOCKED_POLICY_KEYS equals exactly the three canonical locked policy keys', () => {
    expect(LOCKED_POLICY_KEYS).toEqual([
      'policies.externalWrites.requireApproval',
      'policies.classification.blockRestricted',
      'policies.gates.preventRemoval',
    ]);
  });
});
