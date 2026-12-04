// SPDX-License-Identifier: Apache-2.0
// Ticket flavour validation, key normalisation and registry indexing.

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import {
  TicketFlavour,
  validate,
  type FlavourSection,
  type TicketFlavour as TicketFlavourType,
} from '@ambrosio/schemas';

const FLAVOUR_KEY_PATTERN = /^[a-z0-9-]+\/[a-z0-9-]+$/;

/** Validates and normalises a raw flavour document. */
export function validateFlavour(raw: unknown): Result<TicketFlavourType, AppError> {
  const prepared = prepareFlavourRaw(raw);
  if (!prepared.ok) {
    return prepared;
  }
  return validate(TicketFlavour, prepared.value);
}

/** Ensures a flavour key uses the profile/name namespace; bare names default to core. */
export function normaliseFlavourKey(key: string): Result<string, AppError> {
  const trimmed = key.trim();
  const withProfile = trimmed.includes('/') ? trimmed : `core/${trimmed}`;
  if (!FLAVOUR_KEY_PATTERN.test(withProfile)) {
    return err(appError('validation_failed', 'flavour key must match profile/name pattern'));
  }
  return ok(withProfile);
}

export type FlavourRegistryIndex = {
  readonly byKeyVersion: ReadonlyMap<string, TicketFlavourType>;
  readonly byKey: ReadonlyMap<string, readonly TicketFlavourType[]>;
};

export class FlavourRegistry {
  private readonly index: FlavourRegistryIndex;

  private constructor(index: FlavourRegistryIndex) {
    this.index = index;
  }

  /** Indexes flavours by key and version; rejects duplicate key@version pairs. */
  static build(flavours: readonly TicketFlavourType[]): Result<FlavourRegistry, AppError> {
    const byKeyVersion = new Map<string, TicketFlavourType>();
    const byKey = new Map<string, TicketFlavourType[]>();
    for (const flavour of flavours) {
      const id = flavourId(flavour.metadata.key, flavour.metadata.version);
      if (byKeyVersion.has(id)) {
        return err(appError('conflict', `duplicate flavour ${id}`));
      }
      byKeyVersion.set(id, flavour);
      const list = byKey.get(flavour.metadata.key) ?? [];
      list.push(flavour);
      byKey.set(flavour.metadata.key, list);
    }
    for (const list of byKey.values()) {
      list.sort((left, right) => compareSemVer(right.metadata.version, left.metadata.version));
    }
    return ok(
      new FlavourRegistry({
        byKeyVersion,
        byKey: new Map(
          [...byKey.entries()].map(([key, versions]) => [key, Object.freeze([...versions])]),
        ),
      }),
    );
  }

  get(key: string, version: string): Result<TicketFlavourType, AppError> {
    const entry = this.index.byKeyVersion.get(flavourId(key, version));
    if (entry === undefined) {
      return err(appError('not_found', `flavour ${flavourId(key, version)} not found`));
    }
    return ok(entry);
  }

  latest(key: string): Result<TicketFlavourType, AppError> {
    const versions = this.index.byKey.get(key);
    if (versions === undefined || versions.length === 0) {
      return err(appError('not_found', `flavour ${key} not found`));
    }
    const newest = versions[0];
    if (newest === undefined) {
      return err(appError('not_found', `flavour ${key} not found`));
    }
    return ok(newest);
  }

  /** Groups flavours by profile prefix with the active profile listed first. */
  groupByProfile(activeProfile: string): ReadonlyMap<string, readonly TicketFlavourType[]> {
    const grouped = new Map<string, TicketFlavourType[]>();
    for (const flavour of this.index.byKeyVersion.values()) {
      const profile = profilePrefix(flavour.metadata.key);
      const list = grouped.get(profile) ?? [];
      list.push(flavour);
      grouped.set(profile, list);
    }
    for (const list of grouped.values()) {
      list.sort((left, right) => left.metadata.key.localeCompare(right.metadata.key));
    }
    const ordered = new Map<string, readonly TicketFlavourType[]>();
    const active = grouped.get(activeProfile);
    if (active !== undefined) {
      ordered.set(activeProfile, Object.freeze([...active]));
    }
    const profiles = [...grouped.keys()].sort((left, right) => left.localeCompare(right));
    for (const profile of profiles) {
      if (profile === activeProfile) {
        continue;
      }
      const list = grouped.get(profile);
      if (list !== undefined) {
        ordered.set(profile, Object.freeze([...list]));
      }
    }
    return ordered;
  }
}

export function flavourId(key: string, version: string): string {
  return `${key}@${version}`;
}

export function profilePrefix(key: string): string {
  const slash = key.indexOf('/');
  return slash === -1 ? key : key.slice(0, slash);
}

export function sectionKey(section: FlavourSection): string {
  if ('id' in section) {
    return section.id;
  }
  return section.key;
}

function prepareFlavourRaw(raw: unknown): Result<unknown, AppError> {
  if (typeof raw !== 'object' || raw === null) {
    return err(appError('validation_failed', 'flavour must be an object'));
  }
  const record = { ...(raw as Record<string, unknown>) };
  const metadata = record.metadata;
  if (typeof metadata !== 'object' || metadata === null) {
    return validate(TicketFlavour, raw);
  }
  const meta = { ...(metadata as Record<string, unknown>) };
  if (typeof meta.key === 'string') {
    const keyResult = normaliseFlavourKey(meta.key);
    if (!keyResult.ok) {
      return err(keyResult.error);
    }
    meta.key = keyResult.value;
  }
  if (typeof meta.extends === 'string') {
    const extendsResult = normaliseFlavourKey(meta.extends);
    if (!extendsResult.ok) {
      return err(extendsResult.error);
    }
    meta.extends = extendsResult.value;
  }
  record.metadata = meta;
  const spec = record.spec;
  if (typeof spec === 'object' && spec !== null) {
    const specRecord = { ...(spec as Record<string, unknown>) };
    if (Array.isArray(specRecord.sections)) {
      specRecord.sections = (specRecord.sections as unknown[]).map(normaliseSectionEntry);
    }
    record.spec = specRecord;
  }
  return ok(record);
}

function normaliseSectionEntry(section: unknown): unknown {
  if (typeof section !== 'object' || section === null) {
    return section;
  }
  const entry = { ...(section as Record<string, unknown>) };
  if (typeof entry.id === 'string' && entry.key === undefined && entry.id !== 'featureFlagPlan') {
    entry.key = entry.id;
    delete entry.id;
  }
  return entry;
}

function compareSemVer(left: string, right: string): number {
  const leftParts = left.split('.').map((part) => Number.parseInt(part, 10));
  const rightParts = right.split('.').map((part) => Number.parseInt(part, 10));
  for (let index = 0; index < 3; index += 1) {
    const leftValue = leftParts[index] ?? 0;
    const rightValue = rightParts[index] ?? 0;
    if (leftValue !== rightValue) {
      return leftValue - rightValue;
    }
  }
  return 0;
}
