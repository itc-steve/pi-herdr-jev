// Adapted portions: Copyright (c) 2026 Scott Spence. MIT; see LICENSE.
// Patterns from https://github.com/spences10/nopeek
// Extra prefixes from https://github.com/kslamph/pi-secret

import { resolve } from "node:path";

interface SecretPattern {
  name: string;
  pattern: RegExp;
}

interface RedactionResult {
  redacted: string;
  count: number;
}

export type RedactionOptions = {
  forceSshConfig?: boolean;
  forcePrivateKey?: boolean;
};

// Accept numbered search/read output, but not delimiters embedded in source expressions.
const PRIVATE_KEY_LINE_PREFIX = String.raw`[ \t]*(?:(?:[^\r\n]+:)?\d+:|(?:[^\r\n]+-)?\d+-|\d+[ \t]+)?[ \t]*`;
const PRIVATE_KEY_BEGIN_PATTERN = new RegExp(
  String.raw`^${PRIVATE_KEY_LINE_PREFIX}-----BEGIN[ \t]+[\w -]*PRIVATE[ \t]+KEY-----[ \t]*\r?$`, "m",
);
const PRIVATE_KEY_END_PATTERN = new RegExp(
  String.raw`^${PRIVATE_KEY_LINE_PREFIX}-----END[ \t]+[\w -]*PRIVATE[ \t]+KEY-----[ \t]*\r?$`, "m",
);

// A whole placeholder is safe; one embedded in a credential does not mask the rest.
const MARKER_TOKEN = String.raw`\[(?:PRIVATE|REDACTED):[^\[\]\r\n]+\]`;
const WHOLE_MARKER = new RegExp(`^${MARKER_TOKEN}$`);
const CLI_VALUE = String.raw`(?!${MARKER_TOKEN}(?:[\s"']|$))(?=[^\s"']{3})(?:${MARKER_TOKEN}|[^\s"'])+`;

const SECRET_PATTERNS: SecretPattern[] = [
  { name: "AWS Access Key", pattern: /AKIA[A-Z0-9]{16}/g },
  { name: "AWS Temp Access Key", pattern: /ASIA[A-Z0-9]{16}/g },
  {
    name: "AWS Identifier",
    pattern: /\b(?:AGPA|AIDA|AROA|ANPA|ANVA|AIPA)[A-Z0-9]{16}\b/g,
  },
  {
    name: "AWS Secret Key",
    pattern:
      /\b(?:AWS_SECRET_ACCESS_KEY|aws_secret_access_key|secret_access_key|SecretAccessKey)\b\s*[:=]\s*["']?[A-Za-z0-9/+=]{40,}["']?/g,
  },
  {
    name: "Bearer Token",
    pattern: /Bearer\s+[a-zA-Z0-9._-]{20,}/g,
  },
  {
    name: "OpenAI/Anthropic API Key",
    pattern: /sk-[a-zA-Z0-9._-]{20,}/g,
  },
  {
    name: "Stripe Live Key",
    pattern: /sk_live_[a-zA-Z0-9]{20,}/g,
  },
  {
    name: "Stripe Test Key",
    pattern: /sk_test_[a-zA-Z0-9]{20,}/g,
  },
  {
    name: "Stripe Restricted Key",
    pattern: /rk_(?:live|test)_[0-9A-Za-z]{16,}/g,
  },
  {
    name: "Hetzner Token",
    pattern:
      /(?:HCLOUD_TOKEN|hcloud_token|token)\s*[:=]\s*["']?[a-f0-9]{64}\b/g,
  },
  {
    name: "Private Key",
    pattern:
      new RegExp(
        String.raw`${PRIVATE_KEY_BEGIN_PATTERN.source}(?:[\s\S]*?${PRIVATE_KEY_END_PATTERN.source}|[\s\S]*$(?![\s\S]))`, "gm",
      ),
  },
  {
    name: "Connection String with Password",
    pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^:\s/?#]+:[^@\s/?#]+@/gi,
  },
  {
    name: "Generic Secret Phrase",
    pattern:
      /\b(?:password|passwd|secret|token|api[_-]?key)\b\s+(?:is|was|seen|value|header)\s+["']?[A-Za-z0-9._:/+=@!-]{12,}["']?/gi,
  },
  {
    name: "Tavily API Key",
    pattern: /tvly-[a-zA-Z0-9_-]{20,}/g,
  },
  {
    name: "JWT",
    pattern: /eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  },
  {
    name: "Kagi API Key",
    pattern: /[a-zA-Z0-9_-]{40,}\.[a-zA-Z0-9_-]{40,}/g,
  },
  {
    name: "Brave API Key",
    pattern: /BSA[A-Z0-9]{20,}/g,
  },
  {
    name: "Firecrawl API Key",
    pattern: /fc-[a-f0-9]{32}/g,
  },
  {
    name: "GitHub Token",
    pattern: /gh[pousr]_[a-zA-Z0-9]{36,}/g,
  },
  {
    name: "GitHub Fine-grained PAT",
    pattern: /github_pat_[a-zA-Z0-9_]{20,}/g,
  },
  {
    name: "Slack Token",
    pattern: /xox[baprs]-[A-Za-z0-9-]{20,}/g,
  },
  {
    name: "GitLab Token",
    pattern: /glpat-[A-Za-z0-9_-]{20,}/g,
  },
  {
    name: "Google API Key",
    pattern: /AIza[A-Za-z0-9_-]{35}/g,
  },
  {
    name: "npm Token",
    pattern: /npm_[A-Za-z0-9]{36,}/g,
  },
  {
    name: "SendGrid API Key",
    pattern: /SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{32,}/g,
  },
  {
    name: "Docker PAT",
    pattern: /dckr_pat_[A-Za-z0-9_-]{20,}/g,
  },
  {
    name: "HuggingFace Token",
    pattern: /\bhf_[A-Za-z0-9]{20,}\b/g,
  },
  {
    name: "PyPI Token",
    pattern: /pypi-Po-[A-Za-z0-9]{20,}/g,
  },
  {
    name: "CLI Secret Flag",
    pattern: new RegExp(String.raw`(?<![\w-])--?(?:password|passwd|pwd|pass|token|api-?key|secret)(?:=|[ \t]+)["']?${CLI_VALUE}`, "gi"),
  },
  {
    name: "CLI Basic Auth",
    pattern: new RegExp(String.raw`(?<![\w-])(?:-u|--user)[ \t]+['"]?[^\s:'"]+:["']?${CLI_VALUE}`, "g"),
  },
];

const SECRET_FIELD_NAME =
  "(?:[A-Z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY)|password|passwd|secret|token|api[_-]?key|access[_-]?token|client[_-]?secret|private[_-]?key)";
const JSON_SECRET_FIELD_NAME =
  "[A-Za-z0-9_-]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)";
const PREFIXED_CONFIG_SECRET_FIELD_NAME =
  "[A-Za-z0-9]+(?:[_-][A-Za-z0-9]+)*[_-](?:password|passwd|secret|token|api[_-]?key)";
const DOUBLE_QUOTED_JSON_SECRET_FIELD_PATTERN = new RegExp(
  `(^|[^A-Za-z0-9_])((?:"${JSON_SECRET_FIELD_NAME}")[ \\t]*:[ \\t]*")((?:\\\\.|[^"\\\\]){8,})"`,
  "gim",
);
const SINGLE_QUOTED_JSON_SECRET_FIELD_PATTERN = new RegExp(
  `(^|[^A-Za-z0-9_])((?:'${JSON_SECRET_FIELD_NAME}')[ \\t]*:[ \\t]*')((?:\\\\.|[^'\\\\]){8,})'`,
  "gim",
);
const DOUBLE_QUOTED_SECRET_FIELD_PATTERN = new RegExp(
  `(^|[^A-Za-z0-9_])((?:"?${SECRET_FIELD_NAME}"?)[ \\t]*[:=][ \\t]*")((?:\\\\.|[^"\\\\]){8,})"`,
  "gm",
);
const SINGLE_QUOTED_SECRET_FIELD_PATTERN = new RegExp(
  `(^|[^A-Za-z0-9_])((?:'?${SECRET_FIELD_NAME}'?)[ \\t]*[:=][ \\t]*')((?:\\\\.|[^'\\\\]){8,})'`,
  "gm",
);
const DOUBLE_QUOTED_PREFIXED_CONFIG_SECRET_FIELD_PATTERN = new RegExp(
  `^([ \\t]*)((?:${PREFIXED_CONFIG_SECRET_FIELD_NAME})[ \\t]*=[ \\t]*")((?:\\\\.|[^"\\\\]){8,})"(?=[ \\t]*(?:#.*)?$)`,
  "gim",
);
const SINGLE_QUOTED_PREFIXED_CONFIG_SECRET_FIELD_PATTERN = new RegExp(
  `^([ \\t]*)((?:${PREFIXED_CONFIG_SECRET_FIELD_NAME})[ \\t]*=[ \\t]*')((?:\\\\.|[^'\\\\]){8,})'(?=[ \\t]*(?:#.*)?$)`,
  "gim",
);
const UNQUOTED_SECRET_FIELD_PATTERN = new RegExp(
  `(^|[^A-Za-z0-9_])((?:${SECRET_FIELD_NAME})[ \\t]*[:=][ \\t]*)((?:${MARKER_TOKEN}|[^\\s"',;}\\]])+)`,
  "gm",
);

const SSH_CONFIG_VALUE_DIRECTIVE_PATTERN =
  /^([ \t]*)(HostName|User|IdentityFile|CertificateFile|ProxyJump|ProxyCommand|LocalForward|RemoteForward|DynamicForward|HostKeyAlias)(\s+)(.+)$/gim;
const SSH_CONFIG_HOST_PATTERN = /^([ \t]*)(Host)(\s+)(.+)$/gim;
const SSH_CONFIG_MATCH_PATTERN = /^([ \t]*)(Match)(\s+)(.+)$/gim;

const PRIVATE_MARKER = "[PRIVATE:";

export const REDACTION_GUIDANCE = "An automated filter masks possible secrets with placeholders. They are not source text: never guess, recover, or write back a hidden value. Continue if the value is irrelevant.";

export function looksLikeSshConfig(text: string): boolean {
  const hasScopeLine = /^\s*(?:Host|Match)\b/im.test(text);
  const hasSensitiveDirective =
    /^\s*(?:HostName|User|IdentityFile|CertificateFile|ProxyJump|ProxyCommand|LocalForward|RemoteForward|DynamicForward|HostKeyAlias)\b/im.test(
      text,
    );

  return hasScopeLine && hasSensitiveDirective;
}

export function redactSshConfigMetadata(
  text: string,
): RedactionResult {
  let count = 0;

  const redactDirectiveValue = (
    match: string,
    indent: string,
    directive: string,
    spacing: string,
    value: string,
  ): string => {
    if (WHOLE_MARKER.test(value.trim())) {
      return match;
    }
    count++;
    return `${indent}${directive}${spacing}${PRIVATE_MARKER}SSH ${directive}]`;
  };

  let result = text.replace(
    SSH_CONFIG_VALUE_DIRECTIVE_PATTERN,
    redactDirectiveValue,
  );

  result = result.replace(
    SSH_CONFIG_HOST_PATTERN,
    (match: string, indent: string, directive: string, spacing: string, value: string) => {
      const trimmed = value.trim();
      if (trimmed === "*" || WHOLE_MARKER.test(trimmed)) {
        return match;
      }
      count++;
      return `${indent}${directive}${spacing}${PRIVATE_MARKER}SSH Host]`;
    },
  );

  result = result.replace(
    SSH_CONFIG_MATCH_PATTERN,
    (match: string, indent: string, directive: string, spacing: string, value: string) => {
      if (value.trim().toLowerCase() === "all" || WHOLE_MARKER.test(value.trim())) {
        return match;
      }
      count++;
      return `${indent}${directive}${spacing}${PRIVATE_MARKER}SSH Match]`;
    },
  );

  return { redacted: result, count };
}

function redactSecretFields(text: string): RedactionResult {
  let count = 0;
  let result = text;
  const marker = `${PRIVATE_MARKER}Generic Password Field]`;

  const redactQuoted = (pattern: RegExp, quote: '"' | "'"): void => {
    pattern.lastIndex = 0;
    result = result.replace(
      pattern,
      (match, boundary: string, assignment: string, value: string) => {
        if (WHOLE_MARKER.test(value)) {
          return match;
        }
        count += 1;
        return `${boundary}${assignment}${marker}${quote}`;
      },
    );
  };

  redactQuoted(DOUBLE_QUOTED_JSON_SECRET_FIELD_PATTERN, '"');
  redactQuoted(SINGLE_QUOTED_JSON_SECRET_FIELD_PATTERN, "'");
  redactQuoted(DOUBLE_QUOTED_SECRET_FIELD_PATTERN, '"');
  redactQuoted(SINGLE_QUOTED_SECRET_FIELD_PATTERN, "'");
  redactQuoted(DOUBLE_QUOTED_PREFIXED_CONFIG_SECRET_FIELD_PATTERN, '"');
  redactQuoted(SINGLE_QUOTED_PREFIXED_CONFIG_SECRET_FIELD_PATTERN, "'");
  UNQUOTED_SECRET_FIELD_PATTERN.lastIndex = 0;
  result = result.replace(
    UNQUOTED_SECRET_FIELD_PATTERN,
    (match, boundary: string, assignment: string, value: string, offset: number) => {
      // Unquoted JS/TS expressions are references, not credential values.
      // Keep this contextual: dotted values in env/config files can be secrets.
      const lineStart = result.lastIndexOf("\n", offset - 1) + 1;
      const prefix = result.slice(lineStart, offset) + boundary;
      const sourceContext = /[:{,;]|\b(?:const|let|var|return)\b/.test(prefix) ||
        assignment.includes(":");
      const expression = /^(?:[A-Za-z_$][\w$]*(?:[.?![(])|(?:await|new)\b)/.test(value);
      if (sourceContext && expression && !hasPrivateMarker(value)) return match;
      if (value.length < 8 || WHOLE_MARKER.test(value)) {
        return match;
      }
      count += 1;
      return `${boundary}${assignment}${marker}`;
    },
  );

  return { redacted: result, count };
}

function redactSecretPatterns(text: string): RedactionResult {
  let count = 0;
  let result = text;

  for (const sp of SECRET_PATTERNS) {
    sp.pattern.lastIndex = 0;
    result = result.replace(sp.pattern, () => {
      count++;
      return `${PRIVATE_MARKER}${sp.name}]`;
    });
  }

  return { redacted: result, count };
}

export function isSshConfigPath(path: unknown): boolean {
  if (typeof path !== "string") return false;
  const normalized = path.replaceAll("\\", "/").toLowerCase();
  return /(?:^|\/)(?:\.ssh\/(?:config|config\.d\/.+|conf\.d\/.+)|ssh_config)$/.test(
    normalized,
  );
}

export function isPrivateKeyPath(path: unknown): boolean {
  if (typeof path !== "string") return false;
  const normalized = path.replaceAll("\\", "/").toLowerCase();
  if (normalized.endsWith(".pub")) return false;
  return (
    /\.(?:key|pem)$/.test(normalized) ||
    /(?:^|\/)(?:id_(?:rsa|dsa|ecdsa|ed25519)(?:_[^/]*)?|ssh_host_[^/]+_key)$/.test(
      normalized,
    )
  );
}

/** Path-keyed BEGIN-without-END tracker for chunked reads. */
export function createPrivateKeyContinuationTracker(): {
  forcePrivateKey(path: string | undefined): boolean;
  noteChunk(path: string | undefined, text: string): void;
} {
  const armedPaths = new Set<string>();

  const normalize = (path: string | undefined): string | undefined =>
    path ? resolve(path) : undefined;

  return {
    forcePrivateKey(path: string | undefined): boolean {
      const normalized = normalize(path);
      if (!normalized) return false;
      return armedPaths.has(normalized);
    },
    noteChunk(path: string | undefined, text: string): void {
      const normalized = normalize(path);
      if (!normalized) return;

      const hasBegin = PRIVATE_KEY_BEGIN_PATTERN.test(text);
      const hasEnd = PRIVATE_KEY_END_PATTERN.test(text);
      let continuation = armedPaths.has(normalized);

      // Clear END before re-arm BEGIN so a self-contained chunk neither
      // arms nor stays armed.
      if (continuation && hasEnd) continuation = false;
      if (hasBegin) continuation = !hasEnd;

      if (continuation) armedPaths.add(normalized);
      else armedPaths.delete(normalized);
    },
  };
}

export function redactForCloud(
  text: string,
  options?: RedactionOptions,
): RedactionResult {
  if (options?.forcePrivateKey && text) {
    return {
      redacted: `${PRIVATE_MARKER}Private Key continuation]`,
      count: 1,
    };
  }

  let count = 0;
  let result = text;

  if (options?.forceSshConfig || looksLikeSshConfig(result)) {
    const sshRedaction = redactSshConfigMetadata(result);
    result = sshRedaction.redacted;
    count += sshRedaction.count;
  }

  const fieldRedaction = redactSecretFields(result);
  result = fieldRedaction.redacted;
  count += fieldRedaction.count;

  const secretRedaction = redactSecretPatterns(result);
  result = secretRedaction.redacted;
  count += secretRedaction.count;

  return { redacted: result, count };
}

export function hasPrivateMarker(text: string): boolean {
  return text.includes(PRIVATE_MARKER) || text.includes("[REDACTED:");
}

function redactStringField(record: Record<string, unknown>, key: string): boolean {
  const value = record[key];
  if (typeof value !== "string") return false;
  const redacted = redactForCloud(value).redacted;
  if (redacted === value) return false;
  record[key] = redacted;
  return true;
}

function redactObjectStrings(value: unknown, providerBlocks: Set<unknown>): boolean {
  if (!value || typeof value !== "object") return false;
  let changed = false;
  const record = value as Record<string, unknown>;
  const signedThinking = record.type === "thinking" &&
    [record.signature, record.thinkingSignature].some(value => typeof value === "string" && value.length > 0);
  for (const [key, child] of Object.entries(record)) {
    // Only actual replay blocks own opaque fields; nested tool data cannot opt in.
    if (providerBlocks.has(record) && (
      (record.type === "thinking" && (key === "signature" || key === "thinkingSignature" || (signedThinking && key === "thinking"))) ||
      (record.type === "redacted_thinking" && key === "data") ||
      (record.type === "reasoning" && key === "encrypted_content") ||
      (record.type === "text" && key === "textSignature") ||
      ((record.type === "toolCall" || record.type === undefined) && key === "thoughtSignature") ||
      (record.thought === true && record.thoughtSignature && key === "text")
    )) continue;
    if (typeof child === "string") {
      changed = redactStringField(record, key) || changed;
    } else {
      changed = redactObjectStrings(child, providerBlocks) || changed;
    }
  }
  return changed;
}

/** Redact provider payloads, Pi transcripts, and summary copies in place. */
export function redactProviderPayload(payload: unknown): boolean {
  if (!payload || typeof payload !== "object") return false;
  const root = payload as Record<string, unknown>;
  const providerBlocks = new Set<unknown>();
  // These are root-level transport/hook positions, never recursively discovered in data.
  const lists = Array.isArray(payload) ? [payload] : [root.messages, root.input, root.contents, root.messagesToSummarize, root.turnPrefixMessages];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      if (list === root.input && item.type === "reasoning") providerBlocks.add(item);
      const message = item.type === "message" && item.message ? item.message : item;
      const blocks = message.role === "assistant" ? message.content :
        list === root.contents && message.role === "model" ? message.parts : undefined;
      if (Array.isArray(blocks)) for (const block of blocks) providerBlocks.add(block);
    }
  }
  return redactObjectStrings(payload, providerBlocks);
}

/** Redact every message field serialized into provider context. Mutates Pi's copy. */
export function redactContextMessages(messages: unknown[]): boolean {
  return redactProviderPayload({ messages });
}
