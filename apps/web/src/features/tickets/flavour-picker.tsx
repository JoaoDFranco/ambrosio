// SPDX-License-Identifier: Apache-2.0
/** Flavour, site, project and parent item fields for new ticket drafts. */

/* eslint-disable react-refresh/only-export-components -- flavour detail helper is shared with the tickets screen */

import type { FlavourListResponse } from '@ambrosio/schemas';
import * as SelectPrimitive from '@radix-ui/react-select';
import { ChevronDown } from 'lucide-react';
import { useMemo } from 'react';

import { Field } from '../../components/ui/field';
import { Input } from '../../components/ui/input';

export type FlavourDisplayDetails = {
  readonly issueType: string;
  readonly workflow: string;
};

export type FlavourPickerProps = {
  readonly flavours: FlavourListResponse | undefined;
  readonly flavourKey: string;
  readonly onFlavourChange: (key: string) => void;
  readonly site: string;
  readonly onSiteChange: (site: string) => void;
  readonly project: string;
  readonly onProjectChange: (project: string) => void;
  readonly parentItemKey: string;
  readonly onParentItemChange: (value: string) => void;
  readonly detailsByKey?: Readonly<Record<string, FlavourDisplayDetails>>;
  readonly disabled?: boolean;
};

const NOT_REPORTED = 'not reported';

/** Lists issue type and workflow labels from GET /flavours when the API exposes them. */
export function buildFlavourDetailsFromList(
  flavours: FlavourListResponse | undefined,
): Readonly<Record<string, FlavourDisplayDetails>> {
  const map: Record<string, FlavourDisplayDetails> = {};
  for (const group of flavours?.items ?? []) {
    for (const flavour of group.flavours) {
      map[flavour.key] = {
        issueType: flavour.issueType ?? NOT_REPORTED,
        workflow: flavour.defaultWorkflow ?? NOT_REPORTED,
      };
    }
  }
  return map;
}

function resolveDetails(
  key: string,
  detailsByKey: Readonly<Record<string, FlavourDisplayDetails>> | undefined,
): FlavourDisplayDetails {
  const fromMap = detailsByKey?.[key];
  if (fromMap !== undefined) {
    return fromMap;
  }
  return { issueType: NOT_REPORTED, workflow: NOT_REPORTED };
}

export function FlavourPicker({
  flavours,
  flavourKey,
  onFlavourChange,
  site,
  onSiteChange,
  project,
  onProjectChange,
  parentItemKey,
  onParentItemChange,
  detailsByKey,
  disabled = false,
}: FlavourPickerProps): React.JSX.Element {
  const groups = useMemo(() => {
    const items = flavours?.items ?? [];
    const activeProfile = items.find((group) => group.active)?.profile;
    const ordered =
      activeProfile === undefined
        ? items
        : [
            ...items.filter((group) => group.profile === activeProfile),
            ...items.filter((group) => group.profile !== activeProfile),
          ];
    return ordered;
  }, [flavours?.items]);

  const selectedDetails = resolveDetails(flavourKey, detailsByKey);

  return (
    <div data-testid="flavour-picker" className="stack" data-gap="4">
      <fieldset className="stack" data-gap="3" disabled={disabled}>
        <legend>Flavour</legend>
        <Field label="Flavour" data-testid="flavour-select">
          <SelectPrimitive.Root
            value={flavourKey.length > 0 ? flavourKey : undefined}
            onValueChange={onFlavourChange}
            disabled={disabled || groups.length === 0}
          >
            <SelectPrimitive.Trigger className="select-trigger" aria-label="Flavour">
              <SelectPrimitive.Value placeholder="Choose a flavour…" />
              <SelectPrimitive.Icon aria-hidden="true">
                <ChevronDown focusable="false" />
              </SelectPrimitive.Icon>
            </SelectPrimitive.Trigger>
            <SelectPrimitive.Portal>
              <SelectPrimitive.Content className="select-content" position="popper">
                <SelectPrimitive.Viewport>
                  {groups.map((group) => (
                    <SelectPrimitive.Group key={group.profile}>
                      <SelectPrimitive.Label>{group.profile}</SelectPrimitive.Label>
                      {group.flavours.map((flavour) => {
                        const details = resolveDetails(flavour.key, detailsByKey);
                        const namespaced = `${flavour.key}@${flavour.version}`;
                        return (
                          <SelectPrimitive.Item
                            key={`${flavour.key}@${flavour.version}`}
                            value={flavour.key}
                            className="select-item"
                          >
                            <SelectPrimitive.ItemText>
                              {`${namespaced} — issue type ${details.issueType}, workflow ${details.workflow}`}
                            </SelectPrimitive.ItemText>
                          </SelectPrimitive.Item>
                        );
                      })}
                    </SelectPrimitive.Group>
                  ))}
                </SelectPrimitive.Viewport>
              </SelectPrimitive.Content>
            </SelectPrimitive.Portal>
          </SelectPrimitive.Root>
        </Field>
        {flavourKey.length > 0 ? (
          <p className="muted">
            Selected {flavourKey} — issue type {selectedDetails.issueType}, workflow{' '}
            {selectedDetails.workflow}
          </p>
        ) : null}
      </fieldset>
      <div className="stack" data-gap="3">
        <label className="stack" data-gap="1">
          <span>Provider site</span>
          <Input
            value={site}
            onChange={(event) => {
              onSiteChange(event.target.value);
            }}
            disabled={disabled}
          />
        </label>
        <label className="stack" data-gap="1">
          <span>Target project</span>
          <Input
            value={project}
            onChange={(event) => {
              onProjectChange(event.target.value);
            }}
            disabled={disabled}
          />
        </label>
        <label className="stack" data-gap="1">
          <span>Parent item (optional)</span>
          <Input
            value={parentItemKey}
            onChange={(event) => {
              onParentItemChange(event.target.value);
            }}
            disabled={disabled}
          />
        </label>
      </div>
    </div>
  );
}
