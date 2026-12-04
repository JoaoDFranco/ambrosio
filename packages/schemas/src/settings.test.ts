// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import { type SettingKey, SETTINGS, SETTING_KEYS, settingDefault } from './settings';
import { TOGGLE_KEYS } from './toggles';

const SETTING_DEFAULTS: Record<SettingKey, unknown> = {
  'runs.maxConcurrent': 2,
  'runs.reviewCapacityLimit': 3,
  'runs.maxConcurrentPerRepo': 1,
  'review.roundCap': 3,
  'intake.importedMinimumDepth': 'deep',
  'intake.budgets': {
    baseline: { minutes: 5, researchers: 1 },
    standard: { minutes: 15, researchers: 2 },
    deep: { minutes: 45, researchers: 4 },
  },
  'intake.standardAfterDays': 14,
  'intake.stalenessMinutes': 15,
  'intake.maxQuestionsPerRound': 7,
  'intake.maxRounds': 2,
  'bags.maxActivePerAgentLayer': 150,
  'bags.tokenBudgetPerStep': 1500,
  'discovery.maxCards': 20,
  'discovery.cardTokens': 100,
  'learning.revertWindowDays': 7,
  'learning.maxCandidatesPerPr': 3,
  'prsync.activeIntervalSec': 90,
  'prsync.idleIntervalMin': 15,
  'prsync.postMergeDays': 7,
  'sweep.at': '05:00',
  'dream.reviewCapMinutes': 15,
  'outbox.dailyPostLimit': 10,
  'approvals.ttlMinutes': 15,
  'ecosystem.unusedDays': 30,
  'retrieval.maxHops': 2,
  'harness.default': 'claude-code',
  'harness.allowed': ['cursor', 'claude-code', 'codex', 'gemini', 'opencode'],
  'harnesses.routingPolicy': 'benchmark_max',
  'tickets.provider': 'local_md',
  'jev.mode': 'local_openjev',
  'dream.executionModes': ['wake_catchup', 'manual'],
  'brain.pack.maxTokens': 6000,
  'brain.pack.maxUnits': 20,
  'brain.pack.coverageThreshold': 0.6,
  'retrieval.graphHops': 2,
  'retrieval.vectorQuantization': 'float32',
  'bags.halfLifeOutcomes': { personal: 8, team: 20, public: 30 },
  'bags.explorationShare': 0.1,
  'models.local.runtime': 'auto',
  'gate.qualityMode': 'shadow',
  'gate.netRegressionLimit': -2,
  'gate.dailyRemoteTokens': 13_000_000,
  'mcp.transport': 'stdio',
  'signals.consumers': ['local-jsonl'],
  'signals.defaultPolicy': 'P2_queue_draft',
  'admission.personalThreshold': 0.65,
  'admission.teamThreshold': 0.75,
  'supervisor.maxActivePools': 3,
  'supervisor.hibernateAfterMinutes': 20,
  'attention.maxProactiveP1PerDay': 2,
  'notification.osPopups': false,
  'notification.quietHours': { startMinutes: 1320, endMinutes: 420 },
  'signals.kafka.topicAllowlist': ['ops.*', 'ci.*', 'deploy.*', 'data.pipeline-alerts'],
};

describe('SETTINGS registry', () => {
  it('has exactly the 53 setting keys and every default passes its own schema', () => {
    expect(SETTING_KEYS).toHaveLength(53);
    expect([...SETTING_KEYS].sort()).toEqual(Object.keys(SETTING_DEFAULTS).sort());
    for (const key of SETTING_KEYS) {
      const entry = SETTINGS[key];
      expect(settingDefault(key)).toEqual(SETTING_DEFAULTS[key]);
      expect(Value.Check(entry.schema, entry.default)).toBe(true);
      expect(Value.Check(entry.schema, settingDefault(key))).toBe(true);
    }
  });

  it('prsync.activeIntervalSec rejects 59 and 121 and accepts 90', () => {
    const schema = SETTINGS['prsync.activeIntervalSec'].schema;
    expect(Value.Check(schema, 90)).toBe(true);
    expect(Value.Check(schema, 59)).toBe(false);
    expect(Value.Check(schema, 121)).toBe(false);
  });

  it('intake.importedMinimumDepth defaults to deep and intake.maxQuestionsPerRound is 7 with intake.maxRounds 2', () => {
    expect(settingDefault('intake.importedMinimumDepth')).toBe('deep');
    expect(settingDefault('intake.maxQuestionsPerRound')).toBe(7);
    expect(settingDefault('intake.maxRounds')).toBe(2);
  });

  it('attention.maxProactiveP1PerDay accepts 0 to 2 and rejects 3 and negatives', () => {
    const schema = SETTINGS['attention.maxProactiveP1PerDay'].schema;
    expect(Value.Check(schema, 0)).toBe(true);
    expect(Value.Check(schema, 2)).toBe(true);
    expect(Value.Check(schema, 3)).toBe(false);
    expect(Value.Check(schema, -1)).toBe(false);
  });

  it('harness.allowed defaults to every harness, rejects an empty list, unknown names and duplicates', () => {
    const schema = SETTINGS['harness.allowed'].schema;
    expect(Value.Check(schema, ['cursor'])).toBe(true);
    expect(Value.Check(schema, [])).toBe(false);
    expect(Value.Check(schema, ['cursor', 'unknown-harness'])).toBe(false);
    expect(Value.Check(schema, ['cursor', 'cursor'])).toBe(false);
  });

  it('harness.default accepts each of the five harness kinds and nothing else', () => {
    const schema = SETTINGS['harness.default'].schema;
    for (const kind of ['cursor', 'claude-code', 'codex', 'gemini', 'opencode']) {
      expect(Value.Check(schema, kind)).toBe(true);
    }
    expect(Value.Check(schema, 'other')).toBe(false);
  });

  it('gate.netRegressionLimit refuses 0 and -11 and accepts the whole -10 to -1 range', () => {
    const schema = SETTINGS['gate.netRegressionLimit'].schema;
    expect(Value.Check(schema, 0)).toBe(false);
    expect(Value.Check(schema, -11)).toBe(false);
    expect(Value.Check(schema, -1)).toBe(true);
    expect(Value.Check(schema, -10)).toBe(true);
  });

  it('gate.dailyRemoteTokens refuses a negative budget and accepts zero to stop remote calls', () => {
    const schema = SETTINGS['gate.dailyRemoteTokens'].schema;
    expect(Value.Check(schema, -1)).toBe(false);
    expect(Value.Check(schema, 0)).toBe(true);
  });

  it('tickets.provider accepts none, local_md and a provider id and rejects anything else', () => {
    const schema = SETTINGS['tickets.provider'].schema;
    for (const value of ['none', 'local_md', 'tracker-one']) {
      expect(Value.Check(schema, value)).toBe(true);
    }
    for (const value of ['', 'A', 'x', 'has space', '1tracker']) {
      expect(Value.Check(schema, value)).toBe(false);
    }
  });

  it('mcp.transport only accepts stdio', () => {
    const schema = SETTINGS['mcp.transport'].schema;
    expect(Value.Check(schema, 'stdio')).toBe(true);
    expect(Value.Check(schema, 'http')).toBe(false);
  });

  it('admission thresholds, coverage threshold and exploration share stay within their bounds', () => {
    expect(Value.Check(SETTINGS['admission.personalThreshold'].schema, 1.01)).toBe(false);
    expect(Value.Check(SETTINGS['admission.teamThreshold'].schema, -0.01)).toBe(false);
    expect(Value.Check(SETTINGS['brain.pack.coverageThreshold'].schema, 1)).toBe(true);
    expect(Value.Check(SETTINGS['bags.explorationShare'].schema, 0.51)).toBe(false);
    expect(Value.Check(SETTINGS['bags.explorationShare'].schema, 0.5)).toBe(true);
  });

  it('retrieval.graphHops allows 0 to 2 hops', () => {
    const schema = SETTINGS['retrieval.graphHops'].schema;
    expect(Value.Check(schema, 0)).toBe(true);
    expect(Value.Check(schema, 3)).toBe(false);
  });

  it('bags.halfLifeOutcomes needs all three layers as positive integers and no extra layer', () => {
    const schema = SETTINGS['bags.halfLifeOutcomes'].schema;
    expect(Value.Check(schema, { personal: 8, team: 20 })).toBe(false);
    expect(Value.Check(schema, { personal: 0, team: 20, public: 30 })).toBe(false);
    expect(Value.Check(schema, { personal: 8, team: 20, public: 30, extra: 1 })).toBe(false);
  });

  it('shares no key with the toggle registry', () => {
    const toggleKeys = new Set<string>(TOGGLE_KEYS);
    for (const key of SETTING_KEYS) {
      expect(toggleKeys.has(key)).toBe(false);
    }
  });
});
