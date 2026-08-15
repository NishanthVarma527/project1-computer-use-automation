import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { ArtifactRecorder } from "../src/artifact/recorder.js";
import { CapabilityArtifactSchema } from "../src/artifact/schema.js";
import { DiscoveryRunner } from "../src/agent/discovery-runner.js";
import { ControlManager } from "../src/handoff/control-manager.js";
import { parseOperatorCommand } from "../src/handoff/operator-command.js";
import { RunLogger } from "../src/logger.js";
import { PolicyGuard, PolicyViolation, type PolicyConfig } from "../src/policy.js";
import { redactForLog } from "../src/redaction.js";
import { ReplayRunner } from "../src/replay/replay-runner.js";
import type { AgentDecision, AgentTarget } from "../src/agent/decision.js";
import {
  normalizeGroqOutput,
  normalizeGroqRisk,
  validateDecisionForCurrentScreen,
  type Planner
} from "../src/agent/planner.js";
import type { ActionResult, ComputerSurface } from "../src/surface/surface.js";
import { BrowserSurface } from "../src/surface/browser-surface.js";
import type {
  ActionKind,
  CapabilityArtifact,
  LocatorBundle,
  LocatorSpec,
  RunResult,
  StepExpectation,
  SurfaceObservation
} from "../src/types.js";

const policyConfig: PolicyConfig = {
  allowedOrigins: ["http://127.0.0.1:4173"],
  allowedExactPaths: ["/"],
  allowedPathPrefixes: ["/members/"],
  allowedActions: ["navigate", "click", "fill", "wait", "extract", "complete"],
  riskyActionHandling: "human_confirmation",
  blockedTargetWords: ["delete", "wire transfer"],
  sensitiveInputNames: ["memberId", "password", "token"]
};

async function waitForController(
  control: ControlManager,
  expectedController: "automation" | "human" | "unassigned",
  timeoutMs = 1_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  // The handoff writes evidence before changing control, so wait for the
  // state we actually care about instead of guessing how long that takes.
  while (Date.now() < deadline) {
    if (control.getState().controller === expectedController) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }

  assert.equal(control.getState().controller, expectedController);
}

const memberField: LocatorBundle = {
  preferred: { kind: "label", value: "Member number", exact: true },
  fallbacks: [{ kind: "role", role: "textbox", value: "Member number", exact: true }],
  rationale: "The field label is stable across branding changes."
};

const findButton: LocatorBundle = {
  preferred: { kind: "role", role: "button", value: "Find member", exact: true },
  fallbacks: [{ kind: "text", value: "Find member", exact: true }],
  rationale: "The accessible button name describes the business action."
};

const savingsCell: LocatorBundle = {
  preferred: {
    kind: "css",
    value: 'table[aria-label="Member profile"] tr:has-text("Savings balance") td:last-child'
  },
  fallbacks: [{ kind: "css", value: 'tr:has-text("Savings balance") td:last-child' }],
  rationale: "The dynamic value is anchored to a stable row label."
};

function exampleArtifact(): CapabilityArtifact {
  return {
    schemaVersion: "1.0",
    capabilityVersion: "1.0.0",
    id: "northstar.lookup-savings-balance",
    name: "Look up savings balance",
    description: "Look up a member and return the savings balance.",
    app: {
      vendor: "Northstar (demo)",
      product: "Core 7.4 training console",
      surface: "legacy_web",
      baseUrl: "http://127.0.0.1:4173",
      tenantProfile: "base"
    },
    contract: {
      inputs: [{
        name: "memberId",
        type: "string",
        description: "Institution-scoped member identifier.",
        required: true,
        sensitive: true
      }],
      outputs: [{
        name: "savingsBalance",
        type: "string",
        description: "Displayed savings balance."
      }],
      resultStatuses: ["success", "business_outcome", "failure", "intervention_required"]
    },
    policy: {
      allowedOrigins: policyConfig.allowedOrigins,
      allowedExactPaths: policyConfig.allowedExactPaths,
      allowedPathPrefixes: policyConfig.allowedPathPrefixes,
      allowedActions: policyConfig.allowedActions,
      irreversibleActionHandling: "human_confirmation"
    },
    steps: [
      {
        id: "step-01",
        action: "fill",
        description: "Enter the member number.",
        target: memberField,
        valueTemplate: "{{memberId}}",
        risk: "safe",
        expectation: { kind: "none", timeoutMs: 1_000 }
      },
      {
        id: "step-02",
        action: "click",
        description: "Submit the lookup.",
        target: findButton,
        risk: "safe",
        expectation: { kind: "none", timeoutMs: 1_000 }
      },
      {
        id: "step-03",
        action: "extract",
        description: "Read the savings balance.",
        target: savingsCell,
        extract: { outputName: "savingsBalance", type: "string", source: "text" },
        risk: "safe",
        expectation: { kind: "none", timeoutMs: 1_000 }
      }
    ],
    runtimeRules: [
      {
        code: "member_not_found",
        category: "business_outcome",
        description: "No member exists for the supplied identifier.",
        signal: { kind: "text", value: "No member matched that identifier.", exact: false }
      },
      {
        code: "slow_legacy_host",
        category: "recoverable",
        description: "The host is still loading.",
        signal: { kind: "text", value: "Loading member record. Please wait...", exact: false },
        recovery: { action: "wait", waitMs: 10, maxAttempts: 3 }
      },
      {
        code: "permission_denied",
        category: "hard_failure",
        description: "The operator cannot view this record.",
        signal: { kind: "text", value: "Your operator role cannot view this member.", exact: false }
      }
    ],
    checkpoint: {
      kind: "text_visible",
      value: "Member profile loaded successfully.",
      timeoutMs: 1_000
    },
    provenance: {
      discoveryRunId: "discovery-test",
      planner: "fixture",
      model: "fixture-planner-v1",
      createdAt: "2026-08-14T12:00:00.000Z",
      approvalState: "draft"
    }
  };
}

class FakeSurface implements ComputerSurface {
  readonly kind = "legacy_web" as const;
  state: "blank" | "search" | "loading" | "profile" | "not_found" | "denied" = "blank";
  filledMemberId = "";
  waits = 0;
  humanClicks = 0;
  private url = "about:blank";

  async start(): Promise<void> {}
  async close(): Promise<void> {}
  currentUrl(): string { return this.url; }
  async navigate(url: string): Promise<void> { this.url = url; this.state = "search"; }
  async observe(): Promise<SurfaceObservation> {
    return {
      url: this.url,
      title: this.state,
      accessibilityTree: "",
      visibleText: this.visibleText(),
      textFragments: this.state === "profile"
        ? ["Member Profile", "Member profile loaded successfully."]
        : [this.visibleText()],
      controls: []
    };
  }
  async act(): Promise<ActionResult> { return {}; }
  async extract(): Promise<unknown> { return "$4,825.17"; }
  locatorBundleFor(_target: AgentTarget): LocatorBundle { return memberField; }
  async isVisible(locator: LocatorSpec): Promise<boolean> {
    if (locator.value.includes("No member")) return this.state === "not_found";
    if (locator.value.includes("Loading member")) return this.state === "loading";
    if (locator.value.includes("operator role")) return this.state === "denied";
    return false;
  }
  async read(locator: LocatorSpec): Promise<string> { return locator.value; }
  async click(locator: LocatorSpec): Promise<void> {
    this.humanClicks += 1;
    if (locator.value === "Resolve permission") {
      this.state = "profile";
    }
  }
  async fill(_locator: LocatorSpec, value: string): Promise<void> { this.filledMemberId = value; }
  async clickBundle(): Promise<void> {
    if (this.filledMemberId === "4040") this.state = "not_found";
    else if (this.filledMemberId === "7000") this.state = "loading";
    else if (this.filledMemberId === "9000") this.state = "denied";
    else this.state = "profile";
  }
  async fillBundle(_bundle: LocatorBundle, value: string): Promise<void> { this.filledMemberId = value; }
  async extractBundle(): Promise<unknown> {
    if (this.state !== "profile") throw new Error("Profile is not ready.");
    return this.filledMemberId === "7000" ? "$77.00" : "$4,825.17";
  }
  async wait(): Promise<void> {
    this.waits += 1;
    if (this.state === "loading" && this.waits >= 2) this.state = "profile";
  }
  async verify(expectation: StepExpectation): Promise<{ ok: boolean; observed: string }> {
    if (expectation.kind === "none") return { ok: true, observed: "none" };
    if (expectation.kind === "url_contains") {
      const ok = Boolean(expectation.value && this.url.includes(expectation.value));
      return { ok, observed: this.url };
    }
    if (expectation.kind === "text_visible") {
      const ok = Boolean(expectation.value && this.visibleText().includes(expectation.value));
      return { ok, observed: this.visibleText() };
    }
    return { ok: this.state === "profile", observed: this.state };
  }
  async saveScreenshot(): Promise<void> {}
  async saveSnapshot(): Promise<void> {}

  private visibleText(): string {
    if (this.state === "profile") return "Member Profile Member profile loaded successfully.";
    if (this.state === "not_found") return "No member matched that identifier.";
    if (this.state === "loading") return "Loading member record. Please wait...";
    if (this.state === "denied") return "Your operator role cannot view this member.";
    return this.state;
  }
}

async function replay(memberId: string): Promise<{ result: RunResult; surface: FakeSurface }> {
  const artifact = exampleArtifact();
  const surface = new FakeSurface();
  const result = await replayArtifact(artifact, surface, { memberId });
  return { result, surface };
}

async function replayArtifact(
  artifact: CapabilityArtifact,
  surface: ComputerSurface,
  inputs: Record<string, string>
): Promise<RunResult> {
  const logger = new RunLogger(`/tmp/computer-use-test-${randomUUID()}.jsonl`);
  const policy = new PolicyGuard(policyConfig);
  const control = new ControlManager(surface, logger);
  const runner = new ReplayRunner(artifact, surface, policy, logger, control);
  return runner.run({
    inputs,
    evidenceDirectory: "/tmp/computer-use-test-evidence",
    waitForHuman: false
  });
}

test("artifact contract validates as a typed, versioned capability", () => {
  const parsed = CapabilityArtifactSchema.parse(exampleArtifact());
  assert.equal(parsed.schemaVersion, "1.0");
  const firstStep = parsed.steps[0];
  assert.equal(firstStep?.action, "fill");
  if (firstStep?.action === "fill") {
    assert.equal(firstStep.valueTemplate, "{{memberId}}");
  }
  assert.equal(parsed.contract.resultStatuses[1], "business_outcome");
});

test("artifact schema rejects incomplete steps and weak final checkpoints", () => {
  const incompleteFill = structuredClone(exampleArtifact()) as unknown as Record<string, unknown>;
  const fillSteps = incompleteFill.steps as Array<Record<string, unknown>>;
  delete fillSteps[0]?.target;
  delete fillSteps[0]?.valueTemplate;
  assert.throws(() => CapabilityArtifactSchema.parse(incompleteFill));

  const noFinalCheckpoint = structuredClone(exampleArtifact()) as unknown as Record<string, unknown>;
  noFinalCheckpoint.checkpoint = { kind: "none", timeoutMs: 1_000 };
  assert.throws(() => CapabilityArtifactSchema.parse(noFinalCheckpoint));

  const undeclaredExtraction = structuredClone(exampleArtifact()) as unknown as Record<string, unknown>;
  const extractionSteps = undeclaredExtraction.steps as Array<Record<string, unknown>>;
  const extraction = extractionSteps[2]?.extract as Record<string, unknown>;
  extraction.outputName = "notDeclared";
  assert.throws(() => CapabilityArtifactSchema.parse(undeclaredExtraction));

  const incompleteRoleLocator = structuredClone(exampleArtifact()) as unknown as Record<string, unknown>;
  const roleSteps = incompleteRoleLocator.steps as Array<Record<string, unknown>>;
  const roleTarget = roleSteps[1]?.target as Record<string, unknown>;
  const preferredRole = roleTarget.preferred as Record<string, unknown>;
  delete preferredRole.role;
  assert.throws(() => CapabilityArtifactSchema.parse(incompleteRoleLocator));

  const invalidRecovery = structuredClone(exampleArtifact()) as unknown as Record<string, unknown>;
  const runtimeRules = invalidRecovery.runtimeRules as Array<Record<string, unknown>>;
  const recoverableRule = runtimeRules.find((rule) => rule.category === "recoverable");
  if (!recoverableRule) throw new Error("Expected recoverable fixture rule.");
  delete recoverableRule.recovery;
  assert.throws(() => CapabilityArtifactSchema.parse(invalidRecovery));
});

test("policy blocks unlisted origins, paths, and dangerous targets", () => {
  const policy = new PolicyGuard(policyConfig);
  assert.doesNotThrow(() => policy.assertTarget("http://127.0.0.1:4173/members/1001"));
  assert.throws(
    () => policy.assertTarget("https://example.com/members/1001"),
    (error: unknown) => error instanceof PolicyViolation && error.code === "origin_blocked"
  );
  assert.throws(
    () => policy.assertTarget("http://127.0.0.1:4173/admin"),
    (error: unknown) => error instanceof PolicyViolation && error.code === "path_blocked"
  );
  assert.throws(
    () => policy.assertTarget("http://operator:secret@127.0.0.1:4173/"),
    (error: unknown) => error instanceof PolicyViolation && error.code === "url_credentials_blocked"
  );
  assert.throws(
    () => policy.assertTarget("data:text/html,unsafe"),
    (error: unknown) => error instanceof PolicyViolation && error.code === "protocol_blocked"
  );
  assert.throws(() => policy.assessAction("click", "Delete member", "safe"));
  assert.throws(() => policy.assessAction("click", "Delete member", "irreversible"));
  assert.equal(policy.assessAction("click", "Open confirmation", "irreversible"), "confirm");
});

test("logs redact secrets, identifiers, account numbers, and email addresses", () => {
  const openAiToken = ["sk", "exampleabcdefghijkl"].join("-");
  const redacted = redactForLog({
    memberId: "1001",
    token: openAiToken,
    note: "Contact person@example.com or use 4111 1111 1111 1111"
  }) as Record<string, unknown>;
  assert.equal(redacted.memberId, "[REDACTED]");
  assert.equal(redacted.token, "[REDACTED]");
  assert.match(String(redacted.note), /REDACTED_EMAIL/);
  assert.match(String(redacted.note), /REDACTED_ACCOUNT_NUMBER/);

  const groqToken = ["gsk", "abcdefghijklmnopqrstuvwxyz123456"].join("_");
  const bearerToken = "abcdefghijklmnopqrstuvwxyz";
  const freeTextSecrets = redactForLog(`Groq ${groqToken} and Bearer ${bearerToken}`);
  assert.equal(String(freeTextSecrets).includes(groqToken), false);
  assert.equal(String(freeTextSecrets).includes(bearerToken), false);
  assert.match(String(freeTextSecrets), /REDACTED_API_KEY/);
  assert.match(String(freeTextSecrets), /REDACTED_TOKEN/);
});

test("Groq risk wording is normalized without weakening clear high-risk labels", () => {
  assert.equal(normalizeGroqRisk("low risk", "click"), "safe");
  assert.equal(normalizeGroqRisk("safe (read-only)", "extract"), "safe");
  assert.equal(normalizeGroqRisk("moderate risk", "fill"), "reversible");
  assert.equal(normalizeGroqRisk("high risk - permanent", "click"), "irreversible");
  assert.throws(
    () => normalizeGroqRisk("routine UI action", "click"),
    /unsupported risk classification/
  );

  const visibleCellOutput = normalizeGroqOutput({
    name: "savingsBalance",
    type: "currency",
    description: "Displayed savings balance",
    source: "cell content"
  }, "extract");
  assert.equal(visibleCellOutput?.type, "string");
  assert.equal(visibleCellOutput?.source, "text");

  const fallbackOutput = normalizeGroqOutput({}, "extract");
  assert.equal(fallbackOutput?.name, "extractedValue");
  assert.equal(fallbackOutput?.source, "text");

  const textOutputWithIrrelevantAttribute = normalizeGroqOutput({
    name: "savingsBalance",
    type: "string",
    description: "Displayed savings balance",
    source: "text",
    attribute: "innerText",
    pattern: "null"
  }, "extract");
  assert.equal(textOutputWithIrrelevantAttribute?.attribute, null);
  assert.equal(textOutputWithIrrelevantAttribute?.pattern, null);
});

test("artifact recorder omits an irrelevant attribute from text extraction", () => {
  const surface = new FakeSurface();
  const planner: Planner = {
    kind: "groq",
    model: "test-model",
    async decide() {
      throw new Error("Planner is not used by this recorder test.");
    }
  };
  const recorder = new ArtifactRecorder(
    "discovery-recorder-source-fields",
    "http://127.0.0.1:4173",
    "Read the savings balance.",
    {},
    [],
    policyConfig,
    planner,
    surface
  );
  recorder.record({
    action: "extract",
    reason: "Read the visible savings balance text.",
    target: {
      role: "cell",
      name: "Savings balance",
      label: null,
      placeholder: null,
      text: "Savings balance",
      relation: "following_cell"
    },
    value: null,
    waitMs: null,
    risk: "safe",
    output: {
      name: "savingsBalance",
      type: "string",
      description: "Displayed savings balance.",
      source: "text",
      attribute: "innerText",
      pattern: null
    },
    checkpoint: null,
    escalationReason: null
  });
  recorder.record({
    action: "complete",
    reason: "The stable member profile status is visible.",
    target: null,
    value: null,
    waitMs: null,
    risk: "safe",
    output: null,
    checkpoint: {
      kind: "text_visible",
      value: "Member profile loaded successfully.",
      target: null
    },
    escalationReason: null
  });

  const artifact = recorder.build();
  const extractionStep = artifact.steps[0];
  assert.equal(extractionStep?.extract?.source, "text");
  assert.equal(extractionStep?.extract?.attribute, undefined);
  assert.doesNotThrow(() => CapabilityArtifactSchema.parse(artifact));
});

test("a visible legacy table row is sent back to Groq as a correction instead of being hardcoded", () => {
  const uncertainDecision: AgentDecision = {
    action: "wait",
    reason: "The table structure is unclear.",
    target: null,
    value: null,
    waitMs: 500,
    risk: "safe",
    output: null,
    checkpoint: null,
    escalationReason: "Unable to locate savings balance element; UI structure unknown."
  };
  const validationProblem = validateDecisionForCurrentScreen(uncertainDecision, {
    goal: "Look up member {{memberId}} and return their current savings balance.",
    inputs: { memberId: "1001" },
    history: [],
    observation: {
      url: "http://127.0.0.1:4173/members/1001",
      title: "Member Profile - Northstar Core",
      accessibilityTree: "",
      visibleText: "Member Profile Savings balance $4,825.17",
      controls: [],
      tableRows: [{ label: "Savings balance", value: "$4,825.17" }]
    }
  });

  assert.match(validationProblem ?? "", /already listed.*use it instead of escalating/i);
});

test("the Groq validator rejects out-of-order decisions without replacing the model", () => {
  const repeatedFillDecision: AgentDecision = {
    action: "fill",
    reason: "Fill the member number again.",
    target: {
      role: "textbox",
      name: "Member number",
      label: "Member number",
      placeholder: null,
      text: null,
      relation: "self"
    },
    value: "1001",
    waitMs: null,
    risk: "safe",
    output: null,
    checkpoint: null,
    escalationReason: null
  };
  const completedFill: AgentDecision = {
    ...repeatedFillDecision,
    reason: "Enter the member number."
  };
  const lookupObservation: SurfaceObservation = {
    url: "http://127.0.0.1:4173/",
    title: "Member Lookup",
    accessibilityTree: "",
    visibleText: "Member number Find member",
    controls: [
      { role: "textbox", name: "Member number", label: "Member number" },
      { role: "button", name: "Find member" }
    ],
    tableRows: [{ label: "Member number", value: "" }]
  };

  const firstProblem = validateDecisionForCurrentScreen(repeatedFillDecision, {
    goal: "Return the savings balance.",
    observation: lookupObservation,
    history: [],
    inputs: { memberId: "1001" }
  });
  assert.equal(firstProblem, null);

  const repeatedFillProblem = validateDecisionForCurrentScreen(repeatedFillDecision, {
    goal: "Return the savings balance.",
    observation: lookupObservation,
    history: [completedFill],
    inputs: { memberId: "1001" }
  });
  assert.match(repeatedFillProblem ?? "", /already filled.*click/i);

  const clickDecision: AgentDecision = {
    ...repeatedFillDecision,
    action: "click",
    reason: "Submit the lookup.",
    target: {
      role: "button",
      name: "Find member",
      label: null,
      placeholder: null,
      text: "Find member",
      relation: "self"
    },
    value: null
  };
  const clickProblem = validateDecisionForCurrentScreen(clickDecision, {
    goal: "Return the savings balance.",
    observation: lookupObservation,
    history: [completedFill],
    inputs: { memberId: "1001" }
  });
  assert.equal(clickProblem, null);

  const profileObservation: SurfaceObservation = {
    ...lookupObservation,
    title: "Member Profile - Northstar Core",
    visibleText: "Member Profile Member profile loaded successfully. Savings balance $4,825.17",
    textFragments: [
      "Member Profile",
      "Member profile loaded successfully.",
      "Savings balance",
      "$4,825.17"
    ],
    controls: [],
    tableRows: [{ label: "Savings balance", value: "$4,825.17" }]
  };
  const wrongProfileProblem = validateDecisionForCurrentScreen(repeatedFillDecision, {
    goal: "Return the savings balance.",
    observation: profileObservation,
    history: [completedFill, clickDecision],
    inputs: { memberId: "1001" }
  });
  assert.match(wrongProfileProblem ?? "", /next action must extract/i);

  const extractDecision: AgentDecision = {
    ...repeatedFillDecision,
    action: "extract",
    reason: "Read the savings value.",
    target: {
      role: "cell",
      name: "Savings balance",
      label: null,
      placeholder: null,
      text: "Savings balance",
      relation: "following_cell"
    },
    value: null,
    output: {
      name: "savingsBalance",
      type: "string",
      description: "Displayed savings balance.",
      source: "text",
      attribute: null,
      pattern: null
    }
  };
  assert.equal(validateDecisionForCurrentScreen(extractDecision, {
    goal: "Return the savings balance.",
    observation: profileObservation,
    history: [completedFill, clickDecision],
    inputs: { memberId: "1001" }
  }), null);

  const overSpecifiedExtraction = {
    ...extractDecision,
    output: {
      ...extractDecision.output!,
      pattern: "currency"
    }
  };
  const extractionContractProblem = validateDecisionForCurrentScreen(overSpecifiedExtraction, {
    goal: "Return the savings balance.",
    observation: profileObservation,
    history: [completedFill, clickDecision],
    inputs: { memberId: "1001" }
  });
  assert.match(extractionContractProblem ?? "", /type string from source text/i);

  const titleCheckpoint: AgentDecision = {
    ...extractDecision,
    action: "complete",
    target: null,
    output: null,
    checkpoint: {
      kind: "text_visible",
      value: "Member Profile - Northstar Core",
      target: null
    }
  };
  const titleProblem = validateDecisionForCurrentScreen(titleCheckpoint, {
    goal: "Return the savings balance.",
    observation: profileObservation,
    history: [completedFill, clickDecision, extractDecision],
    inputs: { memberId: "1001" }
  });
  assert.match(titleProblem ?? "", /not in currentScreen\.visibleText/i);

  const dynamicCheckpoint = {
    ...titleCheckpoint,
    checkpoint: {
      kind: "text_visible" as const,
      value: "Savings balance $4,825.17",
      target: null
    }
  };
  const dynamicProblem = validateDecisionForCurrentScreen(dynamicCheckpoint, {
    goal: "Return the savings balance.",
    observation: profileObservation,
    history: [completedFill, clickDecision, extractDecision],
    inputs: { memberId: "1001" }
  });
  assert.match(dynamicProblem ?? "", /changing table value/i);

  const elementCheckpoint = {
    ...titleCheckpoint,
    checkpoint: {
      kind: "element_visible" as const,
      value: "Savings balance",
      target: {
        role: "cell" as const,
        name: "Savings balance",
        label: null,
        placeholder: null,
        text: "Savings balance",
        relation: "self" as const
      }
    }
  };
  const elementProblem = validateDecisionForCurrentScreen(elementCheckpoint, {
    goal: "Return the savings balance.",
    observation: profileObservation,
    history: [completedFill, clickDecision, extractDecision],
    inputs: { memberId: "1001" }
  });
  assert.match(elementProblem ?? "", /use a text_visible completion checkpoint/i);

  const visibleCheckpoint = {
    ...titleCheckpoint,
    checkpoint: {
      kind: "text_visible" as const,
      value: "Member profile loaded successfully.",
      target: null
    }
  };
  assert.equal(validateDecisionForCurrentScreen(visibleCheckpoint, {
    goal: "Return the savings balance.",
    observation: profileObservation,
    history: [completedFill, clickDecision, extractDecision],
    inputs: { memberId: "1001" }
  }), null);
});

test("legacy table extraction records a CSS fallback anchored to the row label", () => {
  const browserSurface = new BrowserSurface(true);
  const locatorBundle = browserSurface.locatorBundleFor({
    role: "cell",
    name: "Current savings balance value",
    label: null,
    placeholder: null,
    text: "Savings balance",
    relation: "following_cell"
  });

  assert.equal(locatorBundle.preferred.kind, "css");
  assert.match(locatorBundle.preferred.value, /Member profile/);
  assert.match(locatorBundle.preferred.value, /Savings balance/);
  assert.match(locatorBundle.preferred.value, /td:last-child/);
  assert.ok(locatorBundle.fallbacks.some((locator) => locator.value.includes("Current savings balance value")));
});

test("discovery re-observes and replans after a model-selected locator fails", async () => {
  class FlakyDiscoverySurface extends FakeSurface {
    extractionAttempts = 0;

    override async extract(): Promise<unknown> {
      this.extractionAttempts += 1;
      if (this.extractionAttempts === 1) {
        throw new Error("No locator matched the first row description.");
      }
      this.state = "profile";
      return "$4,825.17";
    }

    override locatorBundleFor(): LocatorBundle {
      return savingsCell;
    }
  }

  const failedTarget: AgentTarget = {
    role: "cell",
    name: "Current balance amount",
    label: null,
    placeholder: null,
    text: "Current balance amount",
    relation: "following_cell"
  };
  const correctedTarget: AgentTarget = {
    ...failedTarget,
    name: "Savings balance",
    text: "Savings balance"
  };
  const extractionOutput: AgentDecision["output"] = {
    name: "savingsBalance",
    type: "string",
    description: "Displayed savings balance.",
    source: "text",
    attribute: null,
    pattern: null
  };
  const decisions: AgentDecision[] = [
    {
      action: "extract",
      reason: "Try the initial row description.",
      target: failedTarget,
      value: null,
      waitMs: null,
      risk: "safe",
      output: extractionOutput,
      checkpoint: null,
      escalationReason: null
    },
    {
      action: "extract",
      reason: "Use the corrected stable row label.",
      target: correctedTarget,
      value: null,
      waitMs: null,
      risk: "safe",
      output: extractionOutput,
      checkpoint: null,
      escalationReason: null
    },
    {
      action: "complete",
      reason: "The requested value was captured.",
      target: null,
      value: null,
      waitMs: null,
      risk: "safe",
      output: null,
      checkpoint: { kind: "text_visible", value: "Member Profile", target: null },
      escalationReason: null
    }
  ];
  let plannerCall = 0;
  let sawActionFailure = false;
  const planner: Planner = {
    kind: "groq",
    model: "test-model",
    async decide(context) {
      sawActionFailure ||= Boolean(context.lastActionFailure);
      return decisions[plannerCall++]!;
    }
  };
  const surface = new FlakyDiscoverySurface();
  const logger = new RunLogger(`/tmp/computer-use-discovery-replan-${randomUUID()}.jsonl`);
  const policy = new PolicyGuard(policyConfig);
  const recorder = new ArtifactRecorder(
    "discovery-replan",
    "http://127.0.0.1:4173",
    "Look up member {{memberId}} and return their savings balance.",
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
    surface
  );
  const control = new ControlManager(surface, logger);
  const runner = new DiscoveryRunner(surface, planner, recorder, policy, logger, control);
  const outcome = await runner.run({
    runId: "discovery-replan",
    goal: "Look up member {{memberId}} and return their savings balance.",
    targetUrl: "http://127.0.0.1:4173",
    inputs: { memberId: "1001" },
    maxSteps: 5,
    timeoutMs: 5_000,
    evidenceDirectory: "/tmp/computer-use-discovery-replan-evidence",
    waitForHuman: false
  });

  assert.equal(outcome.result.status, "success");
  assert.equal(surface.extractionAttempts, 2);
  assert.equal(sawActionFailure, true);
  assert.equal(outcome.artifact?.steps.length, 1);
});

test("discovery replans a failed completion checkpoint instead of closing the session", async () => {
  class CheckpointRetrySurface extends FakeSurface {
    override async act(): Promise<ActionResult> {
      this.state = "profile";
      return { locator: findButton };
    }

    override locatorBundleFor(): LocatorBundle {
      return findButton;
    }
  }

  const clickDecision: AgentDecision = {
    action: "click",
    reason: "Open the member profile.",
    target: {
      role: "button",
      name: "Find member",
      label: null,
      placeholder: null,
      text: "Find member",
      relation: "self"
    },
    value: null,
    waitMs: null,
    risk: "safe",
    output: null,
    checkpoint: null,
    escalationReason: null
  };
  const failedCompletion: AgentDecision = {
    action: "complete",
    reason: "Use a checkpoint that does not match the live page.",
    target: null,
    value: null,
    waitMs: null,
    risk: "safe",
    output: null,
    checkpoint: { kind: "text_visible", value: "Invented confirmation text", target: null },
    escalationReason: null
  };
  const correctedCompletion: AgentDecision = {
    ...failedCompletion,
    reason: "Use the stable status message that is actually visible.",
    checkpoint: {
      kind: "text_visible",
      value: "Member profile loaded successfully.",
      target: null
    }
  };
  const decisions = [clickDecision, failedCompletion, correctedCompletion];
  let plannerCall = 0;
  let receivedCheckpointFailure = false;
  const planner: Planner = {
    kind: "groq",
    model: "test-model",
    async decide(context) {
      receivedCheckpointFailure ||= context.lastActionFailure?.action === "complete";
      return decisions[plannerCall++]!;
    }
  };
  const surface = new CheckpointRetrySurface();
  const logPath = `/tmp/computer-use-checkpoint-replan-${randomUUID()}.jsonl`;
  const logger = new RunLogger(logPath);
  const policy = new PolicyGuard(policyConfig);
  const recorder = new ArtifactRecorder(
    "discovery-checkpoint-replan",
    "http://127.0.0.1:4173",
    "Open the member profile.",
    {},
    [],
    policyConfig,
    planner,
    surface
  );
  const control = new ControlManager(surface, logger);
  const runner = new DiscoveryRunner(surface, planner, recorder, policy, logger, control);
  const outcome = await runner.run({
    runId: "discovery-checkpoint-replan",
    goal: "Open the member profile.",
    targetUrl: "http://127.0.0.1:4173",
    inputs: {},
    maxSteps: 4,
    timeoutMs: 5_000,
    evidenceDirectory: "/tmp/computer-use-checkpoint-replan-evidence",
    waitForHuman: false
  });

  assert.equal(outcome.result.status, "success");
  assert.equal(receivedCheckpointFailure, true);
  assert.equal(outcome.artifact?.checkpoint.value, "Member profile loaded successfully.");
  assert.match(await readFile(logPath, "utf8"), /checkpoint_failed_replanning/);
});

test("an approved discovery action executes after control returns to automation", async () => {
  class ConfirmationSurface extends FakeSurface {
    automatedClicks = 0;

    override async act(): Promise<ActionResult> {
      this.automatedClicks += 1;
      this.state = "profile";
      return { locator: findButton };
    }

    override locatorBundleFor(): LocatorBundle {
      return findButton;
    }
  }

  const riskyClick: AgentDecision = {
    action: "click",
    reason: "Open the reviewed confirmation screen.",
    target: {
      role: "button",
      name: "Open confirmation",
      label: null,
      placeholder: null,
      text: "Open confirmation",
      relation: "self"
    },
    value: null,
    waitMs: null,
    risk: "irreversible",
    output: null,
    checkpoint: null,
    escalationReason: null
  };
  const complete: AgentDecision = {
    action: "complete",
    reason: "The reviewed action reached its expected page.",
    target: null,
    value: null,
    waitMs: null,
    risk: "safe",
    output: null,
    checkpoint: {
      kind: "text_visible",
      value: "Member profile loaded successfully.",
      target: null
    },
    escalationReason: null
  };
  let plannerCalls = 0;
  const planner: Planner = {
    kind: "groq",
    model: "test-model",
    async decide() {
      plannerCalls += 1;
      return plannerCalls === 1 ? riskyClick : complete;
    }
  };
  const surface = new ConfirmationSurface();
  const logger = new RunLogger(`/tmp/computer-use-confirmation-${randomUUID()}.jsonl`);
  const policy = new PolicyGuard(policyConfig);
  const control = new ControlManager(surface, logger);
  const recorder = new ArtifactRecorder(
    "discovery-confirmation",
    "http://127.0.0.1:4173",
    "Open a reviewed confirmation screen.",
    {},
    [],
    policyConfig,
    planner,
    surface
  );
  const runner = new DiscoveryRunner(surface, planner, recorder, policy, logger, control);
  const pendingRun = runner.run({
    runId: "discovery-confirmation",
    goal: "Open a reviewed confirmation screen.",
    targetUrl: "http://127.0.0.1:4173",
    inputs: {},
    maxSteps: 3,
    timeoutMs: 5_000,
    evidenceDirectory: "/tmp/computer-use-confirmation-evidence",
    waitForHuman: true
  });

  await waitForController(control, "human");
  await control.resume("The operator approved the reviewed action.");
  const outcome = await pendingRun;

  assert.equal(outcome.result.status, "success");
  assert.equal(surface.automatedClicks, 1);
  assert.equal(outcome.artifact?.steps.length, 1);
});

test("run-specific sensitive values are removed from logs and parameterized in artifacts", async () => {
  const logPath = `/tmp/computer-use-sensitive-${randomUUID()}.jsonl`;
  const logger = new RunLogger(logPath, ["1001"]);
  await logger.write({
    runId: "sensitive-run",
    actor: "model",
    event: "decision_made",
    message: "Enter member 1001 into the lookup field.",
    details: { explanation: "Profile 1001 should be opened." }
  });
  const logContents = await readFile(logPath, "utf8");
  assert.doesNotMatch(logContents, /1001/);
  assert.match(logContents, /REDACTED_INPUT/);

  const surface = new FakeSurface();
  const planner: Planner = {
    kind: "groq",
    model: "test-model",
    async decide() {
      throw new Error("Planner is not called while testing artifact recording.");
    }
  };
  const recorder = new ArtifactRecorder(
    "discovery-sensitive",
    "http://127.0.0.1:4173",
    "Look up member 1001 and return the savings balance.",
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
    surface
  );
  recorder.record({
    action: "fill",
    reason: "Enter member 1001 into the lookup field.",
    target: {
      role: "textbox",
      name: "Member number",
      label: "Member number",
      placeholder: null,
      text: null,
      relation: "self"
    },
    value: "1001",
    waitMs: 0,
    risk: "safe",
    output: null,
    checkpoint: null,
    escalationReason: null
  });
  recorder.record({
    action: "complete",
    reason: "Member 1001 profile is visible.",
    target: null,
    value: null,
    waitMs: null,
    risk: "safe",
    output: null,
    checkpoint: {
      kind: "text_visible",
      value: "Member 1001 profile loaded",
      target: null
    },
    escalationReason: null
  });
  const recordedArtifact = CapabilityArtifactSchema.parse(recorder.build());
  assert.equal("waitMs" in recordedArtifact.steps[0]!, false);
  const artifactContents = JSON.stringify(recordedArtifact);
  assert.doesNotMatch(artifactContents, /1001/);
  assert.match(artifactContents, /\{\{memberId\}\}/);
});

test("deterministic replay returns success with typed outputs", async () => {
  const { result } = await replay("1001");
  assert.equal(result.status, "success");
  if (result.status === "success") {
    assert.equal(result.outputs.savingsBalance, "$4,825.17");
  }
});

test("deterministic replay returns a known business outcome", async () => {
  const { result } = await replay("4040");
  assert.equal(result.status, "business_outcome");
  if (result.status === "business_outcome") {
    assert.equal(result.code, "member_not_found");
  }
});

test("deterministic replay retries a transient slow state", async () => {
  const { result, surface } = await replay("7000");
  assert.equal(result.status, "success");
  assert.equal(surface.waits, 2);
  if (result.status === "success") {
    assert.deepEqual(result.recoveries, ["slow_legacy_host"]);
    assert.equal(result.outputs.savingsBalance, "$77.00");
  }
});

test("deterministic replay stops on a hard runtime failure", async () => {
  const { result } = await replay("9000");
  assert.equal(result.status, "failure");
  if (result.status === "failure") {
    assert.equal(result.error.code, "permission_denied");
    assert.equal(result.error.stepId, "step-02");
  }
});

test("replay refuses success when a declared output is missing", async () => {
  const artifact = exampleArtifact();
  artifact.contract.outputs.push({
    name: "accountStatus",
    type: "string",
    description: "A second required caller output."
  });

  const result = await replayArtifact(artifact, new FakeSurface(), { memberId: "1001" });
  assert.equal(result.status, "failure");
  if (result.status === "failure") {
    assert.equal(result.error.code, "output_contract_failed");
    assert.match(result.error.message, /accountStatus/);
    assert.ok(result.error.expected);
    assert.ok(result.error.observed);
  }
});

test("unexpected replay errors keep the active step and observed failure", async () => {
  class BrokenClickSurface extends FakeSurface {
    override async clickBundle(): Promise<void> {
      throw new Error("Injected locator failure.");
    }
  }

  const result = await replayArtifact(exampleArtifact(), new BrokenClickSurface(), { memberId: "1001" });
  assert.equal(result.status, "failure");
  if (result.status === "failure") {
    assert.equal(result.error.code, "replay_error");
    assert.equal(result.error.stepId, "step-02");
    assert.match(result.error.expected ?? "", /step-02/i);
    assert.match(result.error.observed ?? "", /Injected locator failure/);
  }
});

test("replay validates missing and unexpected invocation inputs", async () => {
  const missingInput = await replayArtifact(exampleArtifact(), new FakeSurface(), {});
  assert.equal(missingInput.status, "failure");
  if (missingInput.status === "failure") {
    assert.match(missingInput.error.message, /Required input is missing/);
  }

  const unexpectedInput = await replayArtifact(
    exampleArtifact(),
    new FakeSurface(),
    { memberId: "1001", password: "not-used" }
  );
  assert.equal(unexpectedInput.status, "failure");
  if (unexpectedInput.status === "failure") {
    assert.match(unexpectedInput.error.message, /Unexpected input/);
  }
});

test("replay recovery budgets reset for each invocation", async () => {
  class OneWaitRecoverySurface extends FakeSurface {
    override async wait(): Promise<void> {
      this.waits += 1;
      if (this.state === "loading") {
        this.state = "profile";
      }
    }
  }

  const artifact = exampleArtifact();
  const slowRule = artifact.runtimeRules.find((rule) => rule.code === "slow_legacy_host");
  assert.ok(slowRule?.recovery);
  slowRule.recovery.maxAttempts = 1;
  const surface = new OneWaitRecoverySurface();
  const logger = new RunLogger(`/tmp/computer-use-reuse-${randomUUID()}.jsonl`, ["7000"]);
  const policy = new PolicyGuard(policyConfig);
  const control = new ControlManager(surface, logger);
  const runner = new ReplayRunner(artifact, surface, policy, logger, control);

  const first = await runner.run({
    inputs: { memberId: "7000" },
    evidenceDirectory: "/tmp/computer-use-reuse-evidence",
    waitForHuman: false
  });
  const second = await runner.run({
    inputs: { memberId: "7000" },
    evidenceDirectory: "/tmp/computer-use-reuse-evidence",
    waitForHuman: false
  });
  assert.equal(first.status, "success");
  assert.equal(second.status, "success");
});

test("unattended replay routes an irreversible step to intervention", async () => {
  const artifact = exampleArtifact();
  artifact.steps[0]!.risk = "irreversible";
  const surface = new FakeSurface();
  const result = await replayArtifact(artifact, surface, { memberId: "1001" });

  assert.equal(result.status, "intervention_required");
  if (result.status === "intervention_required") {
    assert.equal(result.stepId, "step-01");
  }
  assert.equal(surface.filledMemberId, "");
});

test("a planner response arriving after the discovery deadline cannot act", async () => {
  class SlowDecisionSurface extends FakeSurface {
    automatedActions = 0;

    override async act(): Promise<ActionResult> {
      this.automatedActions += 1;
      return {};
    }

    override locatorBundleFor(): LocatorBundle {
      return findButton;
    }
  }

  const planner: Planner = {
    kind: "fixture",
    model: "slow-test-planner",
    async decide() {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return {
        action: "click",
        reason: "Click only if the decision arrives within the deadline.",
        target: {
          role: "button",
          name: "Find member",
          label: null,
          placeholder: null,
          text: "Find member",
          relation: "self"
        },
        value: null,
        waitMs: null,
        risk: "safe",
        output: null,
        checkpoint: null,
        escalationReason: null
      };
    }
  };
  const surface = new SlowDecisionSurface();
  const logger = new RunLogger(`/tmp/computer-use-timeout-${randomUUID()}.jsonl`);
  const policy = new PolicyGuard(policyConfig);
  const control = new ControlManager(surface, logger);
  const recorder = new ArtifactRecorder(
    "discovery-timeout",
    "http://127.0.0.1:4173",
    "Perform one safe action.",
    {},
    [],
    policyConfig,
    planner,
    surface
  );
  const runner = new DiscoveryRunner(surface, planner, recorder, policy, logger, control);
  const outcome = await runner.run({
    runId: "discovery-timeout",
    goal: "Perform one safe action.",
    targetUrl: "http://127.0.0.1:4173",
    inputs: {},
    maxSteps: 2,
    timeoutMs: 5,
    evidenceDirectory: "/tmp/computer-use-timeout-evidence",
    waitForHuman: false
  });

  assert.equal(outcome.result.status, "intervention_required");
  assert.equal(surface.automatedActions, 0);
});

test("handoff lets a human act on the same paused surface and resume", async () => {
  const surface = new FakeSurface();
  await surface.start();
  await surface.navigate("http://127.0.0.1:4173");
  const logger = new RunLogger(`/tmp/computer-use-handoff-${randomUUID()}.jsonl`);
  const control = new ControlManager(surface, logger);

  const paused = control.requestIntervention({
    runId: "handoff-test",
    capabilityOrGoal: "lookup",
    reason: "Operator confirmation required.",
    evidenceDirectory: "/tmp/computer-use-handoff-evidence",
    waitForHuman: true
  });
  await waitForController(control, "human");

  await control.performHumanAction({
    action: "fill",
    target: { kind: "label", value: "Member number", exact: true },
    value: "1002"
  });
  await control.performHumanAction({
    action: "click",
    target: { kind: "role", role: "button", value: "Find member", exact: true },
    note: "Operator verified the member number before submitting."
  });
  await control.resume();
  await paused;

  assert.equal(control.getState().controller, "automation");
  assert.equal(surface.filledMemberId, "1002");
  assert.equal(surface.humanClicks, 1);
  assert.equal(control.getState().humanActions.length, 2);
});

test("operator console rejects malformed commands and audits a validated action", async () => {
  const surface = new FakeSurface();
  await surface.start();
  await surface.navigate("http://127.0.0.1:4173");
  const logger = new RunLogger(`/tmp/computer-use-operator-console-${randomUUID()}.jsonl`);
  const control = new ControlManager(surface, logger);

  assert.throws(() => parseOperatorCommand({ action: "fill", value: "1002" }));
  assert.throws(() => parseOperatorCommand({ action: "delete", note: "unsupported" }));
  assert.throws(() => parseOperatorCommand({
    action: "click",
    target: { kind: "role", role: "button", value: "Find member" },
    value: "unexpected"
  }));

  const paused = control.requestIntervention({
    runId: "operator-console-test",
    capabilityOrGoal: "lookup",
    reason: "Operator review required.",
    evidenceDirectory: "/tmp/computer-use-operator-console-evidence",
    waitForHuman: true
  });
  await waitForController(control, "human");

  const command = parseOperatorCommand({
    action: "note",
    note: "Reviewed the paused member lookup."
  });
  await control.performHumanAction(command);
  await control.resume();
  await paused;

  assert.equal(control.getState().controller, "automation");
  assert.deepEqual(control.getState().humanActions.map((action) => action.action), ["note"]);
});

test("interactive replay lets a human resolve a hard failure and then continues", async () => {
  const artifact = exampleArtifact();
  const surface = new FakeSurface();
  const logger = new RunLogger(`/tmp/computer-use-replay-handoff-${randomUUID()}.jsonl`, ["9000"]);
  const policy = new PolicyGuard(policyConfig);
  const control = new ControlManager(surface, logger);
  const runner = new ReplayRunner(artifact, surface, policy, logger, control);

  const replayPromise = runner.run({
    inputs: { memberId: "9000" },
    evidenceDirectory: "/tmp/computer-use-replay-handoff-evidence",
    waitForHuman: true
  });

  await waitForController(control, "human");
  await control.performHumanAction({
    action: "click",
    target: { kind: "text", value: "Resolve permission", exact: true },
    note: "Operator resolved the permission condition."
  });
  await control.resume();

  const result = await replayPromise;
  assert.equal(result.status, "success");
  assert.deepEqual(result.recoveries, ["human:permission_denied"]);
  if (result.status === "success") {
    assert.equal(result.outputs.savingsBalance, "$4,825.17");
  }
});
