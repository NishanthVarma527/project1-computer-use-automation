export type ScalarType = "string" | "number" | "boolean";

export type RiskLevel = "safe" | "reversible" | "irreversible";

export type ActionKind =
  | "navigate"
  | "click"
  | "fill"
  | "wait"
  | "extract"
  | "complete";

export type RecordedActionKind = Exclude<ActionKind, "complete">;

export type LocatorKind =
  | "role"
  | "label"
  | "placeholder"
  | "text"
  | "css";

export interface LocatorSpec {
  kind: LocatorKind;
  value: string;
  role?: "button" | "link" | "textbox" | "heading" | "cell" | "row" | "dialog";
  exact?: boolean;
}

export interface LocatorBundle {
  preferred: LocatorSpec;
  fallbacks: LocatorSpec[];
  frame?: LocatorSpec;
  rationale: string;
}

export interface InputDefinition {
  name: string;
  type: ScalarType;
  description: string;
  required: boolean;
  sensitive: boolean;
  example?: string | number | boolean;
}

export interface OutputDefinition {
  name: string;
  type: ScalarType;
  description: string;
}

export interface StepExpectation {
  kind: "url_contains" | "text_visible" | "element_visible" | "none";
  value?: string;
  target?: LocatorBundle;
  timeoutMs: number;
}

export interface ExtractionSpec {
  outputName: string;
  type: ScalarType;
  source: "text" | "value" | "attribute";
  attribute?: string;
  pattern?: string;
}

export interface CapabilityStep {
  id: string;
  action: RecordedActionKind;
  description: string;
  target?: LocatorBundle;
  valueTemplate?: string;
  waitMs?: number;
  extract?: ExtractionSpec;
  risk: RiskLevel;
  expectation: StepExpectation;
}

export interface RuntimeRule {
  code: string;
  category: "business_outcome" | "recoverable" | "hard_failure";
  description: string;
  signal: LocatorSpec;
  recovery?: {
    action: "wait" | "click";
    target?: LocatorSpec;
    waitMs?: number;
    maxAttempts: number;
  };
}

export interface CapabilityArtifact {
  schemaVersion: "1.0";
  capabilityVersion: string;
  id: string;
  name: string;
  description: string;
  app: {
    vendor: string;
    product: string;
    surface: "web" | "legacy_web" | "desktop";
    baseUrl: string;
    tenantProfile: string;
  };
  contract: {
    inputs: InputDefinition[];
    outputs: OutputDefinition[];
    resultStatuses: ["success", "business_outcome", "failure", "intervention_required"];
  };
  policy: {
    allowedOrigins: string[];
    allowedExactPaths: string[];
    allowedPathPrefixes: string[];
    allowedActions: ActionKind[];
    irreversibleActionHandling: "block" | "human_confirmation";
  };
  steps: CapabilityStep[];
  runtimeRules: RuntimeRule[];
  checkpoint: StepExpectation;
  provenance: {
    discoveryRunId: string;
    planner: "openai" | "groq" | "fixture";
    model: string;
    createdAt: string;
    approvalState: "draft" | "approved";
  };
}

export interface RunError {
  code: string;
  message: string;
  stepId?: string;
  expected?: string;
  observed?: string;
  evidence?: {
    screenshot?: string;
    snapshot?: string;
  };
}

export type RunResult =
  | {
      status: "success";
      runId: string;
      outputs: Record<string, unknown>;
      recoveries: string[];
    }
  | {
      status: "business_outcome";
      runId: string;
      code: string;
      message: string;
      outputs: Record<string, unknown>;
      recoveries: string[];
    }
  | {
      status: "failure";
      runId: string;
      error: RunError;
      recoveries: string[];
    }
  | {
      status: "intervention_required";
      runId: string;
      interventionId: string;
      reason: string;
      stepId?: string;
      recoveries: string[];
    };

export interface SurfaceObservation {
  url: string;
  title: string;
  accessibilityTree: string;
  visibleText: string;
  textFragments?: string[];
  controls: Array<{
    role: string;
    name: string;
    label?: string;
    placeholder?: string;
  }>;
  tableRows?: Array<{
    label: string;
    value: string;
  }>;
}
