import { z } from "zod";
import { LocatorSpecSchema } from "../artifact/schema.js";

const OperatorCommandSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("click"),
    target: LocatorSpecSchema,
    note: z.string().optional()
  }).strict(),
  z.object({
    action: z.literal("fill"),
    target: LocatorSpecSchema,
    value: z.string(),
    note: z.string().optional()
  }).strict(),
  z.object({
    action: z.literal("note"),
    note: z.string().min(1)
  }).strict()
]);

export function parseOperatorCommand(input: unknown): z.infer<typeof OperatorCommandSchema> {
  return OperatorCommandSchema.parse(input);
}
