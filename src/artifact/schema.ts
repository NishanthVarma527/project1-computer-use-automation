import { z } from "zod";

const nonEmptyText = z.string().min(1);
const accessibleRole = z.enum([
  "button",
  "link",
  "textbox",
  "heading",
  "cell",
  "row",
  "dialog"
]);

export const LocatorSpecSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("role"),
    value: nonEmptyText,
    role: accessibleRole,
    exact: z.boolean().optional()
  }).strict(),
  z.object({ kind: z.literal("label"), value: nonEmptyText, exact: z.boolean().optional() }).strict(),
  z.object({ kind: z.literal("placeholder"), value: nonEmptyText, exact: z.boolean().optional() }).strict(),
  z.object({ kind: z.literal("text"), value: nonEmptyText, exact: z.boolean().optional() }).strict(),
  z.object({ kind: z.literal("css"), value: nonEmptyText, exact: z.boolean().optional() }).strict()
]);

const LocatorBundleSchema = z.object({
  preferred: LocatorSpecSchema,
  fallbacks: z.array(LocatorSpecSchema),
  frame: LocatorSpecSchema.optional(),
  rationale: nonEmptyText
}).strict();

const timedExpectationFields = {
  timeoutMs: z.number().int().positive()
};

const VerifiableExpectationSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("url_contains"),
    value: nonEmptyText,
    ...timedExpectationFields
  }).strict(),
  z.object({
    kind: z.literal("text_visible"),
    value: nonEmptyText,
    ...timedExpectationFields
  }).strict(),
  z.object({
    kind: z.literal("element_visible"),
    value: nonEmptyText.optional(),
    target: LocatorBundleSchema,
    ...timedExpectationFields
  }).strict()
]);

const StepExpectationSchema = z.union([
  VerifiableExpectationSchema,
  z.object({
    kind: z.literal("none"),
    ...timedExpectationFields
  }).strict()
]);

const ExtractionSchema = z.discriminatedUnion("source", [
  z.object({
    outputName: nonEmptyText,
    type: z.enum(["string", "number", "boolean"]),
    source: z.literal("text"),
    pattern: nonEmptyText.optional()
  }).strict(),
  z.object({
    outputName: nonEmptyText,
    type: z.enum(["string", "number", "boolean"]),
    source: z.literal("value"),
    pattern: nonEmptyText.optional()
  }).strict(),
  z.object({
    outputName: nonEmptyText,
    type: z.enum(["string", "number", "boolean"]),
    source: z.literal("attribute"),
    attribute: nonEmptyText,
    pattern: nonEmptyText.optional()
  }).strict()
]);

const stepFields = {
  id: nonEmptyText,
  description: nonEmptyText,
  risk: z.enum(["safe", "reversible", "irreversible"]),
  expectation: StepExpectationSchema
};

const CapabilityStepSchema = z.discriminatedUnion("action", [
  z.object({
    ...stepFields,
    action: z.literal("navigate"),
    valueTemplate: nonEmptyText
  }).strict(),
  z.object({
    ...stepFields,
    action: z.literal("click"),
    target: LocatorBundleSchema
  }).strict(),
  z.object({
    ...stepFields,
    action: z.literal("fill"),
    target: LocatorBundleSchema,
    valueTemplate: nonEmptyText
  }).strict(),
  z.object({
    ...stepFields,
    action: z.literal("wait"),
    waitMs: z.number().int().positive()
  }).strict(),
  z.object({
    ...stepFields,
    action: z.literal("extract"),
    target: LocatorBundleSchema,
    extract: ExtractionSchema
  }).strict()
]);

const RecoverySchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("wait"),
    waitMs: z.number().int().positive(),
    maxAttempts: z.number().int().positive()
  }).strict(),
  z.object({
    action: z.literal("click"),
    target: LocatorSpecSchema,
    maxAttempts: z.number().int().positive()
  }).strict()
]);

const RuntimeRuleSchema = z.discriminatedUnion("category", [
  z.object({
    code: nonEmptyText,
    category: z.literal("business_outcome"),
    description: nonEmptyText,
    signal: LocatorSpecSchema
  }).strict(),
  z.object({
    code: nonEmptyText,
    category: z.literal("recoverable"),
    description: nonEmptyText,
    signal: LocatorSpecSchema,
    recovery: RecoverySchema
  }).strict(),
  z.object({
    code: nonEmptyText,
    category: z.literal("hard_failure"),
    description: nonEmptyText,
    signal: LocatorSpecSchema
  }).strict()
]);

const InputDefinitionSchema = z.object({
  name: nonEmptyText,
  type: z.enum(["string", "number", "boolean"]),
  description: nonEmptyText,
  required: z.boolean(),
  sensitive: z.boolean(),
  example: z.union([z.string(), z.number(), z.boolean()]).optional()
}).strict();

const OutputDefinitionSchema = z.object({
  name: nonEmptyText,
  type: z.enum(["string", "number", "boolean"]),
  description: nonEmptyText
}).strict();

const CapabilityArtifactShape = z.object({
  schemaVersion: z.literal("1.0"),
  capabilityVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
  id: nonEmptyText,
  name: nonEmptyText,
  description: nonEmptyText,
  app: z.object({
    vendor: nonEmptyText,
    product: nonEmptyText,
    surface: z.enum(["web", "legacy_web", "desktop"]),
    baseUrl: z.string().url(),
    tenantProfile: nonEmptyText
  }).strict(),
  contract: z.object({
    inputs: z.array(InputDefinitionSchema),
    outputs: z.array(OutputDefinitionSchema),
    resultStatuses: z.tuple([
      z.literal("success"),
      z.literal("business_outcome"),
      z.literal("failure"),
      z.literal("intervention_required")
    ])
  }).strict(),
  policy: z.object({
    allowedOrigins: z.array(z.string().url()).min(1),
    allowedExactPaths: z.array(z.string().startsWith("/")),
    allowedPathPrefixes: z.array(z.string().startsWith("/")),
    allowedActions: z.array(z.enum(["navigate", "click", "fill", "wait", "extract", "complete"])).min(1),
    irreversibleActionHandling: z.enum(["block", "human_confirmation"])
  }).strict(),
  steps: z.array(CapabilityStepSchema).min(1),
  runtimeRules: z.array(RuntimeRuleSchema),
  checkpoint: VerifiableExpectationSchema,
  provenance: z.object({
    discoveryRunId: nonEmptyText,
    planner: z.enum(["openai", "groq", "fixture"]),
    model: nonEmptyText,
    createdAt: z.string().datetime(),
    approvalState: z.enum(["draft", "approved"])
  }).strict()
}).strict();

function addDuplicateIssues(
  values: string[],
  path: Array<string | number>,
  label: string,
  context: z.RefinementCtx
): void {
  const seenValues = new Set<string>();
  for (const [index, value] of values.entries()) {
    if (seenValues.has(value)) {
      context.addIssue({
        code: "custom",
        path: [...path, index],
        message: `${label} must be unique: ${value}`
      });
    }
    seenValues.add(value);
  }
}

export const CapabilityArtifactSchema = CapabilityArtifactShape.superRefine((artifact, context) => {
  addDuplicateIssues(artifact.contract.inputs.map((input) => input.name), ["contract", "inputs"], "Input names", context);
  addDuplicateIssues(artifact.contract.outputs.map((output) => output.name), ["contract", "outputs"], "Output names", context);
  addDuplicateIssues(artifact.steps.map((step) => step.id), ["steps"], "Step IDs", context);
  addDuplicateIssues(artifact.runtimeRules.map((rule) => rule.code), ["runtimeRules"], "Runtime rule codes", context);

  const declaredOutputs = new Map(
    artifact.contract.outputs.map((output) => [output.name, output.type])
  );
  const extractionCounts = new Map<string, number>();
  for (const [stepIndex, step] of artifact.steps.entries()) {
    if (step.action !== "extract") {
      continue;
    }
    const declaredType = declaredOutputs.get(step.extract.outputName);
    extractionCounts.set(
      step.extract.outputName,
      (extractionCounts.get(step.extract.outputName) ?? 0) + 1
    );
    if (!declaredType) {
      context.addIssue({
        code: "custom",
        path: ["steps", stepIndex, "extract", "outputName"],
        message: `Extraction output is not declared in the contract: ${step.extract.outputName}`
      });
    } else if (declaredType !== step.extract.type) {
      context.addIssue({
        code: "custom",
        path: ["steps", stepIndex, "extract", "type"],
        message: `Extraction type must match declared output type ${declaredType}.`
      });
    }
  }

  for (const [outputIndex, output] of artifact.contract.outputs.entries()) {
    const extractionCount = extractionCounts.get(output.name) ?? 0;
    if (extractionCount !== 1) {
      context.addIssue({
        code: "custom",
        path: ["contract", "outputs", outputIndex, "name"],
        message: `Declared output must be produced by exactly one extraction step: ${output.name}`
      });
    }
  }

  const declaredInputs = new Set(artifact.contract.inputs.map((input) => input.name));
  const reviewableFlowText = JSON.stringify({
    description: artifact.description,
    steps: artifact.steps,
    checkpoint: artifact.checkpoint
  });
  const templatePattern = /\{\{([A-Za-z][A-Za-z0-9_]*)\}\}/g;
  for (const match of reviewableFlowText.matchAll(templatePattern)) {
    const inputName = match[1]!;
    if (!declaredInputs.has(inputName)) {
      context.addIssue({
        code: "custom",
        path: ["contract", "inputs"],
        message: `Template references an undeclared input: ${inputName}`
      });
    }
  }

  const baseOrigin = new URL(artifact.app.baseUrl).origin;
  if (!artifact.policy.allowedOrigins.includes(baseOrigin)) {
    context.addIssue({
      code: "custom",
      path: ["policy", "allowedOrigins"],
      message: `Artifact policy must allow its base URL origin: ${baseOrigin}`
    });
  }
});
