import { mkdir, appendFile } from "node:fs/promises";
import { dirname } from "node:path";
import { redactForLog } from "./redaction.js";

export interface LogEntry {
  runId: string;
  event: string;
  actor: "system" | "model" | "automation" | "human";
  stepId?: string;
  message: string;
  details?: unknown;
}

export class RunLogger {
  constructor(
    private readonly filePath: string,
    private readonly sensitiveValues: string[] = []
  ) {}

  async write(entry: LogEntry): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const line = {
      timestamp: new Date().toISOString(),
      ...entry,
      message: redactForLog(entry.message, "", this.sensitiveValues),
      details: redactForLog(entry.details, "", this.sensitiveValues)
    };
    await appendFile(this.filePath, `${JSON.stringify(line)}\n`, "utf8");
  }
}
