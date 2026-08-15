import { mkdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { relative, resolve } from "node:path";
import type { ControlManager } from "../handoff/control-manager.js";
import type { RunLogger } from "../logger.js";
import { PolicyGuard, PolicyViolation } from "../policy.js";
import type { ComputerSurface } from "../surface/surface.js";
import type {
  CapabilityArtifact,
  CapabilityStep,
  LocatorBundle,
  LocatorSpec,
  RunResult,
  RuntimeRule,
  ScalarType,
  StepExpectation
} from "../types.js";

export interface ReplayOptions {
  inputs: Record<string, string>;
  evidenceDirectory: string;
  waitForHuman: boolean;
}

function renderTemplate(template: string, inputs: Record<string, string>): string {
  return template.replace(/\{\{([A-Za-z][A-Za-z0-9_]*)\}\}/g, (_match, inputName: string) => {
    const value = inputs[inputName];
    if (value === undefined) {
      throw new Error(`Missing input: ${inputName}`);
    }
    return value;
  });
}

function renderLocator(locator: LocatorSpec, inputs: Record<string, string>): LocatorSpec {
  return {
    ...locator,
    value: renderTemplate(locator.value, inputs)
  };
}

function renderLocatorBundle(bundle: LocatorBundle, inputs: Record<string, string>): LocatorBundle {
  return {
    preferred: renderLocator(bundle.preferred, inputs),
    fallbacks: bundle.fallbacks.map((locator) => renderLocator(locator, inputs)),
    ...(bundle.frame ? { frame: renderLocator(bundle.frame, inputs) } : {}),
    rationale: bundle.rationale
  };
}

function renderExpectation(
  expectation: StepExpectation,
  inputs: Record<string, string>
): StepExpectation {
  return {
    ...expectation,
    ...(expectation.value ? { value: renderTemplate(expectation.value, inputs) } : {}),
    ...(expectation.target ? {
      target: renderLocatorBundle(expectation.target, inputs)
    } : {})
  };
}

function coerceOutput(value: unknown, type: ScalarType, pattern?: string): unknown {
  let normalizedValue = value;
  if (pattern && typeof value === "string") {
    const match = value.match(new RegExp(pattern));
    if (!match) {
      throw new Error(`Extracted value did not match pattern: ${pattern}`);
    }
    normalizedValue = match[1] ?? match[0];
  }

  if (type === "number") {
    const parsed = Number(String(normalizedValue).replace(/[$,]/g, ""));
    if (!Number.isFinite(parsed)) {
      throw new Error(`Could not convert extracted value to a number: ${normalizedValue}`);
    }
    return parsed;
  }
  if (type === "boolean") {
    const text = String(normalizedValue).toLowerCase();
    if (text !== "true" && text !== "false") {
      throw new Error(`Could not convert extracted value to a boolean: ${normalizedValue}`);
    }
    return text === "true";
  }
  return String(normalizedValue);
}

export class ReplayRunner {
  private readonly recoveryAttempts = new Map<string, number>();

  constructor(
    private readonly artifact: CapabilityArtifact,
    private readonly surface: ComputerSurface,
    private readonly policy: PolicyGuard,
    private readonly logger: RunLogger,
    private readonly controlManager: ControlManager
  ) {}

  async run(options: ReplayOptions): Promise<RunResult> {
    const runId = `replay-${randomUUID()}`;
    const outputs: Record<string, unknown> = {};
    const recoveries: string[] = [];
    let surfaceStarted = false;
    let activeStepId: string | undefined;

    // A runner can be reused by a worker. Recovery budgets belong to one
    // invocation, so a previous run must never consume the next run's budget.
    this.recoveryAttempts.clear();

    try {
      this.validateInputs(options.inputs);
      this.policy.assertTarget(this.artifact.app.baseUrl);
      await mkdir(options.evidenceDirectory, { recursive: true });
      await this.surface.start();
      surfaceStarted = true;
      await this.surface.navigate(this.artifact.app.baseUrl);
      await this.logger.write({
        runId,
        actor: "system",
        event: "replay_started",
        message: `Started deterministic replay of ${this.artifact.id}.`,
        details: {
          capabilityVersion: this.artifact.capabilityVersion,
          inputNames: Object.keys(options.inputs),
          plannerInvoked: false
        }
      });

      for (const step of this.artifact.steps) {
        activeStepId = step.id;
        const stateBefore = await this.handleRuntimeState(runId, step, options, recoveries);
        if (stateBefore) {
          return stateBefore;
        }

        const actionPolicy = this.policy.assessAction(
          step.action,
          step.description,
          step.risk
        );
        if (actionPolicy === "confirm") {
          const intervention = await this.controlManager.requestIntervention({
            runId,
            capabilityOrGoal: this.artifact.id,
            reason: `Step ${step.id} requires human confirmation: ${step.description}`,
            stepId: step.id,
            evidenceDirectory: options.evidenceDirectory,
            waitForHuman: options.waitForHuman
          });
          if (!options.waitForHuman) {
            return {
              status: "intervention_required",
              runId,
              interventionId: intervention.id,
              reason: "Policy requires human confirmation.",
              stepId: step.id,
              recoveries
            };
          }
          await this.logger.write({
            runId,
            actor: "system",
            event: "human_confirmation_received",
            stepId: step.id,
            message: `Human approval received for ${step.id}; automation will execute the reviewed step.`
          });
        }

        await this.executeStep(step, options.inputs, outputs);
        await this.logger.write({
          runId,
          actor: "automation",
          event: "step_completed",
          stepId: step.id,
          message: step.description,
          details: {
            action: step.action,
            locatorKinds: step.target
              ? [step.target.preferred, ...step.target.fallbacks].map((locator) => locator.kind)
              : [],
            outputName: step.extract?.outputName
          }
        });

        const stateAfter = await this.handleRuntimeState(runId, step, options, recoveries);
        if (stateAfter) {
          return stateAfter;
        }

        const renderedStepExpectation = renderExpectation(step.expectation, options.inputs);
        const stepCheckpoint = await this.verifyWithHandoff({
          runId,
          reason: `Step ${step.id} did not reach its expected state. Review the live session and correct it before resuming.`,
          stepId: step.id,
          expectation: renderedStepExpectation,
          options
        });
        if (!stepCheckpoint.ok) {
          return this.failure(
            runId,
            "step_checkpoint_failed",
            `Step checkpoint failed for ${step.id}.`,
            options.evidenceDirectory,
            recoveries,
            step.id,
            JSON.stringify(renderedStepExpectation),
            stepCheckpoint.observed
          );
        }
      }

      activeStepId = undefined;
      const renderedCapabilityCheckpoint = renderExpectation(this.artifact.checkpoint, options.inputs);
      const checkpoint = await this.verifyWithHandoff({
        runId,
        reason: "The final capability checkpoint was not satisfied. Review the live session and reach the expected state before resuming.",
        expectation: renderedCapabilityCheckpoint,
        options
      });
      if (!checkpoint.ok) {
        return this.failure(
          runId,
          "capability_checkpoint_failed",
          "The final capability checkpoint was not satisfied.",
          options.evidenceDirectory,
          recoveries,
          undefined,
          JSON.stringify(renderedCapabilityCheckpoint),
          checkpoint.observed
        );
      }

      const outputProblem = this.findOutputContractProblem(outputs);
      if (outputProblem) {
        return this.failure(
          runId,
          "output_contract_failed",
          outputProblem.message,
          options.evidenceDirectory,
          recoveries,
          undefined,
          outputProblem.expected,
          outputProblem.observed
        );
      }

      await this.logger.write({
        runId,
        actor: "system",
        event: "replay_completed",
        message: "Deterministic replay completed successfully.",
        details: { outputNames: Object.keys(outputs), recoveries, plannerInvoked: false }
      });
      return { status: "success", runId, outputs, recoveries };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = error instanceof PolicyViolation ? error.code : "replay_error";
      if (options.waitForHuman && surfaceStarted) {
        await this.controlManager.requestIntervention({
          runId,
          capabilityOrGoal: this.artifact.id,
          reason: `Replay stopped unexpectedly: ${message}`,
          stepId: activeStepId,
          evidenceDirectory: options.evidenceDirectory,
          waitForHuman: true
        });
        await this.logger.write({
          runId,
          actor: "system",
          event: "replay_resumed_after_unexpected_error",
          stepId: activeStepId,
          message: "The operator returned control after reviewing an unexpected replay error."
        });
      }
      return this.failure(
        runId,
        code,
        message,
        options.evidenceDirectory,
        recoveries,
        activeStepId,
        activeStepId
          ? `Step ${activeStepId} should complete without an exception.`
          : "Replay setup and final verification should complete without an exception.",
        message
      );
    }
  }

  private findOutputContractProblem(outputs: Record<string, unknown>): {
    message: string;
    expected: string;
    observed: string;
  } | undefined {
    const declaredOutputs = new Map(
      this.artifact.contract.outputs.map((output) => [output.name, output.type])
    );
    const missingOutputs: string[] = [];
    const wrongTypes: string[] = [];

    for (const [name, expectedType] of declaredOutputs) {
      const value = outputs[name];
      if (value === undefined) {
        missingOutputs.push(name);
        continue;
      }
      const typeMatches = typeof value === expectedType
        && (expectedType !== "number" || Number.isFinite(value));
      if (!typeMatches) {
        wrongTypes.push(`${name}: expected ${expectedType}, received ${typeof value}`);
      }
    }

    const unexpectedOutputs = Object.keys(outputs)
      .filter((name) => !declaredOutputs.has(name));
    if (missingOutputs.length === 0 && wrongTypes.length === 0 && unexpectedOutputs.length === 0) {
      return undefined;
    }

    const problems = [
      missingOutputs.length > 0 ? `missing ${missingOutputs.join(", ")}` : "",
      wrongTypes.length > 0 ? `wrong type for ${wrongTypes.join(", ")}` : "",
      unexpectedOutputs.length > 0 ? `undeclared ${unexpectedOutputs.join(", ")}` : ""
    ].filter(Boolean);
    return {
      message: `Replay output contract was not satisfied: ${problems.join("; ")}.`,
      expected: JSON.stringify(Object.fromEntries(declaredOutputs)),
      observed: JSON.stringify(
        Object.fromEntries(Object.entries(outputs).map(([name, value]) => [name, typeof value]))
      )
    };
  }

  private async verifyWithHandoff(context: {
    runId: string;
    reason: string;
    stepId?: string;
    expectation: StepExpectation;
    options: ReplayOptions;
  }): Promise<{ ok: boolean; observed: string }> {
    let verification = await this.surface.verify(context.expectation);
    if (verification.ok || !context.options.waitForHuman) {
      return verification;
    }

    await this.controlManager.requestIntervention({
      runId: context.runId,
      capabilityOrGoal: this.artifact.id,
      reason: context.reason,
      stepId: context.stepId,
      evidenceDirectory: context.options.evidenceDirectory,
      waitForHuman: true
    });
    verification = await this.surface.verify(context.expectation);
    await this.logger.write({
      runId: context.runId,
      actor: "system",
      event: verification.ok ? "checkpoint_resolved_by_human" : "checkpoint_still_failed_after_handoff",
      stepId: context.stepId,
      message: verification.ok
        ? "The checkpoint passed after the operator returned control."
        : "The checkpoint still failed after the operator returned control.",
      details: { observed: verification.observed }
    });
    return verification;
  }

  private validateInputs(inputs: Record<string, string>): void {
    const knownInputs = new Set(this.artifact.contract.inputs.map((input) => input.name));
    const unexpectedInputs = Object.keys(inputs).filter((name) => !knownInputs.has(name));
    if (unexpectedInputs.length > 0) {
      throw new Error(`Unexpected input(s): ${unexpectedInputs.join(", ")}`);
    }

    for (const definition of this.artifact.contract.inputs) {
      const value = inputs[definition.name];
      if (definition.required && (value === undefined || value.trim() === "")) {
        throw new Error(`Required input is missing: ${definition.name}`);
      }
      if (value === undefined) {
        continue;
      }
      if (definition.type === "number" && !Number.isFinite(Number(value))) {
        throw new Error(`Input ${definition.name} must be a number.`);
      }
      if (definition.type === "boolean" && !["true", "false"].includes(value.toLowerCase())) {
        throw new Error(`Input ${definition.name} must be true or false.`);
      }
    }
  }

  private async executeStep(
    step: CapabilityStep,
    inputs: Record<string, string>,
    outputs: Record<string, unknown>
  ): Promise<void> {
    if (step.action === "wait") {
      await this.surface.wait(step.waitMs ?? 500);
      return;
    }
    if (step.action === "navigate") {
      if (!step.valueTemplate) {
        throw new Error(`${step.id} is missing a navigation URL.`);
      }
      const url = renderTemplate(step.valueTemplate, inputs);
      this.policy.assertTarget(url);
      await this.surface.navigate(url);
      return;
    }
    if (!step.target) {
      throw new Error(`${step.id} is missing a target locator.`);
    }
    const renderedTarget = renderLocatorBundle(step.target, inputs);
    if (step.action === "click") {
      await this.surface.clickBundle(renderedTarget);
      return;
    }
    if (step.action === "fill") {
      if (!step.valueTemplate) {
        throw new Error(`${step.id} is missing a value template.`);
      }
      await this.surface.fillBundle(renderedTarget, renderTemplate(step.valueTemplate, inputs));
      return;
    }
    if (step.action === "extract") {
      if (!step.extract) {
        throw new Error(`${step.id} is missing its extraction contract.`);
      }
      const rawValue = await this.surface.extractBundle(
        renderedTarget,
        step.extract.source,
        step.extract.attribute
      );
      outputs[step.extract.outputName] = coerceOutput(
        rawValue,
        step.extract.type,
        step.extract.pattern
      );
    }
  }

  private async handleRuntimeState(
    runId: string,
    step: CapabilityStep,
    options: ReplayOptions,
    recoveries: string[]
  ): Promise<RunResult | undefined> {
    for (const rule of this.artifact.runtimeRules) {
      if (!(await this.surface.isVisible(rule.signal))) {
        continue;
      }

      if (rule.category === "business_outcome") {
        await this.logger.write({
          runId,
          actor: "automation",
          event: "business_outcome_detected",
          stepId: step.id,
          message: rule.description,
          details: { code: rule.code }
        });
        return {
          status: "business_outcome",
          runId,
          code: rule.code,
          message: rule.description,
          outputs: {},
          recoveries
        };
      }

      if (rule.category === "hard_failure") {
        const resolvedByHuman = await this.tryHumanRecovery(runId, step, rule, options);
        if (resolvedByHuman) {
          recoveries.push(`human:${rule.code}`);
          continue;
        }
        return this.failure(
          runId,
          rule.code,
          rule.description,
          options.evidenceDirectory,
          recoveries,
          step.id,
          `Runtime signal absent: ${rule.signal.value}`,
          `Runtime signal visible: ${await this.surface.read(rule.signal).catch(() => rule.signal.value)}`
        );
      }

      const recovered = await this.recover(rule);
      if (!recovered) {
        const resolvedByHuman = await this.tryHumanRecovery(runId, step, rule, options);
        if (resolvedByHuman) {
          recoveries.push(`human:${rule.code}`);
          continue;
        }
        return this.failure(
          runId,
          `${rule.code}_recovery_exhausted`,
          `Recovery attempts exhausted: ${rule.description}`,
          options.evidenceDirectory,
          recoveries,
          step.id
        );
      }
      recoveries.push(rule.code);
      await this.logger.write({
        runId,
        actor: "automation",
        event: "runtime_condition_recovered",
        stepId: step.id,
        message: rule.description,
        details: { code: rule.code }
      });
    }
    return undefined;
  }

  private async tryHumanRecovery(
    runId: string,
    step: CapabilityStep,
    rule: RuntimeRule,
    options: ReplayOptions
  ): Promise<boolean> {
    if (!options.waitForHuman) {
      return false;
    }

    await this.controlManager.requestIntervention({
      runId,
      capabilityOrGoal: this.artifact.id,
      reason: `${rule.description} Automated recovery cannot safely continue. Resolve the condition in the live session, then return control.`,
      stepId: step.id,
      evidenceDirectory: options.evidenceDirectory,
      waitForHuman: true
    });

    const conditionStillVisible = await this.surface.isVisible(rule.signal);
    await this.logger.write({
      runId,
      actor: "system",
      event: conditionStillVisible
        ? "runtime_condition_still_blocked_after_handoff"
        : "runtime_condition_resolved_by_human",
      stepId: step.id,
      message: conditionStillVisible
        ? `The condition ${rule.code} remained after handoff.`
        : `The operator resolved ${rule.code} on the same live session.`,
      details: { code: rule.code }
    });
    return !conditionStillVisible;
  }

  private async recover(rule: RuntimeRule): Promise<boolean> {
    if (!rule.recovery) {
      return false;
    }
    let currentAttempts = this.recoveryAttempts.get(rule.code) ?? 0;
    while (currentAttempts < rule.recovery.maxAttempts) {
      currentAttempts += 1;
      this.recoveryAttempts.set(rule.code, currentAttempts);

      if (rule.recovery.action === "wait") {
        await this.surface.wait(rule.recovery.waitMs ?? 500);
      } else if (rule.recovery.target) {
        await this.surface.click(rule.recovery.target);
      } else {
        return false;
      }

      if (!(await this.surface.isVisible(rule.signal))) {
        return true;
      }
    }
    return false;
  }

  private async failure(
    runId: string,
    code: string,
    message: string,
    evidenceDirectory: string,
    recoveries: string[],
    stepId?: string,
    expected?: string,
    observed?: string
  ): Promise<RunResult> {
    const screenshotFile = resolve(evidenceDirectory, `${runId}-failure.png`);
    const snapshotFile = resolve(evidenceDirectory, `${runId}-failure.html`);
    const screenshot = relative(process.cwd(), screenshotFile);
    const snapshot = relative(process.cwd(), snapshotFile);
    const screenshotSaved = await this.surface.saveScreenshot(screenshotFile)
      .then(() => true)
      .catch(() => false);
    const snapshotSaved = await this.surface.saveSnapshot(snapshotFile)
      .then(() => true)
      .catch(() => false);
    const evidence = {
      ...(screenshotSaved ? { screenshot } : {}),
      ...(snapshotSaved ? { snapshot } : {})
    };
    await this.logger.write({
      runId,
      actor: "system",
      event: "replay_failed",
      stepId,
      message,
      details: { code, expected, observed, evidence, recoveries }
    });
    return {
      status: "failure",
      runId,
      error: {
        code,
        message,
        ...(stepId ? { stepId } : {}),
        ...(expected ? { expected } : {}),
        ...(observed ? { observed } : {}),
        ...(Object.keys(evidence).length > 0 ? { evidence } : {})
      },
      recoveries
    };
  }
}
