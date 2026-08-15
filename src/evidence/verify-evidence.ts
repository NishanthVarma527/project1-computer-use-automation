import { readFile, readdir, stat } from "node:fs/promises";
import { basename, isAbsolute, resolve, sep } from "node:path";
import { CapabilityArtifactSchema } from "../artifact/schema.js";
import type { CapabilityArtifact, RunResult } from "../types.js";

interface EvidenceLogEntry {
  timestamp: string;
  runId: string;
  actor: "system" | "model" | "automation" | "human";
  event: string;
  stepId?: string;
  message: string;
  details?: Record<string, unknown>;
}

interface DemoSummary {
  status?: string;
  planner?: string;
  model?: string;
  discoveryRunId?: string;
  discoveryStatus?: string;
  replayScenarios?: Array<{
    name?: string;
    status?: string;
    code?: string;
    recoveries?: string[];
  }>;
}

function requireCondition(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(resolve(path), "utf8"));
}

async function requireNonEmptyFile(path: string): Promise<void> {
  const fileStats = await stat(resolve(path));
  requireCondition(fileStats.isFile() && fileStats.size > 0, `${path} is empty or missing.`);
}

async function readJsonLines(path: string): Promise<EvidenceLogEntry[]> {
  const source = await readFile(resolve(path), "utf8");
  const lines = source.split(/\r?\n/).filter((line) => line.trim().length > 0);
  requireCondition(lines.length > 0, `${path} is empty.`);
  return lines.map((line, index) => {
    try {
      return JSON.parse(line) as EvidenceLogEntry;
    } catch {
      throw new Error(`${path} contains invalid JSON on line ${index + 1}.`);
    }
  });
}

function requireTypedOutputs(
  result: RunResult,
  artifact: CapabilityArtifact,
  label: string
): void {
  requireCondition(result.status === "success", `${label} did not succeed.`);
  for (const output of artifact.contract.outputs) {
    const value = result.outputs[output.name];
    requireCondition(value !== undefined, `${label} is missing declared output: ${output.name}`);
    requireCondition(
      typeof value === output.type && (output.type !== "number" || Number.isFinite(value)),
      `${label} output ${output.name} does not match type ${output.type}.`
    );
  }
  const declaredNames = new Set(artifact.contract.outputs.map((output) => output.name));
  const unexpectedNames = Object.keys(result.outputs).filter((name) => !declaredNames.has(name));
  requireCondition(unexpectedNames.length === 0, `${label} returned undeclared outputs: ${unexpectedNames.join(", ")}`);
}

function requireLogForRun(
  path: string,
  entries: EvidenceLogEntry[],
  runId: string,
  requiredEvents: string[]
): void {
  for (const [index, entry] of entries.entries()) {
    requireCondition(entry.runId === runId, `${path} line ${index + 1} belongs to a different run.`);
    requireCondition(Number.isFinite(Date.parse(entry.timestamp)), `${path} line ${index + 1} has an invalid timestamp.`);
    requireCondition(entry.message?.length > 0, `${path} line ${index + 1} is missing a message.`);
  }
  for (const event of requiredEvents) {
    requireCondition(entries.some((entry) => entry.event === event), `${path} is missing event: ${event}`);
  }

  let previousIndex = -1;
  for (const event of requiredEvents) {
    const eventIndex = entries.findIndex((entry, index) => index > previousIndex && entry.event === event);
    requireCondition(eventIndex > previousIndex, `${path} has events out of order near: ${event}`);
    previousIndex = eventIndex;
  }
}

function requireNoSecrets(path: string, source: string, sensitiveValues: string[]): void {
  for (const sensitiveValue of sensitiveValues) {
    requireCondition(!source.includes(sensitiveValue), `${path} contains sensitive value ${sensitiveValue}.`);
  }
  requireCondition(
    !/(?:gsk[_][A-Za-z0-9]{12,}|sk[-][A-Za-z0-9_-]{12,}|Bearer\s+[A-Za-z0-9._~+/-]{12,})/i.test(source),
    `${path} appears to contain a secret token.`
  );
}

async function main(): Promise<void> {
  const artifactPath = "evidence/capability.lookup-savings-balance.json";
  const artifactSource = await readFile(resolve(artifactPath), "utf8");
  const artifact = CapabilityArtifactSchema.parse(JSON.parse(artifactSource)) as CapabilityArtifact;
  requireCondition(artifact.provenance.planner !== "fixture", "Submission artifact is fixture-planned, not a genuine LLM run.");
  requireCondition(artifact.contract.outputs.length > 0, "Artifact does not declare any outputs.");
  for (const input of artifact.contract.inputs) {
    if (input.sensitive) {
      requireCondition(input.example === undefined, `Sensitive input ${input.name} persisted an example value.`);
    }
  }
  requireNoSecrets(artifactPath, artifactSource, ["1001"]);

  const discovery = await readJson("evidence/discovery-result.json") as RunResult;
  const success = await readJson("evidence/replay-success-result.json") as RunResult;
  const notFound = await readJson("evidence/replay-not-found-result.json") as RunResult;
  const recovery = await readJson("evidence/replay-recovery-result.json") as RunResult;
  const failure = await readJson("evidence/replay-failure-result.json") as RunResult;
  const summary = await readJson("evidence/demo-summary.json") as DemoSummary;

  const resultFiles = [
    { path: "evidence/discovery-result.json", sensitiveValues: ["1001"] },
    { path: "evidence/replay-success-result.json", sensitiveValues: ["1001"] },
    { path: "evidence/replay-not-found-result.json", sensitiveValues: ["4040"] },
    { path: "evidence/replay-recovery-result.json", sensitiveValues: ["7000"] },
    { path: "evidence/replay-failure-result.json", sensitiveValues: ["9000"] },
    { path: "evidence/demo-summary.json", sensitiveValues: ["1001", "4040", "7000", "9000"] }
  ];
  for (const resultFile of resultFiles) {
    requireNoSecrets(
      resultFile.path,
      await readFile(resolve(resultFile.path), "utf8"),
      resultFile.sensitiveValues
    );
  }

  requireTypedOutputs(discovery, artifact, "Discovery result");
  requireCondition(
    discovery.runId === artifact.provenance.discoveryRunId,
    "Discovery result run ID does not match artifact provenance."
  );
  requireTypedOutputs(success, artifact, "Success replay");
  requireCondition(
    notFound.status === "business_outcome" && notFound.code === "member_not_found",
    "Not-found replay did not return member_not_found."
  );
  requireTypedOutputs(recovery, artifact, "Recovery replay");
  requireCondition(recovery.recoveries.includes("slow_legacy_host"), "Recovery replay did not record slow_legacy_host recovery.");
  requireCondition(
    failure.status === "failure" && failure.error.code === "permission_denied",
    "Failure replay did not return permission_denied."
  );
  if (failure.status === "failure") {
    requireCondition(failure.error.stepId, "Failure replay does not identify the blocked step.");
    requireCondition(failure.error.expected, "Failure replay is missing the expected state.");
    requireCondition(failure.error.observed, "Failure replay is missing the observed state.");
  }

  requireCondition(summary.status === "success", "Demo summary is missing or unsuccessful.");
  requireCondition(summary.planner === artifact.provenance.planner, "Demo summary planner does not match artifact provenance.");
  requireCondition(summary.model === artifact.provenance.model, "Demo summary model does not match artifact provenance.");
  requireCondition(summary.discoveryRunId === artifact.provenance.discoveryRunId, "Demo summary discovery run ID does not match artifact provenance.");
  requireCondition(summary.discoveryStatus === "success", "Demo summary discovery status is not successful.");
  requireCondition(summary.replayScenarios?.length === 4, "Demo summary does not contain all four replay scenarios.");
  const summaryByName = new Map(summary.replayScenarios.map((scenario) => [scenario.name, scenario]));
  requireCondition(summaryByName.size === 4, "Demo summary contains duplicate replay scenario names.");
  requireCondition(summaryByName.get("success")?.status === "success", "Demo summary has an invalid success scenario.");
  requireCondition(
    summaryByName.get("not-found")?.status === "business_outcome"
      && summaryByName.get("not-found")?.code === "member_not_found",
    "Demo summary has an invalid not-found scenario."
  );
  requireCondition(
    summaryByName.get("recovery")?.status === "success"
      && summaryByName.get("recovery")?.recoveries?.includes("slow_legacy_host"),
    "Demo summary has an invalid recovery scenario."
  );
  requireCondition(
    summaryByName.get("failure")?.status === "failure"
      && summaryByName.get("failure")?.code === "permission_denied",
    "Demo summary has an invalid failure scenario."
  );

  const resultRunIds = [discovery.runId, success.runId, notFound.runId, recovery.runId, failure.runId];
  requireCondition(new Set(resultRunIds).size === resultRunIds.length, "Evidence result run IDs are not unique.");

  const logChecks = [
    {
      path: "evidence/discovery-run.jsonl",
      runId: artifact.provenance.discoveryRunId,
      sensitiveValues: ["1001"],
      requiredEvents: ["discovery_started", "decision_made", "action_completed", "discovery_completed"]
    },
    {
      path: "evidence/replay-success.jsonl",
      runId: success.runId,
      sensitiveValues: ["1001"],
      requiredEvents: ["replay_started", "replay_completed"]
    },
    {
      path: "evidence/replay-not-found.jsonl",
      runId: notFound.runId,
      sensitiveValues: ["4040"],
      requiredEvents: ["replay_started", "business_outcome_detected"]
    },
    {
      path: "evidence/replay-recovery.jsonl",
      runId: recovery.runId,
      sensitiveValues: ["7000"],
      requiredEvents: ["replay_started", "runtime_condition_recovered", "replay_completed"]
    },
    {
      path: "evidence/replay-failure.jsonl",
      runId: failure.runId,
      sensitiveValues: ["9000"],
      requiredEvents: ["replay_started", "replay_failed"]
    }
  ];
  for (const logCheck of logChecks) {
    const source = await readFile(resolve(logCheck.path), "utf8");
    requireNoSecrets(logCheck.path, source, logCheck.sensitiveValues);
    const entries = await readJsonLines(logCheck.path);
    requireLogForRun(logCheck.path, entries, logCheck.runId, logCheck.requiredEvents);
    const replayStarted = entries.find((entry) => entry.event === "replay_started");
    if (replayStarted) {
      requireCondition(replayStarted.details?.plannerInvoked === false, `${logCheck.path} does not prove LLM-free replay.`);
    }
  }

  const discoveryLog = await readJsonLines("evidence/discovery-run.jsonl");
  requireCondition(
    discoveryLog.some((entry) => entry.actor === "model" && entry.event === "decision_made"),
    "Discovery log does not contain a model decision."
  );

  requireCondition(failure.status === "failure" && failure.error.evidence, "Failure result does not reference richer evidence.");
  const referencedFailureFiles: string[] = [];
  if (failure.status === "failure" && failure.error.evidence) {
    const evidenceRoot = resolve("evidence");
    for (const evidencePath of [failure.error.evidence.screenshot, failure.error.evidence.snapshot]) {
      requireCondition(evidencePath, "Failure result is missing a screenshot or snapshot reference.");
      requireCondition(!isAbsolute(evidencePath), `Evidence path must be repository-relative: ${evidencePath}`);
      const absoluteEvidencePath = resolve(evidencePath);
      requireCondition(
        absoluteEvidencePath.startsWith(`${evidenceRoot}${sep}`),
        `Evidence path escapes the evidence directory: ${evidencePath}`
      );
      await requireNonEmptyFile(evidencePath);
      requireCondition(
        basename(evidencePath).startsWith(`${failure.runId}-failure.`),
        `Failure evidence does not belong to result run ${failure.runId}: ${evidencePath}`
      );
      referencedFailureFiles.push(basename(evidencePath));
    }
  }

  const failureFiles = await readdir(resolve("evidence/failures"));
  const runFailureFiles = failureFiles
    .filter((filename) => /^(discovery|replay)-.+-failure\.(png|html)$/.test(filename))
    .sort();
  requireCondition(
    JSON.stringify(runFailureFiles) === JSON.stringify(referencedFailureFiles.sort()),
    `Stale or unreferenced run evidence remains: ${runFailureFiles.join(", ")}`
  );

  console.log(JSON.stringify({
    status: "verified",
    planner: artifact.provenance.planner,
    model: artifact.provenance.model,
    discoveryRunId: artifact.provenance.discoveryRunId,
    replayScenarios: ["success", "not-found", "recovery", "failure"]
  }, null, 2));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
