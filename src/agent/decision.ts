import { z } from "zod";

export const AgentTargetSchema = z.object({
  role: z.enum(["button", "link", "textbox", "heading", "cell", "row", "dialog"]).nullable(),
  name: z.string().nullable(),
  label: z.string().nullable(),
  placeholder: z.string().nullable(),
  text: z.string().nullable(),
  relation: z.enum(["self", "following_cell"]).nullable()
});

export type AgentTarget = z.infer<typeof AgentTargetSchema>;

export const AgentDecisionSchema = z.object({
  action: z.enum(["navigate", "click", "fill", "wait", "extract", "complete"]),
  reason: z.string(),
  target: AgentTargetSchema.nullable(),
  value: z.string().nullable(),
  waitMs: z.number().int().nullable(),
  risk: z.enum(["safe", "reversible", "irreversible"]),
  output: z.object({
    name: z.string(),
    type: z.enum(["string", "number", "boolean"]),
    description: z.string(),
    source: z.enum(["text", "value", "attribute"]),
    attribute: z.string().nullable(),
    pattern: z.string().nullable()
  }).nullable(),
  checkpoint: z.object({
    kind: z.enum(["url_contains", "text_visible", "element_visible"]).nullable(),
    value: z.string().nullable(),
    target: AgentTargetSchema.nullable()
  }).nullable(),
  escalationReason: z.string().nullable()
});

export type AgentDecision = z.infer<typeof AgentDecisionSchema>;

export function describeTarget(target: AgentTarget | null): string {
  if (!target) {
    return "no target";
  }
  return target.label ?? target.name ?? target.placeholder ?? target.text ?? target.role ?? "unnamed target";
}
