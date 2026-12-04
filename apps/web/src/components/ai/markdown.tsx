// SPDX-License-Identifier: Apache-2.0
/** Sanitised Markdown for AI artifacts. */

import { Children, isValidElement, type ComponentPropsWithoutRef, type ReactElement } from 'react';
import MarkdownLib, { defaultUrlTransform, type ExtraProps } from 'react-markdown';
import rehypeSanitize from 'rehype-sanitize';
import remarkGfm from 'remark-gfm';

import { CodeBlock } from './code-block.js';
import { ReferenceChips, type ChipReference } from './reference-chips.js';

const BLOCKED_PROTOCOL = /^(javascript|data|vbscript):/i;

function sanitizeUrl(url: string): string {
  const trimmed = url.trim();
  if (BLOCKED_PROTOCOL.test(trimmed)) {
    return '';
  }
  return defaultUrlTransform(trimmed);
}

function isExternalLink(href: string): boolean {
  if (href.startsWith('/') && !href.startsWith('//')) {
    return false;
  }
  if (href.startsWith('#')) {
    return false;
  }
  try {
    const resolved = new URL(href, window.location.origin);
    return resolved.origin !== window.location.origin;
  } catch {
    return true;
  }
}

function isSameOriginImage(src: string): boolean {
  if (src.startsWith('/') && !src.startsWith('//')) {
    return true;
  }
  try {
    const resolved = new URL(src, window.location.origin);
    return resolved.origin === window.location.origin;
  } catch {
    return false;
  }
}

type MarkdownBaseProps = {
  source: string;
};

type MarkdownWithReferencesProps = MarkdownBaseProps & {
  references: readonly ChipReference[];
  onOpenReference: (reference: ChipReference) => void;
};

export type MarkdownProps = MarkdownBaseProps | MarkdownWithReferencesProps;

function hasReferences(props: MarkdownProps): props is MarkdownWithReferencesProps {
  return 'references' in props;
}

type MarkdownAnchorProps = ComponentPropsWithoutRef<'a'> & ExtraProps;

function MarkdownAnchor({ href, children, node, ...rest }: MarkdownAnchorProps): React.JSX.Element {
  void node;
  const safeHref = href ?? '';
  if (safeHref.length === 0 || BLOCKED_PROTOCOL.test(safeHref.trim())) {
    return <span>{children}</span>;
  }
  const external = isExternalLink(safeHref);
  return (
    <a href={safeHref} {...rest} rel={external ? 'noopener noreferrer' : rest.rel}>
      {children}
    </a>
  );
}

type MarkdownImageProps = ComponentPropsWithoutRef<'img'> & ExtraProps;

function MarkdownImage({ src, alt, node, ...rest }: MarkdownImageProps): React.JSX.Element {
  void node;
  const source = src ?? '';
  if (source.length === 0 || !isSameOriginImage(source)) {
    const label = alt !== undefined && alt.length > 0 ? alt : source;
    if (source.length === 0) {
      return <span>{label}</span>;
    }
    return (
      <a href={source} rel="noopener noreferrer">
        {label}
      </a>
    );
  }
  return <img src={source} alt={alt} {...rest} />;
}

type MarkdownPreProps = ComponentPropsWithoutRef<'pre'> & ExtraProps;

function codeTextFromChildren(children: ComponentPropsWithoutRef<'code'>['children']): string {
  if (typeof children === 'string') {
    return children.replace(/\n$/, '');
  }
  if (typeof children === 'number') {
    return String(children);
  }
  if (Array.isArray(children)) {
    return children
      .map((part) => (typeof part === 'string' || typeof part === 'number' ? String(part) : ''))
      .join('')
      .replace(/\n$/, '');
  }
  return '';
}

function MarkdownPre({ children, node, ...rest }: MarkdownPreProps): React.JSX.Element {
  void node;
  const child = Children.toArray(children)[0];
  if (
    isValidElement(child) &&
    child.type === 'code' &&
    typeof child.props === 'object' &&
    child.props !== null
  ) {
    const codeProps = child.props as ReactElement<ComponentPropsWithoutRef<'code'>>['props'];
    const className = typeof codeProps.className === 'string' ? codeProps.className : '';
    const match = /language-([\w-]+)/.exec(className);
    const language = match?.[1];
    const code = codeTextFromChildren(codeProps.children);
    return <CodeBlock code={code} language={language} />;
  }
  return <pre {...rest}>{children}</pre>;
}

export function Markdown(props: MarkdownProps): React.JSX.Element {
  return (
    <div className="markdown">
      <MarkdownLib
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[rehypeSanitize]}
        urlTransform={sanitizeUrl}
        components={{
          a: MarkdownAnchor,
          img: MarkdownImage,
          pre: MarkdownPre,
        }}
      >
        {props.source}
      </MarkdownLib>
      {hasReferences(props) ? (
        <ReferenceChips references={props.references} onOpen={props.onOpenReference} />
      ) : null}
    </div>
  );
}
