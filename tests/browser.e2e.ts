import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DiscoveryRunner } from "../src/agent/discovery-runner.js";
import { FixturePlanner } from "../src/agent/planner.js";
import { ArtifactRecorder } from "../src/artifact/recorder.js";
import { ControlManager } from "../src/handoff/control-manager.js";
import { startLegacyApp } from "../src/legacy-app/server.js";
import { RunLogger } from "../src/logger.js";
import { PolicyGuard, type PolicyConfig } from "../src/policy.js";
import { ReplayRunner } from "../src/replay/replay-runner.js";
import { BrowserSurface } from "../src/surface/browser-surface.js";

test("a real browser discovers and replays the complete vertical slice", async () => {
  const port = randomInt(42_000, 48_000);
  const app = await startLegacyApp(port);
  const testDirectory = await mkdtemp(join(tmpdir(), "computer-use-browser-e2e-"));
  const policyConfig: PolicyConfig = {
    allowedOrigins: [app.baseUrl],
    allowedExactPaths: ["/"],
    allowedPathPrefixes: ["/members/"],
    allowedActions: ["navigate", "click", "fill", "wait", "extract", "complete"],
    riskyActionHandling: "human_confirmation",
    blockedTargetWords: ["delete", "wire transfer"],
    sensitiveInputNames: ["memberId", "password", "token"]
  };
  const goal = "Look up member {{memberId}} and return their current savings balance.";
  const planner = new FixturePlanner();
  const discoverySurface = new BrowserSurface(true, policyConfig);
  const discoveryLogger = new RunLogger(join(testDirectory, "discovery.jsonl"), ["1001"]);
  const policy = new PolicyGuard(policyConfig);
  const discoveryControl = new ControlManager(discoverySurface, discoveryLogger);
  const recorder = new ArtifactRecorder(
    `discovery-e2e-${randomUUID()}`,
    app.baseUrl,
    goal,
    { memberId: "1001" },
    [{
      name: "memberId",
      type: "string",
      description: "Institution-scoped member identifier.",
      required: true,
      sensitive: true
    }],
    policyConfig,
    planner,
    discoverySurface
  );

  try {
    const discoveryRunner = new DiscoveryRunner(
      discoverySurface,
      planner,
      recorder,
      policy,
      discoveryLogger,
      discoveryControl
    );
    const discovery = await discoveryRunner.run({
      runId: `discovery-e2e-${randomUUID()}`,
      goal,
      targetUrl: app.baseUrl,
      inputs: { memberId: "1001" },
      maxSteps: 10,
      timeoutMs: 30_000,
      evidenceDirectory: join(testDirectory, "failures"),
      waitForHuman: false
    });

    assert.equal(
      discovery.result.status,
      "success",
      `Browser discovery failed. Make sure Chromium is installed with 'npx playwright install chromium'. ${JSON.stringify(discovery.result)}`
    );
    assert.equal(discovery.artifact?.steps.length, 3);
    assert.equal(discovery.artifact?.checkpoint.value, "Member profile loaded successfully.");
    assert.equal(discovery.outputs.savingsBalance, "$4,825.17");

    // Use a fresh browser for replay. This proves the artifact, not leftover UI
    // state from discovery, is what completes the second run.
    const replaySurface = new BrowserSurface(true, policyConfig);
    const replayLogger = new RunLogger(join(testDirectory, "replay.jsonl"), ["1001"]);
    const replayControl = new ControlManager(replaySurface, replayLogger);
    const replayRunner = new ReplayRunner(
      discovery.artifact!,
      replaySurface,
      policy,
      replayLogger,
      replayControl
    );

    try {
      const replay = await replayRunner.run({
        inputs: { memberId: "1001" },
        evidenceDirectory: join(testDirectory, "failures"),
        waitForHuman: false
      });
      assert.equal(replay.status, "success");
      if (replay.status === "success") {
        assert.equal(replay.outputs.savingsBalance, "$4,825.17");
      }
    } finally {
      await replaySurface.close();
    }
  } finally {
    await discoverySurface.close();
    await app.close();
    await rm(testDirectory, { recursive: true, force: true });
  }
});
