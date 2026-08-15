import type { AgentDecision, AgentTarget } from "../agent/decision.js";
import type { Planner } from "../agent/planner.js";
import type { PolicyConfig } from "../policy.js";
import type { ComputerSurface } from "../surface/surface.js";
import type {
  CapabilityArtifact,
  CapabilityStep,
  InputDefinition,
  LocatorBundle,
  LocatorSpec,
  OutputDefinition,
  StepExpectation
} from "../types.js";

function parameterizeText(value: string, inputs: Record<string, string>): string {
  let parameterizedValue = value;
  const orderedInputs = Object.entries(inputs)
    .filter(([, inputValue]) => inputValue.length > 0)
    .sort((left, right) => right[1].length - left[1].length);
  for (const [name, inputValue] of orderedInputs) {
    if (parameterizedValue.includes(inputValue)) {
      parameterizedValue = parameterizedValue.split(inputValue).join(`{{${name}}}`);
    }
  }
  return parameterizedValue;
}

function parameterizeLocator(
  locator: LocatorSpec,
  inputs: Record<string, string>
): LocatorSpec {
  return {
    ...locator,
    value: parameterizeText(locator.value, inputs)
  };
}

function parameterizeLocatorBundle(
  bundle: LocatorBundle,
  inputs: Record<string, string>
): LocatorBundle {
  return {
    preferred: parameterizeLocator(bundle.preferred, inputs),
    fallbacks: bundle.fallbacks.map((locator) => parameterizeLocator(locator, inputs)),
    ...(bundle.frame ? { frame: parameterizeLocator(bundle.frame, inputs) } : {}),
    rationale: parameterizeText(bundle.rationale, inputs)
  };
}

export class ArtifactRecorder {
  private readonly steps: CapabilityStep[] = [];
  private readonly outputs: OutputDefinition[] = [];
  private checkpoint?: StepExpectation;

  constructor(
    private readonly runId: string,
    private readonly targetUrl: string,
    private readonly goalTemplate: string,
    private readonly inputs: Record<string, string>,
    private readonly inputDefinitions: InputDefinition[],
    private readonly policy: PolicyConfig,
    private readonly planner: Planner,
    private readonly surface: ComputerSurface
  ) {}

  record(decision: AgentDecision): void {
    if (decision.action === "complete") {
      if (!decision.checkpoint?.kind || !decision.checkpoint.value) {
        throw new Error("Completion decision must include a complete checkpoint.");
      }
      this.checkpoint = this.expectationFromDecision(decision.checkpoint.kind, decision.checkpoint.value, decision.checkpoint.target);
      return;
    }

    const stepNumber = this.steps.length + 1;
    const step: CapabilityStep = {
      id: `step-${String(stepNumber).padStart(2, "0")}`,
      action: decision.action,
      description: parameterizeText(decision.reason, this.inputs),
      risk: decision.risk,
      expectation: { kind: "none", timeoutMs: 5_000 }
    };

    if (
      decision.target
      && (decision.action === "click" || decision.action === "fill" || decision.action === "extract")
    ) {
      step.target = parameterizeLocatorBundle(
        this.surface.locatorBundleFor(decision.target),
        this.inputs
      );
    }
    if (
      decision.value !== null
      && (decision.action === "fill" || decision.action === "navigate")
    ) {
      step.valueTemplate = parameterizeText(decision.value, this.inputs);
    }
    if (decision.action === "wait") {
      // Discovery uses 750 ms when the planner omits a wait duration. Record
      // that same value so deterministic replay does not change the timing.
      step.waitMs = decision.waitMs && decision.waitMs > 0 ? decision.waitMs : 750;
    }
    if (decision.action === "extract" && decision.output) {
      step.extract = {
        outputName: decision.output.name,
        type: decision.output.type,
        source: decision.output.source,
        ...(decision.output.source === "attribute" && decision.output.attribute
          ? { attribute: decision.output.attribute }
          : {}),
        ...(decision.output.pattern ? { pattern: decision.output.pattern } : {})
      };
      this.outputs.push({
        name: decision.output.name,
        type: decision.output.type,
        description: parameterizeText(decision.output.description, this.inputs)
      });
    }

    this.steps.push(step);
  }

  build(): CapabilityArtifact {
    if (!this.checkpoint) {
      throw new Error("Cannot build an artifact without a verified checkpoint.");
    }

    const origin = new URL(this.targetUrl).origin;
    return {
      schemaVersion: "1.0",
      capabilityVersion: "1.0.0",
      id: "northstar.lookup-savings-balance",
      name: "Look up savings balance",
      description: parameterizeText(this.goalTemplate, this.inputs),
      app: {
        vendor: "Northstar (demo)",
        product: "Core 7.4 training console",
        surface: "legacy_web",
        baseUrl: origin,
        tenantProfile: "base"
      },
      contract: {
        inputs: this.inputDefinitions.map((definition) => ({
          ...definition,
          ...(definition.sensitive ? { example: undefined } : {})
        })),
        outputs: this.outputs,
        resultStatuses: ["success", "business_outcome", "failure", "intervention_required"]
      },
      policy: {
        allowedOrigins: this.policy.allowedOrigins,
        allowedExactPaths: this.policy.allowedExactPaths,
        allowedPathPrefixes: this.policy.allowedPathPrefixes,
        allowedActions: this.policy.allowedActions,
        irreversibleActionHandling: this.policy.riskyActionHandling
      },
      steps: this.steps,
      runtimeRules: [
        {
          code: "member_not_found",
          category: "business_outcome",
          description: "The identifier is valid, but no member record exists.",
          signal: { kind: "text", value: "No member matched that identifier.", exact: false }
        },
        {
          code: "required_input",
          category: "business_outcome",
          description: "The application rejected a missing member number.",
          signal: { kind: "text", value: "A member number is required.", exact: false }
        },
        {
          code: "slow_legacy_host",
          category: "recoverable",
          description: "The legacy host is still loading the member record.",
          signal: { kind: "text", value: "Loading member record. Please wait...", exact: false },
          recovery: { action: "wait", waitMs: 700, maxAttempts: 3 }
        },
        {
          code: "daily_notice",
          category: "recoverable",
          description: "A known informational dialog is blocking the profile.",
          signal: { kind: "role", role: "dialog", value: "Daily notice", exact: true },
          recovery: {
            action: "click",
            target: { kind: "role", role: "button", value: "Continue", exact: true },
            maxAttempts: 1
          }
        },
        {
          code: "permission_denied",
          category: "hard_failure",
          description: "The current operator is not allowed to view this record.",
          signal: { kind: "text", value: "Your operator role cannot view this member.", exact: false }
        },
        {
          code: "application_error",
          category: "hard_failure",
          description: "The application returned an unexpected error screen.",
          signal: { kind: "text", value: "Application error", exact: false }
        }
      ],
      checkpoint: this.checkpoint,
      provenance: {
        discoveryRunId: this.runId,
        planner: this.planner.kind,
        model: this.planner.model,
        createdAt: new Date().toISOString(),
        approvalState: "draft"
      }
    };
  }

  private expectationFromDecision(
    kind: "url_contains" | "text_visible" | "element_visible",
    value: string,
    target: AgentTarget | null
  ): StepExpectation {
    return {
      kind,
      value: parameterizeText(value, this.inputs),
      ...(kind === "element_visible" && target ? {
        target: parameterizeLocatorBundle(
          this.surface.locatorBundleFor(target),
          this.inputs
        )
      } : {}),
      timeoutMs: 5_000
    };
  }
}
