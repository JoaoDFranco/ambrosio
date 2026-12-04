// SPDX-License-Identifier: Apache-2.0
/** Builds in-app paths under the current workspace route prefix. */

import { useParams } from 'react-router';

import { getActiveWorkspaceSlug } from '../api/workspace';

/** Returns a builder that prefixes a workspace-relative path such as `brain/proposals`. */
export function useWorkspacePath(): (relative: string) => string {
  const params = useParams();
  const slug = params['slug'] ?? getActiveWorkspaceSlug();
  return (relative: string): string => {
    const trimmed = relative.replace(/^\/+/, '');
    return slug === undefined ? `/${trimmed}` : `/ws/${encodeURIComponent(slug)}/${trimmed}`;
  };
}
