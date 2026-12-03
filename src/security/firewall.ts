import { performance } from "node:perf_hooks";
import { JSON_RPC_SECURITY_ERROR } from "../jsonrpc.js";
import type { McpTool } from "../types.js";
import {
  type McpSieveLockfile,
  computeToolHash,
  formatHashPrefix,
} from "./lockfile.js";
import {
  type PoisoningFinding,
  type PoisoningScanResult,
  scanToolForPoisoning,
} from "./poisoning.js";

export type SecurityMode = "enforce" | "audit" | "off";

export type ToolSecurityReason =
  | "hash_mismatch"
  | "unpinned_tool"
  | "tool_poisoning"
  | "session_mutation";

export interface ToolSecurityAssessment {
  serverName: string;
  rawToolName: string;
  sha256: string;
  expectedSha256: string | null;
  hashMatched: boolean | null;
  pinned: boolean;
  mutatedMidSession: boolean;
  poisoning: PoisoningScanResult;
  blocked: boolean;
  reasons: ToolSecurityReason[];
  findings: PoisoningFinding[];
  durationMs: number;
}

export interface ServerVerificationReport {
  serverName: string;
  mode: SecurityMode;
  context: "initial" | "refresh";
  totalTools: number;
  blockedCount: number;
  warningCount: number;
  durationMs: number;
  assessments: ToolSecurityAssessment[];
}

export interface SecurityViolationData {
  type: "mcp_sieve_security_violation";
  mode: SecurityMode;
  server: string;
  tool: string;
  exposedToolName: string;
  reasons: ToolSecurityReason[];
  expectedHashPrefix: string | null;
  actualHashPrefix: string;
  expectedSha256: string | null;
  actualSha256: string;
  poisoningRules: string[];
  poisoningFindings: PoisoningFinding[];
}

/**
 * Structured error raised when Fail-Closed security enforcement blocks a tool.
 */
export class SecurityViolationError extends Error {
  readonly code = JSON_RPC_SECURITY_ERROR;
  readonly data: SecurityViolationData;

  constructor(message: string, data: SecurityViolationData) {
    super(message);
    this.name = "SecurityViolationError";
    this.data = data;
  }
}

export function parseSecurityMode(raw: string): SecurityMode {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "enforce" || normalized === "audit" || normalized === "off") {
    return normalized;
  }
  throw new Error(
    `Invalid security mode "${raw}". Expected one of: enforce, audit, off.`,
  );
}

/**
 * Resolves security mode with precedence:
 * 1. CLI `--security`
 * 2. Environment variable `MCP_SIEVE_SECURITY`
 * 3. `enforce` when a lockfile is present, `audit` otherwise.
 */
export function resolveSecurityMode(options: {
  cliMode?: string;
  envMode?: string;
  hasLockfile: boolean;
}): SecurityMode {
  if (options.cliMode !== undefined) {
    return parseSecurityMode(options.cliMode);
  }
  if (options.envMode !== undefined && options.envMode.trim().length > 0) {
    return parseSecurityMode(options.envMode);
  }
  return options.hasLockfile ? "enforce" : "audit";
}

export interface SecurityFirewallOptions {
  mode: SecurityMode;
  lockfile?: McpSieveLockfile | null;
  logger?: (line: string) => void;
}

function makeToolKey(serverName: string, rawToolName: string): string {
  return `${serverName}\0${rawToolName}`;
}

export function formatViolationMessage(
  assessment: ToolSecurityAssessment,
  exposedToolName?: string,
): string {
  const toolDisplay =
    exposedToolName && exposedToolName !== assessment.rawToolName
      ? `${assessment.rawToolName} (${exposedToolName})`
      : assessment.rawToolName;

  const actualPrefix = formatHashPrefix(assessment.sha256);
  const expectedPrefix = assessment.expectedSha256
    ? formatHashPrefix(assessment.expectedSha256)
    : "none";

  const details: string[] = [];
  if (assessment.reasons.includes("hash_mismatch")) {
    details.push(
      `SHA-256 hash mismatch (expected sha256:${expectedPrefix}, actual sha256:${actualPrefix})`,
    );
  } else if (assessment.reasons.includes("unpinned_tool")) {
    details.push(`tool is unpinned in lockfile (actual sha256:${actualPrefix})`);
  } else if (assessment.reasons.includes("session_mutation")) {
    details.push(
      `mid-session rug-pull mutation detected (baseline sha256:${expectedPrefix}, actual sha256:${actualPrefix})`,
    );
  }

  const highRules = Array.from(
    new Set(
      assessment.findings
        .filter((f) => f.severity === "high")
        .map((f) => f.rule),
    ),
  );
  if (highRules.length > 0) {
    details.push(`poisoning rules detected: [${highRules.join(", ")}]`);
  }

  if (details.length === 0) {
    details.push(`blocked by security policy (sha256:${actualPrefix})`);
  }

  return `Security policy blocked tool "${toolDisplay}" on server "${assessment.serverName}": ${details.join("; ")}.`;
}

/**
 * Runtime Rug-Pull Firewall verifying tool integrity against `mcp-sieve.lock.json`,
 * mid-session `notifications/tools/list_changed` mutations, and static poisoning rules.
 */
export class SecurityFirewall {
  readonly mode: SecurityMode;
  private readonly lockfile: McpSieveLockfile | null;
  private readonly logger: (line: string) => void;
  private readonly assessments = new Map<string, ToolSecurityAssessment>();
  private readonly sessionBaselineHashes = new Map<string, string>();
  private readonly serverTools = new Map<string, Set<string>>();

  constructor(options: SecurityFirewallOptions) {
    this.mode = options.mode;
    this.lockfile = options.lockfile ?? null;
    this.logger = options.logger ?? ((line) => process.stderr.write(`${line}\n`));
  }

  get hasLockfile(): boolean {
    return this.lockfile !== null;
  }

  verifyServerTools(
    serverName: string,
    tools: ReadonlyArray<McpTool>,
    context: "initial" | "refresh" = "initial",
  ): ServerVerificationReport {
    const start = performance.now();

    const previousToolNames = this.serverTools.get(serverName);
    if (previousToolNames) {
      for (const oldName of previousToolNames) {
        this.assessments.delete(makeToolKey(serverName, oldName));
      }
    }

    const currentToolNames = new Set<string>();
    const assessments: ToolSecurityAssessment[] = [];
    let blockedCount = 0;
    let warningCount = 0;

    for (const tool of tools) {
      const toolStart = performance.now();
      currentToolNames.add(tool.name);
      const key = makeToolKey(serverName, tool.name);
      const sha256 = computeToolHash(tool);

      if (this.mode === "off") {
        const assessment: ToolSecurityAssessment = {
          serverName,
          rawToolName: tool.name,
          sha256,
          expectedSha256: null,
          hashMatched: null,
          pinned: false,
          mutatedMidSession: false,
          poisoning: { clean: true, hasHighSeverity: false, findings: [] },
          blocked: false,
          reasons: [],
          findings: [],
          durationMs: Number((performance.now() - toolStart).toFixed(3)),
        };
        this.assessments.set(key, assessment);
        assessments.push(assessment);
        continue;
      }

      const baselineSha256 = this.sessionBaselineHashes.get(key);
      if (context === "initial" && baselineSha256 === undefined) {
        this.sessionBaselineHashes.set(key, sha256);
      }
      const mutatedMidSession =
        context === "refresh" &&
        baselineSha256 !== undefined &&
        baselineSha256 !== sha256;

      const poisoning = scanToolForPoisoning(tool);
      const reasons: ToolSecurityReason[] = [];

      let expectedSha256: string | null = null;
      let hashMatched: boolean | null = null;
      let pinned = false;

      if (this.lockfile) {
        const lockEntry = this.lockfile.servers[serverName]?.[tool.name];
        if (!lockEntry) {
          pinned = false;
          hashMatched = false;
          reasons.push("unpinned_tool");
        } else {
          pinned = true;
          expectedSha256 = lockEntry.sha256;
          if (lockEntry.sha256 !== sha256) {
            hashMatched = false;
            reasons.push("hash_mismatch");
          } else {
            hashMatched = true;
          }
        }
      } else {
        if (this.mode === "enforce") {
          reasons.push("unpinned_tool");
        }
        if (mutatedMidSession && baselineSha256) {
          expectedSha256 = baselineSha256;
          hashMatched = false;
          reasons.push("session_mutation");
        }
      }

      if (poisoning.hasHighSeverity) {
        reasons.push("tool_poisoning");
      }

      const blocked = this.mode === "enforce" && reasons.length > 0;
      if (blocked) {
        blockedCount += 1;
      } else if (reasons.length > 0 || poisoning.findings.length > 0) {
        warningCount += 1;
      }

      const assessment: ToolSecurityAssessment = {
        serverName,
        rawToolName: tool.name,
        sha256,
        expectedSha256,
        hashMatched,
        pinned,
        mutatedMidSession,
        poisoning,
        blocked,
        reasons,
        findings: poisoning.findings,
        durationMs: Number((performance.now() - toolStart).toFixed(3)),
      };

      this.assessments.set(key, assessment);
      assessments.push(assessment);
    }

    const totalDurationMs = Number((performance.now() - start).toFixed(3));
    this.serverTools.set(serverName, currentToolNames);

    for (const assessment of assessments) {
      this.logAssessment(assessment, context);
    }

    return {
      serverName,
      mode: this.mode,
      context,
      totalTools: tools.length,
      blockedCount,
      warningCount,
      durationMs: totalDurationMs,
      assessments,
    };
  }

  getAssessment(serverName: string, rawToolName: string): ToolSecurityAssessment | undefined {
    return this.assessments.get(makeToolKey(serverName, rawToolName));
  }

  assertToolAllowed(serverName: string, rawToolName: string, exposedToolName?: string): void {
    if (this.mode === "off") {
      return;
    }

    const assessment = this.assessments.get(makeToolKey(serverName, rawToolName));
    if (!assessment) {
      if (this.mode === "enforce") {
        throw new SecurityViolationError(
          `Security policy blocked unverified tool "${rawToolName}" on server "${serverName}".`,
          {
            type: "mcp_sieve_security_violation",
            mode: this.mode,
            server: serverName,
            tool: rawToolName,
            exposedToolName: exposedToolName ?? rawToolName,
            reasons: ["unpinned_tool"],
            expectedHashPrefix: null,
            actualHashPrefix: "unknown",
            expectedSha256: null,
            actualSha256: "",
            poisoningRules: [],
            poisoningFindings: [],
          },
        );
      }
      return;
    }

    if (!assessment.blocked) {
      return;
    }

    const poisoningRules = Array.from(new Set(assessment.findings.map((f) => f.rule)));
    throw new SecurityViolationError(formatViolationMessage(assessment, exposedToolName), {
      type: "mcp_sieve_security_violation",
      mode: this.mode,
      server: serverName,
      tool: rawToolName,
      exposedToolName: exposedToolName ?? rawToolName,
      reasons: [...assessment.reasons],
      expectedHashPrefix: assessment.expectedSha256
        ? formatHashPrefix(assessment.expectedSha256)
        : null,
      actualHashPrefix: formatHashPrefix(assessment.sha256),
      expectedSha256: assessment.expectedSha256,
      actualSha256: assessment.sha256,
      poisoningRules,
      poisoningFindings: [...assessment.findings],
    });
  }

  private logAssessment(
    assessment: ToolSecurityAssessment,
    context: "initial" | "refresh",
  ): void {
    if (assessment.reasons.length === 0 && assessment.findings.length === 0) {
      return;
    }

    const tag = assessment.blocked ? "SECURITY BLOCK" : "SECURITY AUDIT";
    const expected = assessment.expectedSha256
      ? formatHashPrefix(assessment.expectedSha256)
      : "none";
    const actual = formatHashPrefix(assessment.sha256);
    const reasonLabel =
      assessment.reasons.length > 0 ? assessment.reasons.join(",") : "poisoning_warning";

    this.logger(
      `[mcp-sieve][${tag}] server=${assessment.serverName} tool=${assessment.rawToolName} phase=${context} reason=${reasonLabel} expected=${expected} actual=${actual} (${assessment.durationMs}ms)`,
    );

    for (const finding of assessment.findings) {
      this.logger(
        `[mcp-sieve][${tag}]   finding severity=${finding.severity} rule=${finding.rule} location=${finding.location} snippet=${JSON.stringify(finding.snippet)}`,
      );
    }
  }
}
