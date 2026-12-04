// SPDX-License-Identifier: Apache-2.0
/** Console UI primitives. Styled via design tokens only. */

export type SkeletonProps = {
  lines?: number;
  width?: string;
  testId?: string;
};

export function Skeleton({ lines = 1, width, testId }: SkeletonProps): React.JSX.Element {
  const lineCount = Math.max(1, lines);

  return (
    <div aria-busy="true" data-testid={testId}>
      <span className="sr-only">Loading</span>
      <div className="stack" data-gap="2" aria-hidden="true">
        {Array.from({ length: lineCount }, (_, index) => (
          <span
            key={index}
            className="skeleton"
            style={{
              width: width ?? (index === lineCount - 1 && lineCount > 1 ? '70%' : '100%'),
              height: 'var(--fs-base)',
            }}
          />
        ))}
      </div>
    </div>
  );
}
