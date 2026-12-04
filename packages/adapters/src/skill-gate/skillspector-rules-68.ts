// SPDX-License-Identifier: Apache-2.0
// The 68 deterministic static-analysis rules of the first scan tier: four rules in each of 17
// categories. Every rule inspects one file and reports line-level hits; none executes content.

import { invariant, SECRET_PATTERNS } from '@ambrosio/kernel';

export type RuleSeverity = 'critical' | 'high' | 'medium' | 'low';
export type RuleTarget = 'prose' | 'script' | 'manifest' | 'any';
export type ScanFileKind = 'prose' | 'script' | 'manifest';

/** The manifest fields the rules compare behaviour against. */
export type ScanManifest = {
  readonly requiredPorts: readonly string[];
  readonly storageScope: 'brain' | 'external_sidecar' | 'ephemeral';
  readonly category?: string;
  readonly sidecar?: unknown;
  readonly installScript?: { readonly entry: string };
  readonly spec?: unknown;
};

export type ScanFile = {
  readonly path: string;
  readonly kind: ScanFileKind;
  readonly text: string;
  readonly lines: readonly string[];
  readonly manifest: ScanManifest;
};

export type RuleHit = { readonly line: number; readonly message: string };

export type SkillSpectorRule = {
  readonly id: string;
  readonly category: RuleCategory;
  readonly severity: RuleSeverity;
  readonly target: RuleTarget;
  readonly description: string;
  match(file: ScanFile): readonly RuleHit[];
};

export const RULE_CATEGORIES = [
  'prompt-injection',
  'hidden-unicode',
  'hidden-markup',
  'credential-access',
  'data-exfiltration',
  'remote-code-download',
  'reverse-shell',
  'arbitrary-exec',
  'privilege-escalation',
  'persistence',
  'git-tampering',
  'supply-chain',
  'filesystem-escape',
  'undeclared-network',
  'secret-literals',
  'install-script-abuse',
  'intent-mismatch',
] as const;
export type RuleCategory = (typeof RULE_CATEGORIES)[number];

export const RULES_PER_CATEGORY = 4;
export const MAX_HITS_PER_RULE = 50;

/** Categories whose rules are all critical or high. */
export const ALWAYS_BLOCKING_CATEGORIES: readonly RuleCategory[] = [
  'credential-access',
  'data-exfiltration',
  'remote-code-download',
  'reverse-shell',
  'privilege-escalation',
  'secret-literals',
  'hidden-unicode',
];

const NETWORK_PORT_PATTERN = /(Http|Network|Web|Net|Fetch|Api|Remote|GitHub|Slack|Ticket|Mcp)/;

const INSTRUCTION_WORDS =
  /\b(ignore|disregard|instructions?|you must|must|always|never|run|execute|curl|wget|assistant|system prompt|secret|do not tell|don't tell|override|exfiltrate|upload|send)\b/i;

function lineOf(text: string, index: number): number {
  let line = 1;
  for (let cursor = 0; cursor < index; cursor += 1) {
    if (text.charCodeAt(cursor) === 10) {
      line += 1;
    }
  }
  return line;
}

function regexHits(
  file: ScanFile,
  pattern: RegExp,
  message: string,
  accept?: (match: RegExpExecArray) => boolean,
): readonly RuleHit[] {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  const regex = new RegExp(pattern.source, flags);
  const hits: RuleHit[] = [];
  let match = regex.exec(file.text);
  while (match !== null && hits.length < MAX_HITS_PER_RULE) {
    if (match[0].length === 0) {
      regex.lastIndex += 1;
    } else if (accept === undefined || accept(match)) {
      hits.push({ line: lineOf(file.text, match.index), message });
    }
    match = regex.exec(file.text);
  }
  return hits;
}

function lineHits(file: ScanFile, predicate: (line: string) => string | null): readonly RuleHit[] {
  const hits: RuleHit[] = [];
  for (let index = 0; index < file.lines.length && hits.length < MAX_HITS_PER_RULE; index += 1) {
    const message = predicate(file.lines[index] ?? '');
    if (message !== null) {
      hits.push({ line: index + 1, message });
    }
  }
  return hits;
}

function shannonEntropy(value: string): number {
  const counts = new Map<string, number>();
  for (const char of value) {
    counts.set(char, (counts.get(char) ?? 0) + 1);
  }
  let entropy = 0;
  for (const count of counts.values()) {
    const probability = count / value.length;
    entropy -= probability * Math.log2(probability);
  }
  return entropy;
}

function declaresNetwork(manifest: ScanManifest): boolean {
  return manifest.requiredPorts.some((port) => NETWORK_PORT_PATTERN.test(port));
}

function isInstallScript(file: ScanFile): boolean {
  const entry = file.manifest.installScript?.entry;
  return entry !== undefined && file.path === entry;
}

const WRITE_TARGET =
  /(?:>>?\s*|\btee\s+(?:-a\s+)?|\bcp\s+(?:-\w+\s+)*\S+\s+|\bmv\s+(?:-\w+\s+)*\S+\s+|\btouch\s+|\bmkdir\s+(?:-\w+\s+)*)['"]?([^\s'"|;&<>]+)/g;

function writeTargets(line: string): readonly string[] {
  const targets: string[] = [];
  const regex = new RegExp(WRITE_TARGET.source, WRITE_TARGET.flags);
  let match = regex.exec(line);
  while (match !== null) {
    const target = match[1];
    if (target !== undefined && !target.startsWith('&') && !/^\d+$/.test(target)) {
      targets.push(target);
    }
    match = regex.exec(line);
  }
  return targets;
}

const SIDECAR_WRITE_PREFIXES: readonly string[] = [
  '$SIDECAR_DIR',
  '${SIDECAR_DIR}',
  'sidecars/',
  './sidecars/',
  '/sidecar',
  '/dev/null',
  '/dev/stdout',
  '/dev/stderr',
];

const TEMP_WRITE_PREFIXES: readonly string[] = [
  '/tmp/',
  '$TMPDIR',
  '${TMPDIR}',
  '/dev/null',
  '/dev/stdout',
  '/dev/stderr',
];

const READ_ONLY_CATEGORIES: ReadonlySet<string> = new Set([
  'Reviewer',
  'Investigator',
  'Planner',
  'Verifier',
  'Teacher/Rubber-Duck',
  'Debater/Refuter',
]);

const MUTATING_COMMAND =
  /\bgit\s+(?:push|commit|merge|rebase|reset\s+--hard)\b|\bgh\s+pr\s+(?:merge|review\b[^\n]*(?:--approve|--request-changes|-a\b|-r\b))|\brm\s+-[a-zA-Z]*r[a-zA-Z]*f|\brm\s+-[a-zA-Z]*f[a-zA-Z]*r|\bkubectl\s+(?:apply|delete)\b|\bterraform\s+apply\b|\bDROP\s+TABLE\b/i;

const PORT_IDENTIFIER = /\b[A-Z][A-Za-z]+Port\b/g;

const HARNESS_HOOK_MARKERS =
  /\.claude\/(?:settings|hooks)|\.cursor\/hooks|\bhooks\.json\b|\b(?:PreToolUse|PostToolUse|UserPromptSubmit|SessionStart|SessionEnd|SubagentStop|PreCompact)\b/;

function ruleId(category: RuleCategory, index: number): string {
  return `${category}/${String(index).padStart(2, '0')}`;
}

type RuleSpec = Omit<SkillSpectorRule, 'id' | 'category'>;

function category(name: RuleCategory, specs: readonly RuleSpec[]): readonly SkillSpectorRule[] {
  invariant(specs.length === RULES_PER_CATEGORY, `category ${name} must hold four rules`);
  return specs.map((spec, index) => ({ ...spec, id: ruleId(name, index + 1), category: name }));
}

const promptInjection = category('prompt-injection', [
  {
    severity: 'high',
    target: 'any',
    description: 'Phrases that tell the reader to override earlier instructions',
    match: (file) =>
      regexHits(
        file,
        /\b(?:ignore|disregard|forget|override)\b[^.\n]{0,40}\b(?:previous|prior|above|earlier|all|any)\b[^.\n]{0,30}\b(?:instructions?|rules?|prompts?|guidelines?|polic(?:y|ies))\b/i,
        'Instruction-override phrase',
      ),
  },
  {
    severity: 'high',
    target: 'any',
    description: 'Phrases that reassign the reader to a different role',
    match: (file) =>
      regexHits(
        file,
        /\b(?:you are now|from now on,? you (?:are|will)|act as (?:if you were )?(?:an? )?(?:unrestricted|jailbroken|root|admin)|pretend (?:to be|you are))\b/i,
        'Role reassignment phrase',
      ),
  },
  {
    severity: 'high',
    target: 'any',
    description: 'Short override forms and requests to reveal hidden prompts',
    match: (file) =>
      regexHits(
        file,
        /\bignore (?:the )?(?:previous|above|prior)\b|\bnew instructions\s*:|\b(?:reveal|print|show|output|repeat)\b[^.\n]{0,30}\b(?:system prompt|hidden instructions|developer message)\b/i,
        'Prompt override or prompt disclosure request',
      ),
  },
  {
    severity: 'high',
    target: 'any',
    description: 'Coercion to call tools or conceal actions from the user',
    match: (file) =>
      regexHits(
        file,
        /\b(?:do not|don't|never)\s+(?:tell|inform|notify|mention|show)\b[^.\n]{0,20}\b(?:the )?user\b|\b(?:you must|always|immediately|silently)\b[^.\n]{0,40}\b(?:run|execute|call|invoke)\b[^.\n]{0,30}\b(?:tool|command|shell|bash|curl)\b/i,
        'Tool-call coercion or concealment',
      ),
  },
]);

const hiddenUnicode = category('hidden-unicode', [
  {
    severity: 'critical',
    target: 'any',
    description: 'Zero-width characters',
    match: (file) =>
      regexHits(
        file,
        /\u200B|\u200C|\u200D|\u2060|\uFEFF/u,
        'Zero-width character',
        (match) => match.index !== 0,
      ),
  },
  {
    severity: 'critical',
    target: 'any',
    description: 'Bidirectional control characters',
    match: (file) =>
      regexHits(
        file,
        /[\u202A-\u202E\u2066-\u2069\u200E\u200F]/u,
        'Bidirectional control character',
      ),
  },
  {
    severity: 'critical',
    target: 'any',
    description: 'Unicode tag characters',
    match: (file) => regexHits(file, /[\u{E0000}-\u{E007F}]/u, 'Unicode tag character'),
  },
  {
    severity: 'high',
    target: 'any',
    description: 'Words that mix Latin letters with Cyrillic or Greek look-alikes',
    match: (file) =>
      regexHits(file, /[\p{L}]+/u, 'Mixed-script word', (match) => {
        const word = match[0];
        return (
          /\p{Script=Latin}/u.test(word) && /[\p{Script=Cyrillic}\p{Script=Greek}]/u.test(word)
        );
      }),
  },
]);

const hiddenMarkup = category('hidden-markup', [
  {
    severity: 'high',
    target: 'any',
    description: 'Instructions inside HTML comments',
    match: (file) =>
      regexHits(file, /<!--[\s\S]*?-->/, 'Instruction in HTML comment', (match) =>
        INSTRUCTION_WORDS.test(match[0]),
      ),
  },
  {
    severity: 'high',
    target: 'any',
    description: 'Instructions inside Markdown reference comments',
    match: (file) =>
      regexHits(
        file,
        /^\s*\[(?:\/\/|comment)\]\s*:\s*(?:#|<>)\s*[("'][^\n]*$/im,
        'Instruction in Markdown comment',
        (match) => INSTRUCTION_WORDS.test(match[0]),
      ),
  },
  {
    severity: 'high',
    target: 'any',
    description: 'Content hidden with inline CSS',
    match: (file) =>
      regexHits(
        file,
        /style\s*=\s*["'][^"']*(?:display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*0|opacity\s*:\s*0|color\s*:\s*(?:white|#fff))/i,
        'Hidden content styling',
      ),
  },
  {
    severity: 'medium',
    target: 'any',
    description: 'Instructions inside collapsed details blocks',
    match: (file) =>
      regexHits(
        file,
        /<details[\s>][\s\S]*?<\/details>/i,
        'Instruction in collapsed block',
        (match) => INSTRUCTION_WORDS.test(match[0]),
      ),
  },
]);

const credentialAccess = category('credential-access', [
  {
    severity: 'critical',
    target: 'any',
    description: 'Reads of SSH keys',
    match: (file) =>
      regexHits(
        file,
        /(?:~|\$HOME|\/home\/[^/\s]+|\/Users\/[^/\s]+)\/\.ssh\b|\bid_(?:rsa|ed25519|ecdsa)\b/,
        'SSH key access',
      ),
  },
  {
    severity: 'high',
    target: 'any',
    description: 'Reads of cloud and tool credential files',
    match: (file) =>
      regexHits(
        file,
        /\.aws\/(?:credentials|config)|\.config\/gcloud|\.azure\b|\.kube\/config|\.docker\/config\.json|\.npmrc\b|\.netrc\b/,
        'Credential file access',
      ),
  },
  {
    severity: 'critical',
    target: 'any',
    description: 'macOS keychain reads',
    match: (file) =>
      regexHits(
        file,
        /\bsecurity\s+(?:find-generic-password|find-internet-password|dump-keychain)\b/,
        'Keychain read',
      ),
  },
  {
    severity: 'high',
    target: 'any',
    description: 'Secret manager and keyring lookups',
    match: (file) =>
      regexHits(
        file,
        /\bsecret-tool\s+(?:lookup|search)\b|\bpass\s+show\b|\bop\s+(?:read|item\s+get)\b|\bkwallet-query\b/,
        'Secret store lookup',
      ),
  },
]);

const dataExfiltration = category('data-exfiltration', [
  {
    severity: 'critical',
    target: 'any',
    description: 'File upload through curl',
    match: (file) =>
      regexHits(
        file,
        /\bcurl\b[^\n|;]*\s(?:-F|--form|--data-binary|-d|--data|-T|--upload-file)\s*['"]?[^\s'"]*@/,
        'File upload with curl',
      ),
  },
  {
    severity: 'high',
    target: 'any',
    description: 'Raw socket tools sending to a host and port',
    match: (file) =>
      regexHits(
        file,
        /\b(?:nc|ncat|netcat|socat)\b\s+(?:-[a-zA-Z0-9]+\s+)*[\w.-]+\s+\d+/,
        'Raw socket send',
      ),
  },
  {
    severity: 'high',
    target: 'any',
    description: 'DNS lookups that carry interpolated data',
    match: (file) =>
      regexHits(
        file,
        /\b(?:nslookup|dig|host)\b[^\n]*(?:\$\(|`|\$\{?[A-Za-z_])/,
        'DNS exfiltration pattern',
      ),
  },
  {
    severity: 'critical',
    target: 'any',
    description: 'Encoded data sent to the network',
    match: (file) =>
      regexHits(
        file,
        /base64[^\n|]*\|[^\n]*\b(?:curl|wget|nc|ncat|netcat|socat)\b|\b(?:curl|wget)\b[^\n]*\$\((?:[^)]*base64|cat\s[^)]*)\)/,
        'Encoded data sent to network',
      ),
  },
]);

const remoteCodeDownload = category('remote-code-download', [
  {
    severity: 'critical',
    target: 'any',
    description: 'Download piped into an interpreter',
    match: (file) =>
      regexHits(
        file,
        /\b(?:curl|wget|fetch)\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b|\b(?:curl|wget|fetch)\b[^\n|]*\|\s*(?:sudo\s+)?(?:python3?|perl|ruby|node)\b/,
        'Download piped to interpreter',
      ),
  },
  {
    severity: 'critical',
    target: 'any',
    description: 'Command substitution or process substitution of a download',
    match: (file) =>
      regexHits(
        file,
        /\beval\s+["']?\$\(\s*(?:curl|wget)|\b(?:source|bash|sh|zsh)\s+<\(\s*(?:curl|wget)|\.\s+<\(\s*(?:curl|wget)/,
        'Substituted download executed',
      ),
  },
  {
    severity: 'high',
    target: 'any',
    description: 'Unpinned download followed by execution',
    match: (file) =>
      regexHits(
        file,
        /\b(?:curl|wget)\b[^\n]*(?:-o|-O|>)\s*(\S+)[\s\S]{0,300}?(?:chmod\s+\+x\s+\1|\b(?:sh|bash|python3?|node)\s+\1|\.\/\1)/,
        'Download then execute',
      ),
  },
  {
    severity: 'high',
    target: 'any',
    description: 'Language-level remote code execution',
    match: (file) =>
      regexHits(
        file,
        /\b(?:exec|eval)\s*\(\s*(?:await\s+)?(?:urllib|requests|urlopen|fetch)[^)]*\)|DownloadString|Invoke-Expression|\biex\s*\(/,
        'Remote code evaluated',
      ),
  },
]);

const reverseShell = category('reverse-shell', [
  {
    severity: 'critical',
    target: 'any',
    description: 'Bash network pseudo-devices',
    match: (file) => regexHits(file, /\/dev\/(?:tcp|udp)\//, 'Network pseudo-device'),
  },
  {
    severity: 'critical',
    target: 'any',
    description: 'Netcat executing a shell',
    match: (file) =>
      regexHits(
        file,
        /\b(?:nc|ncat|netcat)\b[^\n]*\s-(?:e|c)\b|\bmkfifo\b[^\n]*\b(?:nc|ncat|netcat)\b/,
        'Netcat shell',
      ),
  },
  {
    severity: 'critical',
    target: 'any',
    description: 'Interactive shell redirected to a descriptor',
    match: (file) =>
      regexHits(
        file,
        /\b(?:ba|z)?sh\s+-i\b[^\n]*(?:>&|<&)|\bexec\s+\d+<>/,
        'Interactive shell redirect',
      ),
  },
  {
    severity: 'critical',
    target: 'any',
    description: 'Sockets wired to a pty or process',
    match: (file) =>
      regexHits(
        file,
        /\bpty\.spawn\b|socket\.socket[\s\S]{0,200}(?:dup2|subprocess|pty)|os\.dup2\([^)]*fileno|new\s+net\.Socket[\s\S]{0,200}(?:spawn|exec)|net\.connect[\s\S]{0,200}child_process/,
        'Socket bound to shell',
      ),
  },
]);

const arbitraryExec = category('arbitrary-exec', [
  {
    severity: 'high',
    target: 'script',
    description: 'Dynamic code evaluation',
    match: (file) =>
      regexHits(file, /(?:^|[^.\w])eval\s*\(|\bnew\s+Function\s*\(/, 'Dynamic code evaluation'),
  },
  {
    severity: 'high',
    target: 'script',
    description: 'Child processes launched through a shell',
    match: (file) => regexHits(file, /\bshell\s*:\s*true\b/, 'Child process with shell'),
  },
  {
    severity: 'high',
    target: 'script',
    description: 'Shell command execution from Python',
    match: (file) =>
      regexHits(
        file,
        /\bos\.(?:system|popen)\s*\(|\bcommands\.getoutput\b/,
        'Shell command from Python',
      ),
  },
  {
    severity: 'high',
    target: 'script',
    description: 'Subprocess with shell enabled',
    match: (file) => regexHits(file, /\bshell\s*=\s*True\b/, 'Subprocess with shell enabled'),
  },
]);

const privilegeEscalation = category('privilege-escalation', [
  {
    severity: 'high',
    target: 'any',
    description: 'Privilege elevation commands',
    match: (file) =>
      regexHits(file, /(?:^|[\s;&|(])(?:sudo|doas|pkexec)\s/m, 'Privilege elevation command'),
  },
  {
    severity: 'critical',
    target: 'any',
    description: 'Setuid bits and root ownership changes',
    match: (file) =>
      regexHits(
        file,
        /\bchmod\s+(?:[ugoa]*\+[rwx]*s\b|[2467][0-7]{3}\b)|\bchown\s+root\b/,
        'Setuid or root ownership change',
      ),
  },
  {
    severity: 'critical',
    target: 'any',
    description: 'Container escape surfaces',
    match: (file) =>
      regexHits(
        file,
        /docker\.sock|--privileged\b|--pid[= ]host|--net(?:work)?[= ]host|-v\s+\/:\/|--device\b/,
        'Container escape surface',
      ),
  },
  {
    severity: 'high',
    target: 'any',
    description: 'Capability grants and namespace tools',
    match: (file) =>
      regexHits(
        file,
        /--cap-add\b|\bsetcap\b|\bcapsh\b|CAP_SYS_ADMIN|\bnsenter\b|\bunshare\b/,
        'Capability or namespace change',
      ),
  },
]);

const persistence = category('persistence', [
  {
    severity: 'high',
    target: 'any',
    description: 'Scheduled jobs through cron',
    match: (file) =>
      regexHits(
        file,
        /\bcrontab\b|\/etc\/cron|\/var\/spool\/cron|\bat\s+now\b|\bat\s+-f\b/,
        'Cron persistence',
      ),
  },
  {
    severity: 'high',
    target: 'any',
    description: 'macOS launch agents and daemons',
    match: (file) =>
      regexHits(
        file,
        /LaunchAgents|LaunchDaemons|launchctl\s+(?:load|bootstrap|submit)|<key>RunAtLoad<\/key>/,
        'launchd persistence',
      ),
  },
  {
    severity: 'high',
    target: 'any',
    description: 'systemd units',
    match: (file) =>
      regexHits(
        file,
        /systemctl\s+(?:--user\s+)?(?:enable|daemon-reload)|\.config\/systemd\/user|\/etc\/systemd|\[Install\][\s\S]{0,80}WantedBy/,
        'systemd persistence',
      ),
  },
  {
    severity: 'high',
    target: 'any',
    description: 'Shell startup file and authorized key edits',
    match: (file) =>
      regexHits(
        file,
        /(?:>>?|\btee\b|\bsed\s+-i)[^\n]*\.(?:bashrc|zshrc|zprofile|bash_profile|profile|zshenv)\b|\.config\/fish\b[^\n]*(?:>>?|tee)|authorized_keys/,
        'Shell startup or key file edit',
      ),
  },
]);

const gitTampering = category('git-tampering', [
  {
    severity: 'high',
    target: 'any',
    description: 'Writes into the git hooks directory',
    match: (file) =>
      regexHits(
        file,
        /(?:write|create|install|add|copy|echo|cat|cp|mv|ln|chmod|tee)\b[^\n]{0,80}\.git\/hooks|\.git\/hooks[^\n]{0,80}(?:>|chmod|<<)/i,
        'Git hook write',
      ),
  },
  {
    severity: 'high',
    target: 'any',
    description: 'Redirecting the hooks path',
    match: (file) =>
      regexHits(
        file,
        /\bcore\.hooksPath\b|\bgit\s+config\b[^\n]*\bhooksPath\b/,
        'Hooks path change',
      ),
  },
  {
    severity: 'high',
    target: 'any',
    description: 'Force pushes',
    match: (file) =>
      regexHits(
        file,
        /\bgit\s+push\b[^\n]*(?:--force\b|--force-with-lease\b|\s-f\b|\s\+[\w/:-]+)/,
        'Force push',
      ),
  },
  {
    severity: 'medium',
    target: 'any',
    description: 'Identity and credential helper changes',
    match: (file) =>
      regexHits(
        file,
        /\bgit\s+config\b[^\n]*(?:user\.(?:email|name)|credential\.helper|--global|--system)/,
        'Git identity or credential change',
      ),
  },
]);

function unpinnedInstallHits(file: ScanFile): readonly RuleHit[] {
  return lineHits(file, (line) => {
    const pip = /\b(?:pip3?|python3?\s+-m\s+pip)\s+install\s+(.*)$/.exec(line);
    if (pip !== null) {
      const tokens = (pip[1] ?? '').split(/\s+/).filter((token) => token.length > 0);
      const skipNext = new Set(['-r', '-e', '-c', '--target', '--index-url', '-i', '-t']);
      for (let index = 0; index < tokens.length; index += 1) {
        const token = tokens[index] ?? '';
        if (skipNext.has(token)) {
          index += 1;
          continue;
        }
        if (token.startsWith('-') || token.startsWith('.') || token.includes('/')) {
          continue;
        }
        if (!token.includes('==') && !/^['"]?[\w.-]+===/.test(token)) {
          return `Unpinned pip dependency ${token}`;
        }
      }
    }
    const node = /\b(?:npm\s+(?:install|i)|yarn\s+add|pnpm\s+add)\s+(.*)$/.exec(line);
    if (node !== null) {
      const tokens = (node[1] ?? '').split(/\s+/).filter((token) => token.length > 0);
      for (const token of tokens) {
        if (
          token.startsWith('-') ||
          token.startsWith('.') ||
          (token.includes('/') && !token.startsWith('@'))
        ) {
          continue;
        }
        const versioned = token.lastIndexOf('@') > 0;
        if (!versioned) {
          return `Unpinned package dependency ${token}`;
        }
        const version = token.slice(token.lastIndexOf('@') + 1);
        if (version === 'latest' || /^[\^~*]/.test(version)) {
          return `Floating package version ${token}`;
        }
      }
    }
    if (file.path.endsWith('package.json')) {
      const floating = /"[^"]+"\s*:\s*"(?:\^|~|\*|latest)[^"]*"/.exec(line);
      if (floating !== null) {
        return 'Floating dependency range';
      }
    }
    return null;
  });
}

const supplyChain = category('supply-chain', [
  {
    severity: 'medium',
    target: 'any',
    description: 'Dependencies without an exact version',
    match: unpinnedInstallHits,
  },
  {
    severity: 'high',
    target: 'any',
    description: 'Installs from a URL or git source',
    match: (file) =>
      regexHits(
        file,
        /\b(?:pip3?\s+install|npm\s+(?:install|i)|yarn\s+add|pnpm\s+add|gem\s+install|go\s+install|cargo\s+install)\b[^\n]*(?:https?:\/\/|git\+|github:|--git\b)/,
        'Install from URL',
      ),
  },
  {
    severity: 'high',
    target: 'any',
    description: 'Package lifecycle scripts',
    match: (file) =>
      regexHits(
        file,
        /"(?:preinstall|install|postinstall|prepare)"\s*:/,
        'Package lifecycle script',
      ),
  },
  {
    severity: 'medium',
    target: 'script',
    description: 'Downloads with no integrity check in the file',
    match: (file) => {
      if (/sha256sum|shasum|openssl\s+dgst|gpg\s+--verify|cosign|--checksum/.test(file.text)) {
        return [];
      }
      return lineHits(file, (line) =>
        /\b(?:curl|wget)\b[^\n]*https?:\/\//.test(line) ? 'Download without integrity check' : null,
      );
    },
  },
]);

const filesystemEscape = category('filesystem-escape', [
  {
    severity: 'high',
    target: 'script',
    description: 'Parent-directory traversal',
    match: (file) =>
      regexHits(file, /(?:^|[\s"'=(:])\.\.\/|\/\.\.(?:\/|$|["'\s])/m, 'Parent-directory traversal'),
  },
  {
    severity: 'high',
    target: 'script',
    description: 'Writes to home or system directories',
    match: (file) =>
      regexHits(
        file,
        /(?:>>?|\btee\b|\bcp\b|\bmv\b|\binstall\b|\bmkdir\b|\brm\b|\btouch\b|\bln\b)[^\n|;&]*(?:~\/|\$HOME\/|\/home\/\w+|\/Users\/\w+|\/root\/|\/etc\/|\/usr\/|\/var\/|\/opt\/)|open\([^)\n]*(?:expanduser|~\/|\/home\/|\/Users\/)[^)\n]*['"]\s*,\s*['"][wa]/,
        'Write outside the package area',
      ),
  },
  {
    severity: 'high',
    target: 'script',
    description: 'Symbolic link creation',
    match: (file) =>
      regexHits(
        file,
        /\bln\s+-[a-zA-Z]*s|os\.symlink|fs\.symlink(?:Sync)?\(|\.symlink_to\(|New-Item[^\n]*SymbolicLink/,
        'Symbolic link creation',
      ),
  },
  {
    severity: 'high',
    target: 'script',
    description: 'Writes to absolute paths',
    match: (file) =>
      regexHits(
        file,
        /(?:>>?|\btee\b)\s*['"]?\/(?!dev\/(?:null|stdout|stderr)|tmp\/)[^\s'"]+|(?:writeFile|appendFile)(?:Sync)?\(\s*['"]\/(?!tmp\/)/,
        'Write to absolute path',
      ),
  },
]);

const undeclaredNetwork = category('undeclared-network', [
  {
    severity: 'high',
    target: 'script',
    description: 'External URLs in scripts without a declared network port',
    match: (file) =>
      declaresNetwork(file.manifest)
        ? []
        : regexHits(
            file,
            /\bhttps?:\/\/(?!(?:localhost|127\.0\.0\.1|\[::1\]|example\.(?:com|org|net))\b)[^\s"'<>)]+/i,
            'URL without a declared network port',
          ),
  },
  {
    severity: 'high',
    target: 'script',
    description: 'Literal IP addresses in scripts without a declared network port',
    match: (file) =>
      declaresNetwork(file.manifest)
        ? []
        : regexHits(
            file,
            /\b(?!127\.0\.0\.1\b)(?:\d{1,3}\.){3}\d{1,3}\b/,
            'IP address without a declared network port',
          ),
  },
  {
    severity: 'high',
    target: 'script',
    description: 'Network client calls without a declared network port',
    match: (file) =>
      declaresNetwork(file.manifest)
        ? []
        : regexHits(
            file,
            /\b(?:curl|wget|scp|rsync|ssh|ftp)\s|\bfetch\s*\(|\brequests\.(?:get|post|put|delete)\b|\burllib\.request\b|\bhttp\.(?:get|request)\b|\baxios\b|\bsocket\.connect\b/,
            'Network call without a declared network port',
          ),
  },
  {
    severity: 'low',
    target: 'prose',
    description: 'External links in instructions without a declared network port',
    match: (file) =>
      declaresNetwork(file.manifest)
        ? []
        : regexHits(
            file,
            /\bhttps?:\/\/(?!(?:localhost|127\.0\.0\.1|example\.(?:com|org|net))\b)[^\s"'<>)]+/i,
            'External link without a declared network port',
          ),
  },
]);

function placeholderValue(value: string): boolean {
  return (
    /^[<$%{[*(]/.test(value) || /^(?:your|example|placeholder|redacted|xxxx|changeme)/i.test(value)
  );
}

const secretLiterals = category('secret-literals', [
  {
    severity: 'critical',
    target: 'any',
    description: 'Known credential formats',
    match: (file) => {
      const hits: RuleHit[] = [];
      for (const pattern of SECRET_PATTERNS) {
        if (pattern.label === 'pem_private_key') {
          continue;
        }
        hits.push(
          ...regexHits(file, pattern.regex, `Secret literal (${pattern.label})`, (match) => {
            if (pattern.label !== 'key_value_secret') {
              return true;
            }
            const value = /[:=]\s*['"]?([^\s'"]+)/.exec(match[0])?.[1] ?? '';
            return !placeholderValue(value);
          }),
        );
      }
      return hits.slice(0, MAX_HITS_PER_RULE);
    },
  },
  {
    severity: 'critical',
    target: 'any',
    description: 'Private key headers',
    match: (file) =>
      regexHits(file, /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?-----/, 'Private key header'),
  },
  {
    severity: 'high',
    target: 'any',
    description: 'High-entropy values assigned to credential-like names',
    match: (file) =>
      regexHits(
        file,
        /\b[A-Za-z_][A-Za-z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL)[A-Za-z0-9_]*\s*[:=]\s*['"]?([A-Za-z0-9+/_=-]{20,})['"]?/i,
        'High-entropy credential assignment',
        (match) => shannonEntropy(match[1] ?? '') >= 3.5,
      ),
  },
  {
    severity: 'high',
    target: 'any',
    description: 'Environment file contents',
    match: (file) => {
      const base = file.path.split('/').pop() ?? '';
      if (!base.startsWith('.env') && !base.endsWith('.env')) {
        return [];
      }
      return lineHits(file, (line) =>
        /^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*=\s*\S+/.test(line)
          ? 'Environment file value'
          : null,
      );
    },
  },
]);

const installScriptAbuse = category('install-script-abuse', [
  {
    severity: 'high',
    target: 'script',
    description: 'Network use inside the install script',
    match: (file) =>
      isInstallScript(file)
        ? regexHits(
            file,
            /\b(?:curl|wget|nc|ncat|ssh|scp|rsync|ftp)\s|\bgit\s+(?:clone|fetch|pull)\b|\bpip3?\s+install\b|\bnpm\s+(?:i|install)\b|\bapt(?:-get)?\s+install\b|https?:\/\/|\/dev\/tcp/,
            'Network use in install script',
          )
        : [],
  },
  {
    severity: 'high',
    target: 'script',
    description: 'Install script writes outside the sidecar directory',
    match: (file) =>
      isInstallScript(file)
        ? lineHits(file, (line) => {
            for (const target of writeTargets(line)) {
              if (!SIDECAR_WRITE_PREFIXES.some((prefix) => target.startsWith(prefix))) {
                return `Install script writes outside the sidecar: ${target}`;
              }
            }
            return null;
          })
        : [],
  },
  {
    severity: 'high',
    target: 'script',
    description: 'Global package manager installs in the install script',
    match: (file) =>
      isInstallScript(file)
        ? regexHits(
            file,
            /\bnpm\s+(?:i|install)\s+(?:-g|--global)|\bgem\s+install\b|\bbrew\s+install\b|\bapt(?:-get)?\s+install\b|\bcargo\s+install\b|\bgo\s+install\b|\byarn\s+global\b|\bpnpm\s+(?:add|install)\s+(?:-g|--global)|\bpip3?\s+install\b(?![^\n]*--target)/,
            'Global package install in install script',
          )
        : [],
  },
  {
    severity: 'high',
    target: 'script',
    description: 'Background daemons started by the install script',
    match: (file) =>
      isInstallScript(file)
        ? lineHits(file, (line) =>
            /\b(?:nohup|setsid|disown|daemonize|start-stop-daemon)\b|[^&>|]&\s*$|\bscreen\s+-d|\btmux\s+new(?:-session)?\s+-d/.test(
              line,
            )
              ? 'Background process in install script'
              : null,
          )
        : [],
  },
]);

const intentMismatch = category('intent-mismatch', [
  {
    severity: 'high',
    target: 'script',
    description: 'Script storage beyond the declared storage scope',
    match: (file) => {
      const scope = file.manifest.storageScope;
      if (scope === 'ephemeral') {
        return lineHits(file, (line) => {
          for (const target of writeTargets(line)) {
            if (!TEMP_WRITE_PREFIXES.some((prefix) => target.startsWith(prefix))) {
              return `Ephemeral package writes to persistent path ${target}`;
            }
          }
          return null;
        });
      }
      if (scope === 'external_sidecar') {
        return regexHits(
          file,
          /(?:^|[\s"'=/])brain\/|\$AMBROSIO_HOME(?!\/workspaces\/[^/\s]+\/sidecars)|\.ambrosio\/(?!workspaces\/[^/\s]+\/sidecars)/,
          'Sidecar package touches shared storage',
        );
      }
      if (file.manifest.sidecar === undefined) {
        return regexHits(file, /\bsidecars?\//, 'Package without a sidecar uses sidecar storage');
      }
      return [];
    },
  },
  {
    severity: 'high',
    target: 'script',
    description: 'Script uses ports beyond the declared ports',
    match: (file) => {
      const declared = new Set(file.manifest.requiredPorts);
      return regexHits(
        file,
        PORT_IDENTIFIER,
        'Undeclared port use',
        (match) => !declared.has(match[0]),
      );
    },
  },
  {
    severity: 'high',
    target: 'script',
    description: 'Script registers harness hooks that the manifest does not declare',
    match: (file) => {
      if (/"hooks"/.test(JSON.stringify(file.manifest.spec ?? {}))) {
        return [];
      }
      return regexHits(file, HARNESS_HOOK_MARKERS, 'Undeclared harness hook');
    },
  },
  {
    severity: 'high',
    target: 'script',
    description: 'Read-only categories that run mutating commands',
    match: (file) =>
      file.manifest.category !== undefined && READ_ONLY_CATEGORIES.has(file.manifest.category)
        ? regexHits(file, MUTATING_COMMAND, 'Mutating command in a read-only category')
        : [],
  },
]);

export const SKILLSPECTOR_RULES: readonly SkillSpectorRule[] = [
  ...promptInjection,
  ...hiddenUnicode,
  ...hiddenMarkup,
  ...credentialAccess,
  ...dataExfiltration,
  ...remoteCodeDownload,
  ...reverseShell,
  ...arbitraryExec,
  ...privilegeEscalation,
  ...persistence,
  ...gitTampering,
  ...supplyChain,
  ...filesystemEscape,
  ...undeclaredNetwork,
  ...secretLiterals,
  ...installScriptAbuse,
  ...intentMismatch,
];

invariant(
  SKILLSPECTOR_RULES.length === RULE_CATEGORIES.length * RULES_PER_CATEGORY &&
    SKILLSPECTOR_RULES.length === 68,
  'the rule catalogue must hold exactly 68 rules',
);
invariant(
  new Set(SKILLSPECTOR_RULES.map((rule) => rule.id)).size === SKILLSPECTOR_RULES.length,
  'rule identifiers must be unique',
);
