// SPDX-License-Identifier: Apache-2.0
// Deterministic TicketSpec to GitHub-flavoured Markdown rendering.

import { appError, assertNever, err, ok, type Result } from '@ambrosio/kernel';
import type { FlavourSection, SectionFormat, TicketFlavour, TicketSpec } from '@ambrosio/schemas';

/** Default heading when a flavour section declares fields but no heading text. */
export const DEFAULT_FEATURE_FLAG_PLAN_HEADING = 'Feature flag plan';

/** Traceability footer is off by default; callers pass traceabilityFooter explicitly. */
export const TRACEABILITY_FOOTER_DEFAULT = false;

export type TicketMarkdownOptions = {
  readonly traceabilityFooter?: { readonly owner: string };
};

type AcceptanceCriterion = {
  readonly id: string;
  readonly text: string;
};

type SectionValue =
  string | readonly string[] | readonly AcceptanceCriterion[] | Readonly<Record<string, string>>;

type RenderFormat = SectionFormat | 'structured';

function sectionKey(section: FlavourSection): string {
  if ('key' in section) {
    return section.key;
  }
  return section.id;
}

function sectionHeading(section: FlavourSection): string {
  if ('heading' in section) {
    return section.heading;
  }
  return DEFAULT_FEATURE_FLAG_PLAN_HEADING;
}

function sectionFormat(section: FlavourSection): RenderFormat {
  if ('format' in section && section.format !== undefined) {
    return section.format;
  }
  if ('fields' in section) {
    return 'structured';
  }
  return 'paragraph';
}

function isSectionRequired(section: FlavourSection): boolean {
  return 'required' in section && section.required === true;
}

function readSectionValue(spec: TicketSpec, key: string): SectionValue | undefined {
  const raw = spec.sections[key];
  if (raw === undefined) {
    return undefined;
  }
  if (spec.origin === 'imported') {
    const wrapped = raw as { readonly value: SectionValue };
    return wrapped.value;
  }
  return raw as SectionValue;
}

function isRecordValue(value: SectionValue): value is Readonly<Record<string, string>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  return Object.values(value).every((entry) => typeof entry === 'string');
}

function isChecklistValue(value: SectionValue): value is readonly AcceptanceCriterion[] {
  if (!Array.isArray(value)) {
    return false;
  }
  return value.every(
    (entry) =>
      typeof entry === 'object' &&
      entry !== null &&
      typeof (entry as AcceptanceCriterion).id === 'string' &&
      typeof (entry as AcceptanceCriterion).text === 'string',
  );
}

function isStringArrayValue(value: SectionValue): value is readonly string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

function isEmptySectionValue(value: SectionValue | undefined): boolean {
  if (value === undefined) {
    return true;
  }
  if (typeof value === 'string') {
    return value.trim().length === 0;
  }
  if (Array.isArray(value)) {
    return value.length === 0;
  }
  if (isRecordValue(value)) {
    return Object.values(value).every((entry) => entry.trim().length === 0);
  }
  return true;
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function escapeMarkdownLine(line: string): string {
  const tabExpanded = line.replace(/\t/g, '    ');
  const leadingMatch = /^ {0,3}/.exec(tabExpanded);
  const leading = leadingMatch?.[0] ?? '';
  const rest = tabExpanded.slice(leading.length);

  if (rest.startsWith('```') || rest.startsWith('~~~')) {
    return `${leading}\\${rest.slice(0, 3)}${rest.slice(3)}`;
  }

  const ordered = /^(\d+)([.)])/.exec(rest);
  if (ordered !== null) {
    return `${leading}${ordered[1]}\\${ordered[2]}${rest.slice(ordered[0].length)}`;
  }

  if (/^=+\s*$/.test(rest) || /^-+\s*$/.test(rest) || /^_(?:\s*_){2,}\s*$/.test(rest)) {
    return `${leading}\\${rest.charAt(0)}${rest.slice(1)}`;
  }

  const first = rest.charAt(0);
  if (
    first === '#' ||
    first === '>' ||
    first === '-' ||
    first === '+' ||
    first === '*' ||
    first === '|' ||
    first === '<'
  ) {
    return `${leading}\\${rest}`;
  }
  return tabExpanded;
}

function escapeListItemFirstLine(line: string): string {
  const escaped = escapeMarkdownLine(line);
  if (/^\[[ xX]\]/.test(escaped)) {
    return `\\${escaped}`;
  }
  return escaped;
}

function escapeListItemBody(text: string): string {
  const lines = normalizeNewlines(text).split('\n');
  const [first, ...rest] = lines;
  const escapedFirst = escapeListItemFirstLine(first ?? '');
  if (rest.length === 0) {
    return escapedFirst;
  }
  const continuation = rest
    .map((line) => {
      const escaped = escapeMarkdownLine(line);
      return escaped.trim().length === 0 ? '' : `  ${escaped}`;
    })
    .join('\n');
  return `${escapedFirst}\n${continuation}`;
}

function normalizeParagraphBody(text: string): string {
  const lines = normalizeNewlines(text)
    .split('\n')
    .map((line) => line.trimEnd());
  const collapsed: string[] = [];
  let previousBlank = false;
  for (const line of lines) {
    const blank = line.trim().length === 0;
    if (blank && previousBlank) {
      continue;
    }
    collapsed.push(line);
    previousBlank = blank;
  }
  while (collapsed.length > 0 && collapsed[collapsed.length - 1]?.trim().length === 0) {
    collapsed.pop();
  }
  while (collapsed.length > 0 && collapsed[0]?.trim().length === 0) {
    collapsed.shift();
  }
  return collapsed.map((line) => escapeMarkdownLine(line)).join('\n');
}

type LinkReference = {
  readonly label: string;
  readonly url: string;
};

function isUrlReference(ref: string): boolean {
  return /^https?:\/\//i.test(ref) || /^mailto:/i.test(ref);
}

/**
 * A links-section entry renders as a link when it is a single line holding either a bare URL
 * or `label <url>`, with no whitespace or angle brackets inside the URL. Any other entry
 * renders as escaped list text.
 */
function parseLinkReference(ref: string): LinkReference | undefined {
  if (/[\r\n]/.test(ref)) {
    return undefined;
  }
  const trimmed = ref.trim();
  const labelled = /^(.*\S)\s+<([^\s<>]+)>$/.exec(trimmed);
  if (labelled !== null) {
    const label = labelled[1];
    const url = labelled[2];
    if (label === undefined || url === undefined || !isUrlReference(url)) {
      return undefined;
    }
    return { label, url };
  }
  if (/^[^\s<>]+$/.test(trimmed) && isUrlReference(trimmed)) {
    return { label: trimmed, url: trimmed };
  }
  return undefined;
}

function escapeLinkLabel(label: string): string {
  return label.replace(/[\\[\]`]/g, (char) => `\\${char}`);
}

function markdownLinkDestination(url: string): string {
  if (/[()]/.test(url)) {
    return `<${url}>`;
  }
  return url;
}

function renderLinkLine(ref: string): string {
  const link = parseLinkReference(ref);
  if (link !== undefined) {
    return `- [${escapeLinkLabel(link.label)}](${markdownLinkDestination(link.url)})`;
  }
  return `- ${escapeListItemBody(ref)}`;
}

function renderBullets(items: readonly string[]): string {
  return items.map((item) => `- ${escapeListItemBody(item)}`).join('\n');
}

function renderChecklist(items: readonly AcceptanceCriterion[]): string {
  return items.map((item) => `- [ ] ${escapeListItemBody(item.text)}`).join('\n');
}

function renderStructuredSection(
  fields: readonly string[],
  value: Readonly<Record<string, string>>,
): string {
  const lines: string[] = [];
  for (const field of fields) {
    const fieldValue = value[field];
    if (fieldValue === undefined || fieldValue.trim().length === 0) {
      continue;
    }
    lines.push(`- ${field}: ${escapeListItemBody(fieldValue)}`);
  }
  return lines.join('\n');
}

function sectionTypeMismatch(section: FlavourSection, format: RenderFormat): Result<string> {
  return err(
    appError('validation_failed', 'section value type mismatch', {
      section: sectionKey(section),
      format,
    }),
  );
}

function renderSectionBody(section: FlavourSection, value: SectionValue): Result<string> {
  const format = sectionFormat(section);
  switch (format) {
    case 'paragraph':
    case 'short': {
      if (typeof value !== 'string') {
        return sectionTypeMismatch(section, format);
      }
      return ok(normalizeParagraphBody(value));
    }
    case 'bullets': {
      if (!isStringArrayValue(value)) {
        return sectionTypeMismatch(section, format);
      }
      return ok(renderBullets(value));
    }
    case 'checklist': {
      if (!isChecklistValue(value)) {
        return sectionTypeMismatch(section, format);
      }
      return ok(renderChecklist(value));
    }
    case 'links': {
      if (!isStringArrayValue(value)) {
        return sectionTypeMismatch(section, format);
      }
      return ok(value.map((entry) => renderLinkLine(entry)).join('\n'));
    }
    case 'structured': {
      if (!('fields' in section) || !isRecordValue(value)) {
        return sectionTypeMismatch(section, format);
      }
      return ok(renderStructuredSection(section.fields, value));
    }
    default:
      return assertNever(format);
  }
}

function formatTitle(title: string, flavour: TicketFlavour): string {
  const prefix = flavour.spec.title.prefix;
  if (prefix === undefined || title.startsWith(prefix)) {
    return title;
  }
  return `${prefix}${title}`;
}

function joinBlocks(blocks: readonly string[]): string {
  return `${blocks.map((block) => block.trimEnd()).join('\n\n')}\n`;
}

function rejectMultilineField(field: string, value: string): Result<string> {
  if (/[\r\n]/.test(value)) {
    return err(
      appError('validation_failed', 'field must be a single line', {
        field,
      }),
    );
  }
  return ok(value);
}

/** Renders a ticket spec to GitHub-flavoured Markdown in flavour section order. */
export function renderTicketMarkdown(
  spec: TicketSpec,
  flavour: TicketFlavour,
  options?: TicketMarkdownOptions,
): Result<string> {
  const titleResult = rejectMultilineField('title', spec.title);
  if (!titleResult.ok) {
    return titleResult;
  }

  const blocks: string[] = [`# ${escapeMarkdownLine(formatTitle(titleResult.value, flavour))}`];

  for (const section of flavour.spec.sections) {
    const key = sectionKey(section);
    const value = readSectionValue(spec, key);
    if (isEmptySectionValue(value)) {
      if (isSectionRequired(section)) {
        return err(
          appError('validation_failed', 'required section is missing or empty', {
            section: key,
          }),
        );
      }
      continue;
    }

    const bodyResult = renderSectionBody(section, value as SectionValue);
    if (!bodyResult.ok) {
      return bodyResult;
    }
    const body = bodyResult.value;
    if (body.trim().length === 0) {
      if (isSectionRequired(section)) {
        return err(
          appError('validation_failed', 'required section is missing or empty', {
            section: key,
          }),
        );
      }
      continue;
    }

    blocks.push(`## ${sectionHeading(section)}\n\n${body}`);
  }

  if (options?.traceabilityFooter !== undefined) {
    const ownerResult = rejectMultilineField('owner', options.traceabilityFooter.owner);
    if (!ownerResult.ok) {
      return ownerResult;
    }
    blocks.push(`Drafted with Ambrosio, reviewed by ${escapeMarkdownLine(ownerResult.value)}`);
  }

  return ok(joinBlocks(blocks));
}
