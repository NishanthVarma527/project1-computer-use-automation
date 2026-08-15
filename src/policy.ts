import { readFile } from "node:fs/promises";
import { z } from "zod";
import type { ActionKind, RiskLevel } from "./types.js";

export interface PolicyConfig {
  allowedOrigins: string[];
  allowedExactPaths: string[];
  allowedPathPrefixes: string[];
  allowedActions: ActionKind[];
  riskyActionHandling: "block" | "human_confirmation";
  blockedTargetWords: string[];
  sensitiveInputNames: string[];
}

const PolicyConfigSchema = z.object({
  allowedOrigins: z.array(z.string().url()).min(1),
  allowedExactPaths: z.array(z.string().startsWith("/")),
  allowedPathPrefixes: z.array(z.string().startsWith("/")),
  allowedActions: z.array(z.enum(["navigate", "click", "fill", "wait", "extract", "complete"])).min(1),
  riskyActionHandling: z.enum(["block", "human_confirmation"]),
  blockedTargetWords: z.array(z.string().min(1)),
  sensitiveInputNames: z.array(z.string().min(1))
}).strict();

export class PolicyViolation extends Error {
  constructor(
    message: string,
    readonly code: string
  ) {
    super(message);
  }
}

export async function loadPolicy(path: string): Promise<PolicyConfig> {
  const source = await readFile(path, "utf8");
  return PolicyConfigSchema.parse(JSON.parse(source));
}

export class PolicyGuard {
  constructor(readonly config: PolicyConfig) {}

  assertTarget(targetUrl: string): void {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(targetUrl);
    } catch {
      throw new PolicyViolation(`Target is not a valid URL: ${targetUrl}`, "invalid_target_url");
    }

    if (!["http:", "https:"].includes(parsedUrl.protocol)) {
      throw new PolicyViolation(`Protocol is not allowed: ${parsedUrl.protocol}`, "protocol_blocked");
    }
    if (parsedUrl.username || parsedUrl.password) {
      throw new PolicyViolation("Credentials are not allowed in target URLs.", "url_credentials_blocked");
    }
    if (!this.config.allowedOrigins.includes(parsedUrl.origin)) {
      throw new PolicyViolation(`Origin is not allowed: ${parsedUrl.origin}`, "origin_blocked");
    }

    const pathAllowed = this.config.allowedExactPaths.includes(parsedUrl.pathname)
      || this.config.allowedPathPrefixes.some((prefix) => parsedUrl.pathname.startsWith(prefix));
    if (!pathAllowed) {
      throw new PolicyViolation(`Path is not allowed: ${parsedUrl.pathname}`, "path_blocked");
    }
  }

  assessAction(action: ActionKind, targetDescription: string, risk: RiskLevel): "allow" | "confirm" {
    if (!this.config.allowedActions.includes(action)) {
      throw new PolicyViolation(`Action is not allowed: ${action}`, "action_blocked");
    }

    const normalizedTarget = targetDescription.toLowerCase();
    const hasBlockedPhrase = this.config.blockedTargetWords.some((word) =>
      normalizedTarget.includes(word.toLowerCase())
    );
    if (hasBlockedPhrase) {
      throw new PolicyViolation(
        `Target matches a blocked operation: ${targetDescription}`,
        "risky_target_blocked"
      );
    }

    if (risk === "irreversible") {
      if (this.config.riskyActionHandling === "block") {
        throw new PolicyViolation("Irreversible action blocked by policy", "irreversible_blocked");
      }
      return "confirm";
    }

    return "allow";
  }
}
