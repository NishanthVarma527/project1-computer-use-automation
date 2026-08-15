import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { CapabilityArtifactSchema } from "./schema.js";

const generatedSchema = z.toJSONSchema(CapabilityArtifactSchema, {
  target: "draft-7",
  unrepresentable: "throw"
});

const reviewableSchema = {
  $schema: "http://json-schema.org/draft-07/schema#",
  $id: "https://example.local/schemas/computer-use-capability-1.0.json",
  title: "Computer-use capability artifact",
  description: "A versioned contract discovered by an LLM and executed deterministically.",
  ...generatedSchema
};

const outputPath = resolve("schema/capability.schema.json");
await mkdir(resolve("schema"), { recursive: true });
await writeFile(outputPath, `${JSON.stringify(reviewableSchema, null, 2)}\n`, "utf8");
console.log(outputPath);
