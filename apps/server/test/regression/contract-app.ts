// SPDX-License-Identifier: Apache-2.0
// The production container composed over in-memory fakes and mounted on the HTTP application, so a
// regression check can send requests through the real routing, security and validation layers
// without a network or a database.

import type { FastifyInstance } from 'fastify';

import { API_V2_WORKSPACE_PREFIX, type ApiRoute } from '@ambrosio/schemas';

import { buildContainer, type Container } from '../../src/container.js';
import { createHttpApp } from '../../src/http/app.js';
import { prepareWebDist } from '../../src/http/test-support.js';
import { registerAllRoutes } from '../../src/routes/index.js';
import {
  createServerFakes,
  createTempHome,
  loadTestConfig,
  registerTestWorkspaces,
  type TempHome,
} from '../../src/test-support/server-fakes.js';

export const CONTRACT_PORT = 4318;
export const CONTRACT_WORKSPACE = 'acme-core';

export type ContractResponse = {
  readonly status: number;
  readonly contentType: string;
  readonly body: unknown;
};

export type ContractApp = {
  readonly app: FastifyInstance;
  readonly container: Container;
  readonly bearer: string;
  /** Sends one request to a workspace route as the authenticated local session. */
  request(method: ApiRoute['method'], path: string, body?: unknown): Promise<ContractResponse>;
  close(): Promise<void>;
};

function parseBody(text: string): unknown {
  if (text === '') {
    return null;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

/** Builds the application over fakes; the caller closes it. */
export async function createContractApp(): Promise<ContractApp> {
  const temp: TempHome = await createTempHome();
  try {
    const config = await loadTestConfig(temp.home);
    const fakes = createServerFakes();
    await registerTestWorkspaces(fakes.files, temp.home, [CONTRACT_WORKSPACE]);
    const built = await buildContainer(config, fakes.overrides);
    if (!built.ok) {
      throw new Error(`the container did not build: ${built.error.message}`);
    }
    const container = built.value;
    const provisioned = await container.session.provisionSessionToken(CONTRACT_WORKSPACE);
    if (!provisioned.ok) {
      await container.close();
      throw new Error('the session token was not provisioned');
    }
    const app = await createHttpApp({
      port: CONTRACT_PORT,
      webDistDir: await prepareWebDist(),
      logger: container.logger,
      clock: container.slots.clock,
      ids: container.ids,
      randomBytes: container.slots.randomBytes,
      actor: container.actor,
      supervisor: container.supervisor,
      sessionManager: container.sessionManager,
      registerRoutes: (instance) => {
        registerAllRoutes(instance, container);
      },
    });
    await app.ready();
    const bearer = provisioned.value;
    return {
      app,
      container,
      bearer,
      request: async (method, path, body) => {
        const response = await app.inject({
          method,
          url: `${API_V2_WORKSPACE_PREFIX.replace(':wsSlug', CONTRACT_WORKSPACE)}${path}`,
          headers: { host: `127.0.0.1:${CONTRACT_PORT}`, authorization: `Bearer ${bearer}` },
          ...(body === undefined ? {} : { payload: body as object }),
        });
        return {
          status: response.statusCode,
          contentType: String(response.headers['content-type'] ?? ''),
          body: parseBody(response.body),
        };
      },
      close: async () => {
        try {
          await app.close();
        } finally {
          try {
            await container.close();
          } finally {
            await temp.remove();
          }
        }
      },
    };
  } catch (error) {
    await temp.remove();
    throw error;
  }
}
