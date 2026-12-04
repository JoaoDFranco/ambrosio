// SPDX-License-Identifier: Apache-2.0
// Canonical secret detectors shared by export redaction, outbox preview, and log scrubbing.

export interface SecretPattern {
  readonly kind: 'secret';
  readonly label: string;
  readonly regex: RegExp;
}

/** Credential-like substrings common in tickets and logs; organisation packs may add more. */
export const SECRET_PATTERNS: readonly SecretPattern[] = [
  {
    kind: 'secret',
    label: 'pem_private_key',
    regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  },
  {
    kind: 'secret',
    label: 'github_token',
    regex: /(?:ghp_|gho_|ghs_|github_pat_)[A-Za-z0-9_]+/g,
  },
  {
    kind: 'secret',
    label: 'slack_token',
    regex: /xox[abprs]-[0-9A-Za-z-]+/g,
  },
  {
    kind: 'secret',
    label: 'aws_access_key_id',
    regex: /AKIA[0-9A-Z]{16}/g,
  },
  {
    kind: 'secret',
    label: 'jwt',
    regex:
      /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,512}\.eyJ[A-Za-z0-9_-]{8,512}\.[A-Za-z0-9_-]{8,512}/g,
  },
  {
    kind: 'secret',
    label: 'bearer_token',
    regex: /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/g,
  },
  {
    kind: 'secret',
    label: 'key_value_secret',
    regex: /(?:api[_-]?key|secret|password|token)\s*[:=]\s*['"]?[^\s'"]{8,}/gi,
  },
] as const;

/** Replacement token shape for redacted secret spans. */
export function redactionMarker(label: string): string {
  return `[REDACTED:${label}]`;
}
