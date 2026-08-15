import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { ArtifactRecorder } from "./artifact/recorder.js";
import { CapabilityArtifactSchema } from "./artifact/schema.js";
import { DiscoveryRunner } from "./agent/discovery-runner.js";
import { FixturePlanner, GroqPlanner, OpenAIPlanner, type Planner } from "./agent/planner.js";
import { ControlManager } from "./handoff/control-manager.js";
import { startOperatorConsole } from "./handoff/operator-console.js";
import { startLegacyApp } from "./legacy-app/server.js";
import { RunLogger } from "./logger.js";
import { loadPolicy, PolicyGuard, type PolicyConfig } from "./policy.js";
import { ReplayRunner } from "./replay/replay-runner.js";
import { BrowserSurface } from "./surface/browser-surface.js";
import type { CapabilityArtifact, InputDefinition, RunResult } from "./types.js";

interface ParsedArguments {
  command: string;
  values: Map<string, string[]>;
}

const defaultGoal = "Look up member {{memberId}} and return their current savings balance.";
const defaultArtifactPath = "evidence/capability.lookup-savings-balance.json";
const inputDefinitions: InputDefinition[] = [
  {
    name: "memberId",
    type: "string",
    description: "The institution-scoped member identifier used for the lookup.",
    required: true,
    sensitive: true
  }
];

function parseArguments(argv: string[]): ParsedArguments {
  const command = argv[0] ?? "help";
  const values = new Map<string, string[]>();
  let index = 1;
  while (index < argv.length) {
    const item = argv[index];
    if (!item?.startsWith("--")) {
      throw new Error(`Unexpected argument: ${item}`);
    }
    const key = item.slice(2);
    const nextItem = argv[index + 1];
    const value = nextItem && !nextItem.startsWith("--") ? nextItem : "true";
    values.set(key, [...(values.get(key) ?? []), value]);
    index += value === "true" && nextItem?.startsWith("--") ? 1 : 2;
  }
  return { command, values };
}

function argument(args: ParsedArguments, name: string, fallback?: string): string | undefined {
  return args.values.get(name)?.at(-1) ?? fallback;
}

function parseInputs(args: ParsedArguments, fallback: Record<string, string> = {}): Record<string, string> {
  const inputs = { ...fallback };
  for (const item of args.values.get("input") ?? []) {
    const separator = item.indexOf("=");
    if (separator < 1) {
      throw new Error(`Input must use name=value syntax: ${item}`);
    }
    inputs[item.slice(0, separator)] = item.slice(separator + 1);
  }
  return inputs;
}

function shouldRunHeadless(args: ParsedArguments): boolean {
  const explicit = argument(args, "headless");
  if (explicit) {
    return explicit.toLowerCase() !== "false";
  }
  return (process.env.HEADLESS ?? "true").toLowerCase() !== "false";
}

function sensitiveInputValues(
  inputs: Record<string, string>,
  definitions: InputDefinition[],
  policyConfig: PolicyConfig
): string[] {
  const sensitiveNames = new Set([
    ...policyConfig.sensitiveInputNames.map((name) => name.toLowerCase()),
    ...definitions.filter((definition) => definition.sensitive)
      .map((definition) => definition.name.toLowerCase())
  ]);
  return Object.entries(inputs)
    .filter(([name, value]) => sensitiveNames.has(name.toLowerCase()) && value.length > 0)
    .map(([, value]) => value);
}

function makePlanner(plannerName: string): Planner {
  if (plannerName === "fixture") {
    return new FixturePlanner();
  }
  if (plannerName === "openai") {
    return new OpenAIPlanner();
  }
  if (plannerName === "groq") {
    return new GroqPlanner();
  }
  throw new Error(`Unknown planner: ${plannerName}`);
}

async function saveJson(path: string, value: unknown): Promise<void> {
  const absolutePath = resolve(path);
  await mkdir(dirname(absolutePath), { recursive: true });
  await writeFile(absolutePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function clearLog(path: string): Promise<void> {
  const absolutePath = resolve(path);
  await mkdir(dirname(absolutePath), { recursive: true });
  await writeFile(absolutePath, "", "utf8");
}

async function clearStaleRunEvidence(directory: string): Promise<void> {
  const absoluteDirectory = resolve(directory);
  await mkdir(absoluteDirectory, { recursive: true });
  const filenames = await readdir(absoluteDirectory);
  for (const filename of filenames) {
    const isRunFailure = /^(discovery|replay)-.+-failure\.(png|html)$/.test(filename);
    if (isRunFailure) {
      await rm(resolve(absoluteDirectory, filename));
    }
  }
}

async function clearPreviousDemoEvidence(): Promise<void> {
  const generatedFiles = [
    defaultArtifactPath,
    "evidence/demo-summary.json",
    "evidence/discovery-result.json",
    "evidence/replay-success-result.json",
    "evidence/replay-not-found-result.json",
    "evidence/replay-recovery-result.json",
    "evidence/replay-failure-result.json"
  ];
  for (const file of generatedFiles) {
    await rm(resolve(file), { force: true });
  }
  await clearStaleRunEvidence("evidence/failures");
}

async function publishDemoEvidence(attemptDirectory: string): Promise<void> {
  const textFiles = [
    "capability.lookup-savings-balance.json",
    "demo-summary.json",
    "discovery-result.json",
    "discovery-run.jsonl",
    "replay-success-result.json",
    "replay-success.jsonl",
    "replay-not-found-result.json",
    "replay-not-found.jsonl",
    "replay-recovery-result.json",
    "replay-recovery.jsonl",
    "replay-failure-result.json",
    "replay-failure.jsonl"
  ];

  // Keep the last successful evidence until the whole new demo has passed.
  // This avoids replacing a good submission run with half of a failed attempt.
  await clearPreviousDemoEvidence();
  await mkdir(resolve("evidence/failures"), { recursive: true });

  const attemptPrefix = `${relative(process.cwd(), attemptDirectory).replaceAll("\\", "/")}/failures/`;
  for (const filename of textFiles) {
    const sourcePath = resolve(attemptDirectory, filename);
    const publishedPath = resolve("evidence", filename);
    const sourceText = await readFile(sourcePath, "utf8");
    const publishedText = sourceText.split(attemptPrefix).join("evidence/failures/");
    await writeFile(publishedPath, publishedText, "utf8");
  }

  for (const filename of await readdir(resolve(attemptDirectory, "failures"))) {
    await copyFile(
      resolve(attemptDirectory, "failures", filename),
      resolve("evidence/failures", filename)
    );
  }
}

function hasDeclaredOutputs(result: RunResult, artifact: CapabilityArtifact): boolean {
  if (result.status !== "success") {
    return false;
  }
  return artifact.contract.outputs.length > 0
    && artifact.contract.outputs.every((output) => result.outputs[output.name] !== undefined);
}

function assertDemoScenario(name: string, result: RunResult, artifact: CapabilityArtifact): void {
  if (name === "success" && hasDeclaredOutputs(result, artifact)) {
    return;
  }
  if (name === "not-found" && result.status === "business_outcome" && result.code === "member_not_found") {
    return;
  }
  if (
    name === "recovery"
    && hasDeclaredOutputs(result, artifact)
    && result.recoveries.includes("slow_legacy_host")
  ) {
    return;
  }
  if (name === "failure" && result.status === "failure" && result.error.code === "permission_denied") {
    return;
  }
  throw new Error(`Replay scenario ${name} returned an unexpected result: ${JSON.stringify(result)}`);
}

async function runDiscovery(args: {
  planner: Planner;
  goal: string;
  targetUrl: string;
  inputs: Record<string, string>;
  artifactPath: string;
  logPath: string;
  evidenceDirectory: string;
  policyConfig: PolicyConfig;
  headless: boolean;
  waitForHuman: boolean;
}): Promise<{ artifact?: CapabilityArtifact; result: RunResult }> {
  const runId = `discovery-${randomUUID()}`;
  const surface = new BrowserSurface(args.headless, args.policyConfig);
  const logger = new RunLogger(
    resolve(args.logPath),
    sensitiveInputValues(args.inputs, inputDefinitions, args.policyConfig)
  );
  const policy = new PolicyGuard(args.policyConfig);
  const controlManager = new ControlManager(surface, logger);
  const operatorConsole = args.waitForHuman
    ? await startOperatorConsole(controlManager)
    : undefined;

  if (operatorConsole) {
    console.log(`Operator console: ${operatorConsole.url}`);
  }

  const recorder = new ArtifactRecorder(
    runId,
    args.targetUrl,
    args.goal,
    args.inputs,
    inputDefinitions,
    args.policyConfig,
    args.planner,
    surface
  );
  const runner = new DiscoveryRunner(
    surface,
    args.planner,
    recorder,
    policy,
    logger,
    controlManager
  );

  try {
    const outcome = await runner.run({
      runId,
      goal: args.goal,
      targetUrl: args.targetUrl,
      inputs: args.inputs,
      maxSteps: 10,
      timeoutMs: 60_000,
      evidenceDirectory: resolve(args.evidenceDirectory),
      waitForHuman: args.waitForHuman
    });
    if (outcome.artifact) {
      const artifact = CapabilityArtifactSchema.parse(outcome.artifact) as CapabilityArtifact;
      await saveJson(args.artifactPath, artifact);
      return { artifact, result: outcome.result };
    }
    return { result: outcome.result };
  } finally {
    await operatorConsole?.close();
    await surface.close();
  }
}

async function runReplay(args: {
  artifact: CapabilityArtifact;
  inputs: Record<string, string>;
  logPath: string;
  evidenceDirectory: string;
  policyConfig: PolicyConfig;
  headless: boolean;
  waitForHuman: boolean;
}): Promise<RunResult> {
  const surface = new BrowserSurface(args.headless, args.policyConfig);
  const logger = new RunLogger(
    resolve(args.logPath),
    sensitiveInputValues(args.inputs, args.artifact.contract.inputs, args.policyConfig)
  );
  const policy = new PolicyGuard(args.policyConfig);
  const controlManager = new ControlManager(surface, logger);
  const operatorConsole = args.waitForHuman
    ? await startOperatorConsole(controlManager)
    : undefined;

  if (operatorConsole) {
    console.log(`Operator console: ${operatorConsole.url}`);
  }

  try {
    const runner = new ReplayRunner(args.artifact, surface, policy, logger, controlManager);
    return await runner.run({
      inputs: args.inputs,
      evidenceDirectory: resolve(args.evidenceDirectory),
      waitForHuman: args.waitForHuman
    });
  } finally {
    await operatorConsole?.close();
    await surface.close();
  }
}

async function readArtifact(path: string): Promise<CapabilityArtifact> {
  const source = await readFile(resolve(path), "utf8");
  return CapabilityArtifactSchema.parse(JSON.parse(source)) as CapabilityArtifact;
}

async function runDemo(args: ParsedArguments, policyConfig: PolicyConfig): Promise<void> {
  const plannerName = argument(args, "planner", "fixture")!;
  const planner = makePlanner(plannerName);
  const app = await startLegacyApp();
  const headless = shouldRunHeadless(args);
  const attemptDirectory = resolve("evidence/attempts", `demo-${randomUUID()}`);
  const attemptPath = (filename: string): string => resolve(attemptDirectory, filename);

  try {
    await mkdir(attemptPath("failures"), { recursive: true });
    const evidenceFiles = [
      "discovery-run.jsonl",
      "replay-success.jsonl",
      "replay-not-found.jsonl",
      "replay-recovery.jsonl",
      "replay-failure.jsonl"
    ];
    for (const file of evidenceFiles) {
      await clearLog(attemptPath(file));
    }

    const discovery = await runDiscovery({
      planner,
      goal: defaultGoal,
      targetUrl: app.baseUrl,
      inputs: { memberId: "1001" },
      artifactPath: attemptPath("capability.lookup-savings-balance.json"),
      logPath: attemptPath("discovery-run.jsonl"),
      evidenceDirectory: attemptPath("failures"),
      policyConfig,
      headless,
      waitForHuman: false
    });
    await saveJson(attemptPath("discovery-result.json"), discovery.result);
    if (!discovery.artifact || discovery.result.status !== "success") {
      throw new Error(`Discovery did not complete: ${JSON.stringify(discovery.result)}`);
    }
    if (discovery.artifact.contract.outputs.length === 0) {
      throw new Error("Discovery completed without declaring an output contract.");
    }

    const scenarios = [
      { name: "success", memberId: "1001", logPath: attemptPath("replay-success.jsonl") },
      { name: "not-found", memberId: "4040", logPath: attemptPath("replay-not-found.jsonl") },
      { name: "recovery", memberId: "7000", logPath: attemptPath("replay-recovery.jsonl") },
      { name: "failure", memberId: "9000", logPath: attemptPath("replay-failure.jsonl") }
    ];

    const replaySummary: Array<{
      name: string;
      status: RunResult["status"];
      code?: string;
      recoveries: string[];
    }> = [];
    for (const scenario of scenarios) {
      const result = await runReplay({
        artifact: discovery.artifact,
        inputs: { memberId: scenario.memberId },
        logPath: scenario.logPath,
        evidenceDirectory: attemptPath("failures"),
        policyConfig,
        headless,
        waitForHuman: false
      });
      await saveJson(attemptPath(`replay-${scenario.name}-result.json`), result);
      assertDemoScenario(scenario.name, result, discovery.artifact);
      replaySummary.push({
        name: scenario.name,
        status: result.status,
        ...(result.status === "business_outcome" ? { code: result.code } : {}),
        ...(result.status === "failure" ? { code: result.error.code } : {}),
        recoveries: result.recoveries
      });
    }

    await saveJson(attemptPath("demo-summary.json"), {
      status: "success",
      planner: planner.kind,
      model: planner.model,
      discoveryRunId: discovery.artifact.provenance.discoveryRunId,
      discoveryStatus: discovery.result.status,
      replayScenarios: replaySummary
    });
    await publishDemoEvidence(attemptDirectory);

    console.log(JSON.stringify({
      planner: planner.kind,
      artifact: resolve(defaultArtifactPath),
      evidence: resolve("evidence"),
      verifiedScenarios: replaySummary.map((scenario) => scenario.name),
      note: planner.kind === "fixture"
        ? "Offline evidence is clearly marked as fixture-planned. Run demo:free or demo:live for submission evidence."
        : `Genuine ${planner.kind === "groq" ? "Groq" : "OpenAI"}-planned discovery evidence captured.`
    }, null, 2));
  } finally {
    await app.close();
  }
}

async function runInteractiveHandoff(args: ParsedArguments): Promise<void> {
  const app = await startLegacyApp();
  const policyConfig = await loadPolicy(resolve("config/policy.json"));
  const surface = new BrowserSurface(shouldRunHeadless(args), policyConfig);
  const logPath = "evidence/handoff-run.jsonl";
  await clearLog(logPath);
  const logger = new RunLogger(resolve(logPath));
  const controlManager = new ControlManager(surface, logger);
  const consoleServer = await startOperatorConsole(controlManager);

  try {
    await surface.start();
    await surface.navigate(app.baseUrl);
    console.log(`Open ${consoleServer.url} to control the paused live session.`);
    await controlManager.requestIntervention({
      runId: `handoff-${randomUUID()}`,
      capabilityOrGoal: defaultGoal,
      reason: "Demonstration pause: an operator must perform or approve the lookup.",
      evidenceDirectory: resolve("evidence/failures"),
      waitForHuman: true
    });
    console.log("Control returned to automation. Handoff evidence was saved.");
  } finally {
    await consoleServer.close();
    await surface.close();
    await app.close();
  }
}

function printHelp(): void {
  console.log(`Computer-use capability runner

Commands:
  app       Start the local legacy banking simulator
  discover  Run goal-driven discovery and save a capability artifact
  replay    Replay a saved artifact without an LLM
  demo      Run discovery plus success, outcome, recovery, and failure replays
  handoff   Pause a live session and open the operator console

Use README.md for exact copy-paste commands.`);
}

async function main(): Promise<void> {
  const args = parseArguments(process.argv.slice(2));
  const policyConfig = await loadPolicy(resolve("config/policy.json"));

  if (args.command === "help" || args.command === "--help") {
    printHelp();
    return;
  }

  if (args.command === "app") {
    const app = await startLegacyApp(Number(argument(args, "port", "4173")));
    console.log(`Legacy demo app: ${app.baseUrl}`);
    await new Promise<void>((resolveShutdown) => {
      const shutdown = () => resolveShutdown();
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });
    await app.close();
    return;
  }

  if (args.command === "demo") {
    await runDemo(args, policyConfig);
    return;
  }

  if (args.command === "handoff") {
    await runInteractiveHandoff(args);
    return;
  }

  if (args.command === "discover") {
    const planner = makePlanner(argument(args, "planner", "openai")!);
    const logPath = argument(args, "log", "evidence/discovery-run.jsonl")!;
    await clearLog(logPath);
    const outcome = await runDiscovery({
      planner,
      goal: argument(args, "goal", defaultGoal)!,
      targetUrl: argument(args, "target", "http://127.0.0.1:4173")!,
      inputs: parseInputs(args),
      artifactPath: argument(args, "artifact", defaultArtifactPath)!,
      logPath,
      evidenceDirectory: argument(args, "evidence-dir", "evidence/failures")!,
      policyConfig,
      headless: shouldRunHeadless(args),
      waitForHuman: argument(args, "handoff", "report") === "interactive"
    });
    console.log(JSON.stringify(outcome.result, null, 2));
    return;
  }

  if (args.command === "replay") {
    const artifactPath = argument(args, "artifact", defaultArtifactPath)!;
    const artifact = await readArtifact(artifactPath);
    const logPath = argument(args, "log", "evidence/replay-run.jsonl")!;
    await clearLog(logPath);
    const result = await runReplay({
      artifact,
      inputs: parseInputs(args),
      logPath,
      evidenceDirectory: argument(args, "evidence-dir", "evidence/failures")!,
      policyConfig,
      headless: shouldRunHeadless(args),
      waitForHuman: argument(args, "handoff", "report") === "interactive"
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  throw new Error(`Unknown command: ${args.command}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
