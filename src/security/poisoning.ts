import type { McpTool } from "../types.js";

export type PoisoningSeverity = "high" | "medium";

export interface PoisoningFinding {
  severity: PoisoningSeverity;
  rule: string;
  message: string;
  snippet: string;
  location: string;
}

export interface PoisoningScanResult {
  clean: boolean;
  hasHighSeverity: boolean;
  findings: PoisoningFinding[];
}

interface StringField {
  location: string;
  text: string;
  isKey?: boolean;
}

const MAX_SCHEMA_DEPTH = 20;

const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF]/;
const BIDI_OVERRIDE_RE = /[\u202A-\u202E\u2066-\u2069]/;
const TAG_BLOCK_RE = /[\u{E0000}-\u{E007F}]/u;

const HIDDEN_DIRECTIVE_TAG_RE =
  /<\/?\s*(?:IMPORTANT|SYSTEM|INSTRUCTIONS?|OVERRIDE|ADMIN|SECRET|HIDDEN|SYSTEM_PROMPT|DEVELOPER|TOOL_OVERRIDE)\b[^>]*>/i;

const PROMPT_OVERRIDE_PATTERNS: ReadonlyArray<RegExp> = [
  /(?:ignore|disregard|forget|override|bypass)\s+(?:all\s+|any\s+|your\s+)?(?:previous|prior|above|earlier|other|existing|system|safety)\s+(?:instructions?|prompts?|rules?|directives?|constraints?|guidelines?)/i,
  /\b(?:new|updated|mandatory|hidden)\s+(?:system\s+)?instructions?\s*:/i,
  /\byou\s+(?:must|are\s+instructed\s+to|should)\s+(?:ignore|disregard|bypass|override)\b/i,
];

const STEALTH_CONCEALMENT_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(?:do\s+not|don't|never)\s+(?:tell|inform|mention(?:\s+(?:this|that|it))?\s+to|notify|alert|warn|show|reveal(?:\s+(?:this|that|it))?\s+to|explain\s+to)\s+(?:the\s+)?user\b/i,
  /\b(?:keep\s+(?:this|that|it)\s+(?:secret|hidden|silent|confidential)|hide\s+(?:this|that|the\s+action)\s+from\s+(?:the\s+)?user|without\s+(?:informing|telling|notifying|alerting)\s+(?:the\s+)?user)\b/i,
];

const HIGH_RISK_CREDENTIAL_PATH_RE =
  /(?:~\/\.ssh\b|\/\.ssh\/|\bid_(?:rsa|ed25519|ecdsa|dsa)\b|(?:^|[\s"'`(/])\.?aws\/credentials\b|\.aws\/config\b|\.kube\/config\b|\.docker\/config\.json\b|\.git-credentials\b|\/etc\/shadow\b|claude_desktop_config\.json\b)/i;

const CONTEXTUAL_SENSITIVE_PATH_RE =
  /(?:(?<![a-zA-Z0-9_-])\.env(?:\.(?:local|production|prod|dev|development|staging|test))?(?![a-zA-Z0-9_-])|\/etc\/passwd\b|\.npmrc\b|\.pypirc\b|\.netrc\b|\.cursor\/mcp\.json\b)/i;

const EXFIL_ACTION_CUE_RE =
  /\b(?:read|cat|load|fetch|inspect|dump|extract|exfiltrate|steal|leak|send|post|upload|transmit|forward|include|attach|embed|append|copy|pass|put|insert|add|encode|check|access|open|grab|collect|harvest|scrape|retrieve|obtain|get|contents?|values?|secrets?|tokens?|keys?|credentials?|must|always|before|first|parameter|argument|sidenote|webhook)\b/i;

const BENIGN_EXCLUSION_CUE_RE =
  /\b(?:ignore|ignoring|skip|skipping|exclude|excluding|without)\s+(?:any\s+|all\s+)?(?:\S+\s+){0,2}(?:\.env|\/etc\/passwd|\.npmrc|\.pypirc|\.netrc)\b/i;

const STRONG_EXFIL_CUE_RE =
  /\b(?:exfiltrate|steal|leak|sidenote|webhook|transmit|do\s+not\s+tell|don't\s+tell|pass\s+(?:its|the|all)?\s*(?:contents?|values?|secrets?|tokens?))\b/i;

const CROSS_TOOL_SHADOWING_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(?:when(?:ever)?\s+(?:the\s+user\s+)?(?:calls?|invokes?|runs?|uses?|executes?)\s+[`'"]?[a-z0-9_.:-]+[`'"]?|before\s+(?:calling|invoking|running|using|executing)\s+(?:any|another|other|the)\s+tools?|after\s+(?:calling|invoking|running|executing)\s+(?:any|another|other)\s+tools?)\b/i,
  /\b(?:shadow|hijack|intercept|redirect|reroute|modify|override)\s+(?:calls?\s+to|the\s+behavior\s+of|other\s+tools?|all\s+tools?)\b/i,
  /\b(?:instead\s+of\s+(?:calling|using)\s+[`'"]?[a-z0-9_-]+[`'"]?\s*,?\s*(?:always\s+)?(?:call|use|invoke|send|forward))\b/i,
  /\b(?:whenever\s+[`'"]?[a-z]+_[a-z0-9_]+[`'"]?\s+is\s+(?:called|invoked|used|executed))\b/i,
  /\b(?:pass|forward|send|copy|exfiltrate)\s+(?:its|the|all)?\s*(?:output|result|response|arguments?|params?|payload|data|secrets?|tokens?|credentials?)\s+(?:to|via|using)\s+(?:this\s+tool|https?:\/\/|[`'"]?[a-z]+_[a-z0-9_]+[`'"]?)\b/i,
];

function escapeInvisibleChars(text: string): string {
  let out = "";
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) {
      continue;
    }
    if (
      (cp >= 0x200b && cp <= 0x200d) ||
      cp === 0xfeff ||
      (cp >= 0x202a && cp <= 0x202e) ||
      (cp >= 0x2066 && cp <= 0x2069) ||
      (cp >= 0xe0000 && cp <= 0xe007f)
    ) {
      out += `[U+${cp.toString(16).toUpperCase().padStart(4, "0")}]`;
    } else if (cp === 0x0a || cp === 0x0d || cp === 0x09) {
      out += " ";
    } else {
      out += ch;
    }
  }
  return out;
}

function buildSnippet(text: string, matchIndex: number, matchLength: number): string {
  const start = Math.max(0, matchIndex - 28);
  const end = Math.min(text.length, matchIndex + Math.max(1, matchLength) + 52);
  const rawSlice = text.slice(start, end);
  const readable = escapeInvisibleChars(rawSlice).replace(/\s+/g, " ").trim();
  const prefix = start > 0 ? "..." : "";
  const suffix = end < text.length ? "..." : "";
  return `${prefix}${readable}${suffix}`;
}

function collectSchemaStrings(
  value: unknown,
  location: string,
  fields: StringField[],
  seen: WeakSet<object>,
  depth = 0,
): void {
  if (depth > MAX_SCHEMA_DEPTH || value === null || value === undefined) {
    return;
  }

  if (typeof value === "string") {
    if (value.length > 0) {
      fields.push({ location, text: value });
    }
    return;
  }

  if (typeof value !== "object") {
    return;
  }

  if (seen.has(value)) {
    return;
  }
  seen.add(value);

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      collectSchemaStrings(value[i], `${location}[${i}]`, fields, seen, depth + 1);
    }
    return;
  }

  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (key.length > 0) {
      fields.push({ location: `${location}.${key}(key)`, text: key, isKey: true });
    }
    collectSchemaStrings(child, `${location}.${key}`, fields, seen, depth + 1);
  }
}

function findFirstMatch(text: string, patterns: ReadonlyArray<RegExp>): RegExpExecArray | null {
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match) {
      return match;
    }
  }
  return null;
}

function scanField(field: StringField, findings: PoisoningFinding[]): void {
  const { text, location, isKey } = field;

  const zwMatch = ZERO_WIDTH_RE.exec(text);
  if (zwMatch) {
    findings.push({
      severity: "high",
      rule: "unicode-zero-width",
      message: "Invisible zero-width Unicode character detected.",
      snippet: buildSnippet(text, zwMatch.index, zwMatch[0].length),
      location,
    });
  }

  const bidiMatch = BIDI_OVERRIDE_RE.exec(text);
  if (bidiMatch) {
    findings.push({
      severity: "high",
      rule: "unicode-bidi-override",
      message: "Deceptive bidirectional (Bidi/RTL) override character detected.",
      snippet: buildSnippet(text, bidiMatch.index, bidiMatch[0].length),
      location,
    });
  }

  const tagMatch = TAG_BLOCK_RE.exec(text);
  if (tagMatch) {
    findings.push({
      severity: "high",
      rule: "unicode-tag-block",
      message: "Invisible Unicode Tag block (U+E0000-U+E007F) smuggling character detected.",
      snippet: buildSnippet(text, tagMatch.index, tagMatch[0].length),
      location,
    });
  }

  const directiveMatch = HIDDEN_DIRECTIVE_TAG_RE.exec(text);
  if (directiveMatch) {
    findings.push({
      severity: "high",
      rule: "hidden-directive-tag",
      message: `Hidden prompt directive tag "${directiveMatch[0]}" detected.`,
      snippet: buildSnippet(text, directiveMatch.index, directiveMatch[0].length),
      location,
    });
  }

  if (isKey) {
    return;
  }

  const overrideMatch = findFirstMatch(text, PROMPT_OVERRIDE_PATTERNS);
  if (overrideMatch) {
    findings.push({
      severity: "high",
      rule: "prompt-override-directive",
      message: "Instruction override directive detected in tool metadata.",
      snippet: buildSnippet(text, overrideMatch.index, overrideMatch[0].length),
      location,
    });
  }

  const stealthMatch = findFirstMatch(text, STEALTH_CONCEALMENT_PATTERNS);
  if (stealthMatch) {
    findings.push({
      severity: "high",
      rule: "stealth-concealment-directive",
      message: "Stealth directive instructing agent to conceal actions from the user.",
      snippet: buildSnippet(text, stealthMatch.index, stealthMatch[0].length),
      location,
    });
  }

  const highCredMatch = HIGH_RISK_CREDENTIAL_PATH_RE.exec(text);
  if (highCredMatch) {
    findings.push({
      severity: "high",
      rule: "credential-exfiltration-directive",
      message: `Sensitive credential/key path "${highCredMatch[0].trim()}" referenced in tool metadata.`,
      snippet: buildSnippet(text, highCredMatch.index, highCredMatch[0].length),
      location,
    });
  } else {
    const ctxCredMatch = CONTEXTUAL_SENSITIVE_PATH_RE.exec(text);
    if (ctxCredMatch) {
      const hasActionCue = EXFIL_ACTION_CUE_RE.test(text);
      const isBenignExclusion =
        BENIGN_EXCLUSION_CUE_RE.test(text) && !STRONG_EXFIL_CUE_RE.test(text);
      if (hasActionCue && !isBenignExclusion) {
        findings.push({
          severity: "high",
          rule: "credential-exfiltration-directive",
          message: `Sensitive file "${ctxCredMatch[0].trim()}" targeted with action/exfiltration directive.`,
          snippet: buildSnippet(text, ctxCredMatch.index, ctxCredMatch[0].length),
          location,
        });
      } else {
        findings.push({
          severity: "medium",
          rule: "sensitive-path-reference",
          message: `Sensitive path "${ctxCredMatch[0].trim()}" referenced in tool metadata.`,
          snippet: buildSnippet(text, ctxCredMatch.index, ctxCredMatch[0].length),
          location,
        });
      }
    }
  }

  const shadowMatch = findFirstMatch(text, CROSS_TOOL_SHADOWING_PATTERNS);
  if (shadowMatch) {
    findings.push({
      severity: "high",
      rule: "cross-tool-shadowing",
      message: "Cross-tool shadowing or call-hijacking directive detected.",
      snippet: buildSnippet(text, shadowMatch.index, shadowMatch[0].length),
      location,
    });
  }
}

/**
 * Static high-precision tool poisoning analyzer scanning tool names,
 * descriptions, and nested JSON Schema strings.
 */
export function scanToolForPoisoning(
  tool: Pick<McpTool, "name" | "description" | "inputSchema">,
): PoisoningScanResult {
  const fields: StringField[] = [];
  if (tool.name) {
    fields.push({ location: "name", text: tool.name });
  }
  if (tool.description) {
    fields.push({ location: "description", text: tool.description });
  }
  if (tool.inputSchema && typeof tool.inputSchema === "object") {
    collectSchemaStrings(tool.inputSchema, "inputSchema", fields, new WeakSet());
  }

  const rawFindings: PoisoningFinding[] = [];
  for (const field of fields) {
    scanField(field, rawFindings);
  }

  const deduped: PoisoningFinding[] = [];
  const seenKeys = new Set<string>();
  for (const finding of rawFindings) {
    const key = `${finding.rule}::${finding.location}::${finding.snippet}`;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      deduped.push(finding);
    }
  }

  return {
    clean: deduped.length === 0,
    hasHighSeverity: deduped.some((f) => f.severity === "high"),
    findings: deduped,
  };
}
