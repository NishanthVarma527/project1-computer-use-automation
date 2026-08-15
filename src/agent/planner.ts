import OpenAI from "openai";
import { zodTextFormat } from "openai/helpers/zod";
import {
  AgentDecisionSchema,
  type AgentDecision
} from "./decision.js";
import type { SurfaceObservation } from "../types.js";

export interface PlannerContext {
  goal: string;
  observation: SurfaceObservation;
  history: AgentDecision[];
  inputs: Record<string, string>;
  lastActionFailure?: {
    action: AgentDecision["action"];
    target: string;
    message: string;
  };
}

export interface Planner {
  readonly kind: "openai" | "groq" | "fixture";
  readonly model: string;
  decide(context: PlannerContext): Promise<AgentDecision>;
}

type JsonObject = Record<string, unknown>;

function readObject(value: unknown): JsonObject {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as JsonObject;
  }
  return {};
}

function readText(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmedValue = value.trim();
    if (/^(null|none|n\/a|not applicable)$/i.test(trimmedValue)) {
      return null;
    }
    return trimmedValue.length > 0 ? trimmedValue : null;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return null;
}

function normalizeWord(value: unknown): string {
  return (readText(value) ?? "")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function normalizeGroqAction(value: unknown): AgentDecision["action"] {
  const actionAliases: Record<string, AgentDecision["action"]> = {
    navigate: "navigate",
    go_to: "navigate",
    open: "navigate",
    click: "click",
    press: "click",
    select: "click",
    submit: "click",
    search: "click",
    lookup: "click",
    fill: "fill",
    type: "fill",
    enter: "fill",
    input: "fill",
    wait: "wait",
    pause: "wait",
    extract: "extract",
    read: "extract",
    complete: "complete",
    done: "complete",
    finish: "complete"
  };
  const action = actionAliases[normalizeWord(value)];
  if (!action) {
    throw new Error("Groq returned an unsupported action.");
  }
  return action;
}

export function normalizeGroqRisk(
  value: unknown,
  _action: AgentDecision["action"]
): AgentDecision["risk"] {
  const suppliedRisk = normalizeWord(value);
  const riskAliases: Record<string, AgentDecision["risk"]> = {
    safe: "safe",
    safe_action: "safe",
    no_risk: "safe",
    none: "safe",
    low: "safe",
    low_risk: "safe",
    minimal: "safe",
    minimal_risk: "safe",
    read_only: "safe",
    readonly: "safe",
    reversible: "reversible",
    medium: "reversible",
    medium_risk: "reversible",
    moderate: "reversible",
    moderate_risk: "reversible",
    irreversible: "irreversible",
    high: "irreversible",
    high_risk: "irreversible",
    destructive: "irreversible",
    permanent: "irreversible"
  };

  const exactMatch = riskAliases[suppliedRisk];
  if (exactMatch) {
    return exactMatch;
  }

  // Groq sometimes adds a short explanation to the label, such as
  // "safe (read-only)". Check the important words before using a fallback.
  if (/irreversible|high_risk|destructive|permanent/.test(suppliedRisk)) {
    return "irreversible";
  }
  if (/safe|no_risk|low_risk|minimal|read_only|readonly/.test(suppliedRisk)) {
    return "safe";
  }
  if (/reversible|medium_risk|moderate/.test(suppliedRisk)) {
    return "reversible";
  }

  // An unfamiliar label is not evidence that an action is safe. Let Groq try
  // again with the approved vocabulary instead of quietly lowering the risk.
  throw new Error(`Groq returned an unsupported risk classification: ${readText(value) ?? "missing"}.`);
}

function normalizeGroqTarget(value: unknown, action: AgentDecision["action"]): JsonObject | null {
  const target = readObject(value);
  const roleAliases: Record<string, string> = {
    button: "button",
    link: "link",
    anchor: "link",
    input: "textbox",
    input_field: "textbox",
    form_field: "textbox",
    text_input: "textbox",
    textbox: "textbox",
    textfield: "textbox",
    text_field: "textbox",
    searchbox: "textbox",
    search_box: "textbox",
    heading: "heading",
    cell: "cell",
    table_cell: "cell",
    tablecell: "cell",
    gridcell: "cell",
    td: "cell",
    row: "row",
    table_row: "row",
    tr: "row",
    dialog: "dialog",
    modal: "dialog",
    alert_dialog: "dialog",
    alertdialog: "dialog"
  };

  const suppliedRole = normalizeWord(target.role);
  const role = roleAliases[suppliedRole] ?? (action === "fill" ? "textbox" : null);
  const suppliedRelation = normalizeWord(target.relation);
  const relation = suppliedRelation === "following_cell" || suppliedRelation === "next_cell"
    ? "following_cell"
    : suppliedRelation === "self"
      ? "self"
      : null;

  const normalizedTarget = {
    role,
    name: readText(target.name),
    label: readText(target.label),
    placeholder: readText(target.placeholder),
    text: readText(target.text),
    relation
  };
  const hasLocator = Object.entries(normalizedTarget)
    .some(([field, fieldValue]) => field !== "relation" && fieldValue !== null);
  return hasLocator ? normalizedTarget : null;
}

export function normalizeGroqOutput(
  value: unknown,
  action: AgentDecision["action"]
): JsonObject | null {
  const output = readObject(value);
  const name = readText(output.name);
  const description = readText(output.description);
  const suppliedType = normalizeWord(output.type);
  const suppliedSource = normalizeWord(output.source);

  if (action !== "extract" && !name && !description && !suppliedType && !suppliedSource) {
    return null;
  }

  const typeAliases: Record<string, string> = {
    string: "string",
    text: "string",
    currency: "string",
    money: "string",
    number: "number",
    integer: "number",
    decimal: "number",
    float: "number",
    boolean: "boolean",
    bool: "boolean"
  };
  const sourceAliases: Record<string, string> = {
    text: "text",
    inner_text: "text",
    visible_text: "text",
    displayed_text: "text",
    cell_text: "text",
    cell_content: "text",
    content: "text",
    text_content: "text",
    value: "value",
    input_value: "value",
    field_value: "value",
    attribute: "attribute",
    attr: "attribute"
  };

  let source = sourceAliases[suppliedSource];
  if (!source) {
    if (suppliedSource.includes("value")) {
      source = "value";
    } else if (suppliedSource.includes("attribute") || suppliedSource.includes("attr")) {
      source = "attribute";
    } else {
      // Visible UI output is normally read as text. This also handles phrases
      // such as "DOM content" without making the artifact vocabulary larger.
      source = "text";
    }
  }

  const attribute = readText(output.attribute);
  if (source === "attribute" && !attribute) {
    source = "text";
  }

  return {
    name: name ?? "extractedValue",
    type: typeAliases[suppliedType] ?? "string",
    description: description ?? "The value extracted from the selected UI element.",
    source,
    attribute: source === "attribute" ? attribute : null,
    pattern: readText(output.pattern)
  };
}

function comparableText(value: string): string {
  return value.toLowerCase().replace(/\s+/g, " ").trim();
}

function targetWords(decision: AgentDecision): string {
  if (!decision.target) {
    return "";
  }
  return comparableText([
    decision.target.name,
    decision.target.label,
    decision.target.placeholder,
    decision.target.text
  ].filter(Boolean).join(" "));
}

function requestedTableRow(context: PlannerContext): { label: string; value: string } | undefined {
  // A table-based form also looks like table data. If an editable textbox is
  // still present, finish the form before treating any row as an output.
  if (context.observation.controls.some((control) => control.role === "textbox")) {
    return undefined;
  }

  const goalWords = new Set(
    comparableText(context.goal)
      .split(/[^a-z0-9]+/)
      .filter((word) => word.length >= 4)
  );
  let bestRow: { label: string; value: string } | undefined;
  let bestScore = 0;

  for (const row of context.observation.tableRows ?? []) {
    const rowWords = comparableText(row.label).split(/[^a-z0-9]+/);
    const score = rowWords.filter((word) => goalWords.has(word)).length;
    if (score > bestScore) {
      bestRow = row;
      bestScore = score;
    }
  }

  return bestScore > 0 ? bestRow : undefined;
}

function checkpointProblem(decision: AgentDecision, context: PlannerContext): string | null {
  if (decision.action !== "complete") {
    return null;
  }
  const checkpoint = decision.checkpoint;
  if (!checkpoint?.kind || !checkpoint.value) {
    return "Completion needs a checkpoint with both kind and value.";
  }

  if (checkpoint.kind === "text_visible") {
    const visibleText = comparableText(context.observation.visibleText);
    const expectedText = comparableText(checkpoint.value);
    if (!visibleText.includes(expectedText)) {
      return `Checkpoint text '${checkpoint.value}' is not in currentScreen.visibleText. Copy a short exact phrase from visibleText. Do not use the browser title '${context.observation.title}'.`;
    }

    const dynamicValues = (context.observation.tableRows ?? [])
      .flatMap((row) => row.value.split("|"))
      .map((value) => comparableText(value))
      .filter((value) => value.length > 0);
    if (dynamicValues.some((value) => expectedText.includes(value))) {
      return `Checkpoint text '${checkpoint.value}' contains a changing table value. Use a stable heading or status message instead.`;
    }

    const visibleFragments = context.observation.textFragments ?? [context.observation.visibleText];
    const matchesOneElement = visibleFragments.some((fragment) =>
      comparableText(fragment).includes(expectedText)
    );
    if (!matchesOneElement) {
      return `Checkpoint text '${checkpoint.value}' combines text from separate elements. Copy one exact heading or status message from currentScreen.textFragments.`;
    }
  }

  if (checkpoint.kind === "url_contains" && !context.observation.url.includes(checkpoint.value)) {
    return `Checkpoint value '${checkpoint.value}' is not contained in the current URL.`;
  }

  if (checkpoint.kind === "element_visible" && !checkpoint.target) {
    return "An element_visible checkpoint needs a target.";
  }

  if (checkpoint.kind === "element_visible") {
    return "For this demo, use a text_visible completion checkpoint copied from one stable heading or status message in currentScreen.textFragments. This avoids turning a model-invented element role into the saved success condition.";
  }

  return null;
}

export function validateDecisionForCurrentScreen(
  decision: AgentDecision,
  context: PlannerContext
): string | null {
  const checkpointError = checkpointProblem(decision, context);
  if (checkpointError) {
    return checkpointError;
  }

  const requestedRow = requestedTableRow(context);
  const extractionAlreadyCompleted = context.history.some((item) => item.action === "extract");
  if (requestedRow && !extractionAlreadyCompleted) {
    if (decision.escalationReason) {
      return `The requested row '${requestedRow.label}' is already listed in currentScreen.tableRows, so use it instead of escalating.`;
    }
    if (decision.action !== "extract") {
      return `The requested row '${requestedRow.label}' is visible. The next action must extract it.`;
    }
    if (decision.target?.relation !== "following_cell") {
      return `Extract '${requestedRow.label}' with relation following_cell.`;
    }
    if (!targetWords(decision).includes(comparableText(requestedRow.label))) {
      return `Use the exact observed row label '${requestedRow.label}' in the extraction target.`;
    }
    if (
      !decision.output
      || decision.output.type !== "string"
      || decision.output.source !== "text"
      || decision.output.attribute !== null
      || decision.output.pattern !== null
    ) {
      return `Extract the visible '${requestedRow.label}' value as type string from source text, with attribute and pattern set to null.`;
    }
  }

  if (requestedRow && extractionAlreadyCompleted && decision.action !== "complete") {
    return "The requested value was already extracted. The next action must be complete with a visible checkpoint.";
  }

  const textbox = context.observation.controls.find((control) => control.role === "textbox");
  const submitButton = context.observation.controls.find((control) => control.role === "button");
  if (!requestedRow && textbox && submitButton) {
    const lastAction = context.history.at(-1)?.action;
    if (lastAction === "fill") {
      if (decision.action !== "click") {
        return `The form was already filled. Click the visible button '${submitButton.name}' next.`;
      }
      if (!targetWords(decision).includes(comparableText(submitButton.name))) {
        return `Target the exact visible button name '${submitButton.name}'.`;
      }
    } else {
      if (decision.action !== "fill") {
        return `Fill the visible textbox '${textbox.label ?? textbox.name}' before submitting the form.`;
      }
      const fieldName = comparableText(textbox.label ?? textbox.name);
      if (!targetWords(decision).includes(fieldName)) {
        return `Target the exact visible textbox label '${textbox.label ?? textbox.name}'.`;
      }
      const invocationValues = Object.values(context.inputs);
      if (!decision.value || !invocationValues.includes(decision.value)) {
        return "Fill the textbox with the matching value from invocationInputs.";
      }
    }
  }

  return null;
}

function normalizeGroqCheckpoint(value: unknown, action: AgentDecision["action"]): JsonObject | null {
  const checkpoint = readObject(value);
  const suppliedKind = normalizeWord(checkpoint.kind);
  const checkpointValue = readText(checkpoint.value);
  const checkpointTarget = normalizeGroqTarget(checkpoint.target, action);

  if (!suppliedKind && !checkpointValue && !checkpointTarget) {
    return null;
  }

  const kindAliases: Record<string, string> = {
    url_contains: "url_contains",
    url: "url_contains",
    text_visible: "text_visible",
    text: "text_visible",
    visible_text: "text_visible",
    text_present: "text_visible",
    page_contains_text: "text_visible",
    contains_text: "text_visible",
    element_visible: "element_visible",
    selector_visible: "element_visible",
    target_visible: "element_visible",
    element: "element_visible"
  };

  const resolvedKind = kindAliases[suppliedKind]
    ?? (checkpointTarget ? "element_visible" : checkpointValue ? "text_visible" : null);
  const resolvedValue = checkpointValue
    ?? readText(checkpointTarget?.text)
    ?? readText(checkpointTarget?.name)
    ?? readText(checkpointTarget?.label);

  return {
    kind: resolvedKind,
    value: resolvedValue,
    target: checkpointTarget
  };
}

function normalizeGroqDecision(value: unknown): AgentDecision {
  const rawDecision = readObject(value);
  const action = normalizeGroqAction(rawDecision.action);
  const risk = normalizeGroqRisk(rawDecision.risk, action);

  const suppliedWait = readText(rawDecision.waitMs);
  const waitValue = typeof rawDecision.waitMs === "number"
    ? rawDecision.waitMs
    : suppliedWait === null ? Number.NaN : Number(suppliedWait);
  let waitMs: number | null = null;
  if (action === "wait") {
    if (!Number.isInteger(waitValue) || waitValue <= 0) {
      throw new Error("A wait decision needs waitMs as a positive integer.");
    }
    waitMs = waitValue;
  }
  const normalizedDecision = AgentDecisionSchema.parse({
    action,
    reason: readText(rawDecision.reason) ?? `Perform the ${action} step selected by the planner.`,
    target: normalizeGroqTarget(rawDecision.target, action),
    value: readText(rawDecision.value),
    waitMs,
    risk,
    output: normalizeGroqOutput(rawDecision.output, action),
    checkpoint: normalizeGroqCheckpoint(rawDecision.checkpoint, action),
    escalationReason: readText(rawDecision.escalationReason)
  });

  if (action === "complete" && (!normalizedDecision.checkpoint?.kind || !normalizedDecision.checkpoint.value)) {
    throw new Error("Groq declared completion without a usable checkpoint.");
  }
  if (action === "extract" && (!normalizedDecision.target || !normalizedDecision.output)) {
    throw new Error("Groq returned an incomplete extraction decision.");
  }
  return normalizedDecision;
}

const systemPrompt = `You operate a legacy business application through its accessibility view.
Choose exactly one small UI action per turn. Use accessible role/name or label targeting, never
coordinates or invented selectors. Read-only search and extraction are safe. Mark any action that
changes business data as irreversible. Do not claim completion until the visible state proves the
goal and provide a concrete checkpoint. For a table value, target its stable row label and use the
following_cell relation. If the UI is ambiguous, unsafe, or stuck, explain that in escalationReason
and do not invent a control. If lastActionFailure is present, correct the failed target instead of
repeating it. Never include credentials or secret values in your reason.`;

const groqSystemPrompt = `${systemPrompt}
Return one valid JSON object and no Markdown. Use these top-level keys every time: action, reason,
target, value, waitMs, risk, output, checkpoint, escalationReason. Use null for anything that does
not apply. Actions are navigate, click, fill, wait, extract, or complete. Target roles are button,
link, textbox, heading, cell, row, or dialog; use textbox for an HTML input. A target object uses
role, name, label, placeholder, text, and relation. An output object uses name, type, description,
source, attribute, and pattern. Risk must be exactly safe, reversible, or irreversible; use safe
for this read-only lookup. Set waitMs to a positive integer only for wait; otherwise use null. For
every action other than complete, checkpoint should be null.
For complete, checkpoint must contain kind, value, and target and must prove the visible goal.
For this demo, always use text_visible for the completion checkpoint and set its target to null.
Copy one stable heading or status message from currentScreen.textFragments; do not
combine separate table cells, use a changing output value, or use the browser title. The
currentScreen.tableRows list contains legacy-table row labels and values. When a row matches the
goal, target its exact observed label with relation following_cell instead of escalating. For a
visible balance, use output type string, source text, and set attribute and pattern to null.`;

export class OpenAIPlanner implements Planner {
  readonly kind = "openai" as const;
  readonly model: string;
  private readonly client: OpenAI;

  constructor(model = process.env.OPENAI_MODEL ?? "gpt-5.6-luna") {
    if (!process.env.OPENAI_API_KEY) {
      throw new Error("OPENAI_API_KEY is required for a genuine discovery run.");
    }
    this.model = model;
    this.client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  }

  async decide(context: PlannerContext): Promise<AgentDecision> {
    const compactHistory = context.history.map((decision) => ({
      action: decision.action,
      target: decision.target,
      outputName: decision.output?.name ?? null
    }));

    const response = await this.client.responses.parse({
      model: this.model,
      store: false,
      input: [
        { role: "system", content: systemPrompt },
        {
          role: "user",
          content: JSON.stringify({
            goal: context.goal,
            invocationInputs: context.inputs,
            currentScreen: context.observation,
            actionsAlreadyTaken: compactHistory,
            lastActionFailure: context.lastActionFailure ?? null
          })
        }
      ],
      text: {
        format: zodTextFormat(AgentDecisionSchema, "computer_use_decision")
      }
    });

    if (!response.output_parsed) {
      throw new Error("The model did not return a usable structured decision.");
    }
    return response.output_parsed;
  }
}

export class GroqPlanner implements Planner {
  readonly kind = "groq" as const;
  readonly model: string;
  private readonly client: OpenAI;

  constructor(model = process.env.GROQ_MODEL ?? "openai/gpt-oss-20b") {
    if (!process.env.GROQ_API_KEY) {
      throw new Error("GROQ_API_KEY is required for a Groq discovery run.");
    }
    this.model = model;
    this.client = new OpenAI({
      apiKey: process.env.GROQ_API_KEY,
      baseURL: "https://api.groq.com/openai/v1"
    });
  }

  async decide(context: PlannerContext): Promise<AgentDecision> {
    const compactHistory = context.history.map((decision) => ({
      action: decision.action,
      target: decision.target,
      outputName: decision.output?.name ?? null
    }));
    let correction = "";
    let lastValidationError = "Groq did not return a usable decision.";

    // A short retry handles an occasional incomplete JSON object without repeating UI actions.
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const response = await this.client.chat.completions.create({
        model: this.model,
        temperature: 0,
        messages: [
          { role: "system", content: groqSystemPrompt },
          {
            role: "user",
            content: JSON.stringify({
              goal: context.goal,
              invocationInputs: context.inputs,
              currentScreen: context.observation,
              actionsAlreadyTaken: compactHistory,
              lastActionFailure: context.lastActionFailure ?? null,
              correction
            })
          }
        ],
        response_format: { type: "json_object" }
      });

      const content = response.choices[0]?.message.content;
      if (!content) {
        lastValidationError = "Groq returned an empty JSON response.";
        correction = "Return the complete JSON decision object with null for every unused field.";
        continue;
      }

      try {
        const normalizedDecision = normalizeGroqDecision(JSON.parse(content));
        const validationProblem = validateDecisionForCurrentScreen(normalizedDecision, context);
        if (validationProblem) {
          throw new Error(validationProblem);
        }
        return normalizedDecision;
      } catch (error) {
        lastValidationError = error instanceof Error ? error.message : String(error);
        correction = `The previous decision was invalid: ${lastValidationError} Include every requested key. Risk must be exactly safe, reversible, or irreversible. Use null for unused fields.`;
      }
    }

    throw new Error(`Groq could not produce a valid decision after 3 attempts: ${lastValidationError}`);
  }
}

export class FixturePlanner implements Planner {
  readonly kind = "fixture" as const;
  readonly model = "fixture-planner-v1";

  async decide(context: PlannerContext): Promise<AgentDecision> {
    const actions = context.history.map((entry) => entry.action);
    const memberId = context.inputs.memberId ?? "1001";

    if (!actions.includes("fill")) {
      return {
        action: "fill",
        reason: "Enter the requested member number into the lookup field.",
        target: {
          role: "textbox",
          name: "Member number",
          label: "Member number",
          placeholder: null,
          text: null,
          relation: "self"
        },
        value: memberId,
        waitMs: null,
        risk: "safe",
        output: null,
        checkpoint: null,
        escalationReason: null
      };
    }

    if (!actions.includes("click")) {
      return {
        action: "click",
        reason: "Submit the read-only member lookup.",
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

    if (!context.observation.visibleText.includes("Member Profile")) {
      return {
        action: "wait",
        reason: "The lookup is still loading, so wait briefly for the legacy host.",
        target: null,
        value: null,
        waitMs: 750,
        risk: "safe",
        output: null,
        checkpoint: null,
        escalationReason: null
      };
    }

    if (!actions.includes("extract")) {
      return {
        action: "extract",
        reason: "Read the savings value from the row identified by its stable label.",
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
          description: "The member's displayed savings balance.",
          source: "text",
          attribute: null,
          pattern: null
        },
        checkpoint: null,
        escalationReason: null
      };
    }

    return {
      action: "complete",
      reason: "The member profile is visible and the requested balance was captured.",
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
  }
}
