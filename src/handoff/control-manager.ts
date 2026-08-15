import { randomUUID } from "node:crypto";
import { relative, resolve } from "node:path";
import type { RunLogger } from "../logger.js";
import type { ComputerSurface } from "../surface/surface.js";
import type { LocatorSpec } from "../types.js";

export interface InterventionRequest {
  id: string;
  runId: string;
  capabilityOrGoal: string;
  reason: string;
  stepId?: string;
  currentUrl: string;
  screenshotPath: string;
  requestedAt: string;
}

export interface ControlState {
  controller: "automation" | "human" | "unassigned";
  request?: InterventionRequest;
  humanActions: Array<{
    timestamp: string;
    action: "click" | "fill" | "note";
    target?: LocatorSpec;
    note?: string;
  }>;
}

export class ControlManager {
  private state: ControlState = {
    controller: "automation",
    humanActions: []
  };
  private resumeRun?: () => void;

  constructor(
    private readonly surface: ComputerSurface,
    private readonly logger: RunLogger
  ) {}

  getState(): ControlState {
    return JSON.parse(JSON.stringify(this.state)) as ControlState;
  }

  async requestIntervention(context: {
    runId: string;
    capabilityOrGoal: string;
    reason: string;
    stepId?: string;
    evidenceDirectory: string;
    waitForHuman: boolean;
  }): Promise<InterventionRequest> {
    const requestId = `intervention-${randomUUID()}`;
    const screenshotFile = resolve(context.evidenceDirectory, `${requestId}.png`);
    const screenshotPath = relative(process.cwd(), screenshotFile);
    await this.surface.saveScreenshot(screenshotFile);

    const request: InterventionRequest = {
      id: requestId,
      runId: context.runId,
      capabilityOrGoal: context.capabilityOrGoal,
      reason: context.reason,
      ...(context.stepId ? { stepId: context.stepId } : {}),
      currentUrl: this.surface.currentUrl(),
      screenshotPath,
      requestedAt: new Date().toISOString()
    };

    this.state = {
      controller: context.waitForHuman ? "human" : "unassigned",
      request,
      humanActions: []
    };

    await this.logger.write({
      runId: context.runId,
      actor: "system",
      event: "intervention_requested",
      stepId: context.stepId,
      message: context.reason,
      details: {
        interventionId: request.id,
        currentUrl: request.currentUrl,
        screenshotPath
      }
    });

    if (context.waitForHuman) {
      await new Promise<void>((resolve) => {
        this.resumeRun = resolve;
      });
    }

    return request;
  }

  async performHumanAction(command: {
    action: "click" | "fill" | "note";
    target?: LocatorSpec;
    value?: string;
    note?: string;
  }): Promise<void> {
    if (this.state.controller !== "human" || !this.state.request) {
      throw new Error("The operator does not currently control a paused session.");
    }
    if (!["click", "fill", "note"].includes(command.action)) {
      throw new Error(`Unsupported operator action: ${String(command.action)}`);
    }

    if (command.action === "click") {
      if (!command.target) {
        throw new Error("Click action needs a target.");
      }
      await this.surface.click(command.target);
    } else if (command.action === "fill") {
      if (!command.target || command.value === undefined) {
        throw new Error("Fill action needs a target and value.");
      }
      await this.surface.fill(command.target, command.value);
    }

    const actionRecord = {
      timestamp: new Date().toISOString(),
      action: command.action,
      ...(command.target ? { target: command.target } : {}),
      ...(command.note ? { note: command.note } : {})
    };
    this.state.humanActions.push(actionRecord);
    await this.surface.saveScreenshot(this.state.request.screenshotPath);
    await this.logger.write({
      runId: this.state.request.runId,
      actor: "human",
      event: "human_action",
      stepId: this.state.request.stepId,
      message: command.note ?? `Human performed ${command.action}.`,
      details: {
        action: command.action,
        target: command.target,
        value: command.action === "fill" ? "[REDACTED_OPERATOR_INPUT]" : undefined
      }
    });
  }

  async resume(note = "Operator returned control to automation."): Promise<void> {
    if (this.state.controller !== "human" || !this.state.request) {
      throw new Error("There is no human-controlled session to resume.");
    }

    await this.logger.write({
      runId: this.state.request.runId,
      actor: "human",
      event: "control_returned",
      stepId: this.state.request.stepId,
      message: note,
      details: { humanActionCount: this.state.humanActions.length }
    });

    this.state.controller = "automation";
    const resumeRun = this.resumeRun;
    this.resumeRun = undefined;
    resumeRun?.();
  }
}
