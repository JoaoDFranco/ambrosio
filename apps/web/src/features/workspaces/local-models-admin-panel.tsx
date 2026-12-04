// SPDX-License-Identifier: Apache-2.0
/** Local models admin: loopback-only runtimes, pinned weights and hardware status. */

/* eslint-disable react-refresh/only-export-components -- exported helpers are part of the screen contract and are covered by its tests */

import { assertNever } from '@ambrosio/kernel';
import type { LocalModelProfile, ProbeLocalRuntimeResponse } from '@ambrosio/schemas';
import { Copy } from 'lucide-react';
import { useState } from 'react';

import { isApiError } from '../../api/errors';
import { useLocalModels, useProbeLocalRuntime } from '../../api/hooks/admin';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { Field } from '../../components/ui/field';
import { IconButton } from '../../components/ui/icon-button';
import { Input } from '../../components/ui/input';
import { Skeleton } from '../../components/ui/skeleton';
import { copyTextToClipboard } from '../../lib/clipboard';

export const MANAGED_RUNTIMES = ['ollama', 'mlx-lm', 'llama-cpp', 'vllm'] as const;
export type ManagedRuntime = (typeof MANAGED_RUNTIMES)[number];

const DEFAULT_ENDPOINTS: Readonly<Record<ManagedRuntime, string>> = {
  ollama: 'http://127.0.0.1:11434',
  'mlx-lm': 'http://127.0.0.1:8080',
  'llama-cpp': 'http://127.0.0.1:8081',
  vllm: 'http://127.0.0.1:8000',
};

export type EndpointCheck =
  | { readonly kind: 'http'; readonly host: string; readonly port: number }
  | { readonly kind: 'unix'; readonly path: string }
  | { readonly kind: 'invalid'; readonly reason: string };

const HTTP_LOOPBACK = /^http:\/\/(127\.0\.0\.1|\[::1\]):(\d{1,5})$/;
const UNIX_SOCKET = /^unix:\/\/(\/[^\s\0]+\.sock)$/;

/** Accepts only literal loopback addresses and absolute socket paths; host names never pass. */
export function checkEndpoint(endpoint: string): EndpointCheck {
  const value = endpoint.trim();
  const unix = UNIX_SOCKET.exec(value);
  if (unix !== null) {
    const path = unix[1] ?? '';
    return path.includes('..')
      ? { kind: 'invalid', reason: 'A socket path may not contain "..".' }
      : { kind: 'unix', path };
  }
  const http = HTTP_LOOPBACK.exec(value);
  if (http !== null) {
    const rawHost = http[1] ?? '';
    const port = Number(http[2]);
    if (port < 1 || port > 65535) {
      return { kind: 'invalid', reason: 'The port must be between 1 and 65535.' };
    }
    return { kind: 'http', host: rawHost === '[::1]' ? '::1' : rawHost, port };
  }
  return {
    kind: 'invalid',
    reason:
      'Only http://127.0.0.1:<port>, http://[::1]:<port> or unix:///absolute/path.sock are accepted. Host names, including localhost, and other addresses are refused.',
  };
}

function shortHash(value: string): string {
  return value.length > 20 ? `${value.slice(0, 20)}…` : value;
}

function thermalTone(
  thermal: ProbeLocalRuntimeResponse['thermal'],
): 'success' | 'warning' | 'danger' | 'neutral' {
  switch (thermal) {
    case 'nominal':
      return 'success';
    case 'fair':
      return 'warning';
    case 'serious':
    case 'critical':
      return 'danger';
    case 'unknown':
      return 'neutral';
    default:
      return assertNever(thermal);
  }
}

function powerLabel(power: ProbeLocalRuntimeResponse['power']): string {
  switch (power) {
    case 'ac':
      return 'Mains power';
    case 'battery':
      return 'On battery';
    case 'unknown':
      return 'Power unknown';
    default:
      return assertNever(power);
  }
}

function describeProbeError(error: unknown): string {
  if (isApiError(error)) {
    if (error.code === 'forbidden') {
      return error.detail ?? error.title;
    }
    return error.title;
  }
  return 'The probe could not run.';
}

type RuntimeRowProps = {
  readonly runtime: ManagedRuntime;
  readonly profiles: readonly LocalModelProfile[];
};

function RuntimeRow({ runtime, profiles }: RuntimeRowProps): React.JSX.Element {
  const probe = useProbeLocalRuntime();
  const [endpoint, setEndpoint] = useState(DEFAULT_ENDPOINTS[runtime]);
  const [status, setStatus] = useState<ProbeLocalRuntimeResponse | null>(null);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const check = checkEndpoint(endpoint);

  const runProbe = (): void => {
    if (check.kind !== 'http') {
      return;
    }
    setProbeError(null);
    probe.mutate(
      { runtime, host: check.host, port: check.port },
      {
        onSuccess: (response) => {
          setStatus(response);
        },
        onError: (error) => {
          setStatus(null);
          setProbeError(describeProbeError(error));
        },
      },
    );
  };

  return (
    <Card as="article" heading={runtime} data-testid={`local-runtime-${runtime}`}>
      <div className="stack" data-gap="3">
        <Field
          label="Endpoint"
          hint="Loopback only: http://127.0.0.1:<port>, http://[::1]:<port> or unix:///absolute/path.sock."
          {...(check.kind === 'invalid' ? { error: check.reason } : {})}
        >
          <Input
            value={endpoint}
            onChange={(event) => {
              setEndpoint(event.target.value);
            }}
            data-testid={`local-runtime-endpoint-${runtime}`}
          />
        </Field>
        <div className="cluster" data-gap="3" data-wrap="true">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={check.kind !== 'http' || probe.isPending}
            data-testid={`local-runtime-probe-${runtime}`}
            onClick={runProbe}
          >
            Probe
          </Button>
          {check.kind === 'unix' ? (
            <span className="muted">
              Socket endpoints are checked by the runtime adapter, not probed here.
            </span>
          ) : null}
          {status === null ? (
            <Badge tone="neutral">Not probed</Badge>
          ) : (
            <Badge tone={status.reachable ? 'success' : 'danger'}>
              {status.reachable ? 'Reachable' : 'Unreachable'}
            </Badge>
          )}
        </div>
        {probeError !== null ? (
          <p role="alert" data-testid={`local-runtime-error-${runtime}`}>
            {probeError}
          </p>
        ) : null}
        {status !== null ? (
          <p
            className="cluster"
            data-gap="2"
            data-wrap="true"
            data-testid={`local-runtime-hardware-${runtime}`}
          >
            <span>RAM {status.ramGb === null ? 'unknown' : `${status.ramGb} GB`}</span>
            <span>VRAM {status.vramGb === null ? 'unknown' : `${status.vramGb} GB`}</span>
            <Badge tone={thermalTone(status.thermal)}>{`Thermal ${status.thermal}`}</Badge>
            <span>{powerLabel(status.power)}</span>
          </p>
        ) : null}
        {profiles.length === 0 ? (
          <p className="muted">No models are pinned for this runtime.</p>
        ) : (
          <ul className="stack" data-gap="2">
            {profiles.map((profile) => (
              <li key={profile.id} className="cluster" data-gap="2" data-wrap="true">
                <strong>{profile.modelId}</strong>
                <span className="muted">{profile.quantization}</span>
                <span>{profile.license}</span>
                {profile.licenseApproved ? null : (
                  <Badge tone="warning">Licence not approved</Badge>
                )}
                <code title={profile.weightsSha256}>{shortHash(profile.weightsSha256)}</code>
                <IconButton
                  label={`Copy weights hash for ${profile.modelId}`}
                  icon={Copy}
                  size="sm"
                  onClick={() => {
                    void copyTextToClipboard(profile.weightsSha256).then((ok) => {
                      setCopied(ok ? profile.id : null);
                    });
                  }}
                />
                {copied === profile.id ? <span role="status">Copied</span> : null}
              </li>
            ))}
          </ul>
        )}
      </div>
    </Card>
  );
}

/** Shows each supported local runtime with endpoint editing, probing and pinned weights. */
export function LocalModelsAdminPanel(): React.JSX.Element {
  const catalogue = useLocalModels();
  const items = catalogue.data?.items ?? [];

  return (
    <div className="stack" data-gap="4" data-testid="local-models-panel">
      <h2>Local models</h2>
      <p className="muted" data-testid="local-models-sidecar-note">
        Packages with storage scope external_sidecar run only on local runtimes and fail closed when
        the runtime is down.
      </p>
      {catalogue.isError ? (
        <p role="alert">The local model catalogue could not be loaded.</p>
      ) : null}
      {catalogue.isLoading ? <Skeleton lines={3} /> : null}
      {MANAGED_RUNTIMES.map((runtime) => (
        <RuntimeRow
          key={runtime}
          runtime={runtime}
          profiles={items.filter((profile) => profile.runtime === runtime)}
        />
      ))}
    </div>
  );
}
