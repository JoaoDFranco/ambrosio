// SPDX-License-Identifier: Apache-2.0
// The default workspace provisioner: workspace databases are created and migrated by the command
// line, so the running server refuses to do it.

import type { WorkspaceProvisioner } from '@ambrosio/app-platform';
import { appError, err, type Result } from '@ambrosio/kernel';

const MESSAGE = 'Workspace databases are created and migrated with the ambrosio command line';

export class ExternalProvisioner implements WorkspaceProvisioner {
  provision(): Promise<Result<{ database: string; root: string }>> {
    return Promise.resolve(err(appError('unsupported', MESSAGE)));
  }

  migrate(): Promise<Result<void>> {
    return Promise.resolve(err(appError('unsupported', MESSAGE)));
  }
}
