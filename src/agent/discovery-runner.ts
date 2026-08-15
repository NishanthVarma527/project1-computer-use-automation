import type { ArtifactRecorder } from "../artifact/recorder.js";
import type { ControlManager } from "../handoff/control-manager.js";
import type { RunLogger } from "../logger.js";
import { PolicyGuard, PolicyViolation } from "../policy.js";
import { scrubSensitiveInput } from "../redaction.js";
import type { ComputerSurface } from "../surface/surface.js";
import type { CapabilityArtifact, RunResult } from "../types.js";
import { relative, resolve } from "node:path";
import { describeTarget, type AgentDecision } from "./decision.js";
import type { Planner, PlannerContext } from "./planner.js";

export interface DiscoveryOptions {
  runId: string;
  goal: string;
  targetUrl: string;
  inputs: Record<string, string>;
  maxSteps: number;
  timeoutMs: number;
  evidenceDirectory: string;
  waitForHuman: boolean;
}

export interface DiscoveryOutcome {
  result: RunResult;
  artifact?: CapabilityArtifact;
  outputs: Record<string, unknown>;
}

class DiscoveryDeadlineExceeded extends Error {}

export class DiscoveryRunner {
  constructor(
    private readonly surface: ComputerSurface,
    private readonly planner: Planner,
    private readonly recorder: ArtifactRecorder,
    private readonly policy: PolicyGuard,
    private readonly logger: RunLogger,
    private readonly controlManager: ControlManager
  ) {}

  async run(options: DiscoveryOptions): Promise<DiscoveryOutcome> {
    const runId = options.runId;
    const startedAt = Date.now();
    let deadline = startedAt + options.timeoutMs;
    const history: AgentDecision[] = [];
    const outputs: Record<string, unknown> = {};
    let previousDecisionFingerprint = "";
    let repeatedDecisionCount = 0;
    let consecutiveActionFailures = 0;
    let lastActionFailure: PlannerContext["lastActionFailure"];

    try {
      this.policy.assertTarget(options.targetUrl);
      await this.surface.start();
      await this.surface.navigate(options.targetUrl);
      await this.logger.write({
        runId,
        actor: "system",
        event: "discovery_started",
        message: "Started LLM-guided discovery on an allowlisted target.",
        details: {
          goal: options.goal,
          targetUrl: options.targetUrl,
          planner: this.planner.kind,
          model: this.planner.model,
          inputs: Object.fromEntries(
            Object.entries(options.inputs).map(([name, value]) => [
              name,
              scrubSensitiveInput(name, value, this.policy.config.sensitiveInputNames)
            ])
          )
        }
      });

      for (let index = 0; index < options.maxSteps; index += 1) {
        if (Date.now() >= deadline) {
          return this.escalate(runId, options, "Discovery reached its timeout.");
        }

        const observation = await this.withinDeadline(
          this.surface.observe(),
          deadline,
          "screen observation"
        );
        this.policy.assertTarget(observation.url);
        await this.logger.write({
          runId,
          actor: "automation",
          event: "screen_observed",
          message: `Observed ${observation.title}.`,
          details: {
            url: observation.url,
            title: observation.title,
            controlCount: observation.controls.length
          }
        });

        const decision = await this.withinDeadline(
          this.planner.decide({
            goal: options.goal,
            observation,
            history,
            inputs: options.inputs,
            lastActionFailure
          }),
          deadline,
          "planner decision"
        );

        const fingerprint = JSON.stringify({
          action: decision.action,
          target: decision.target,
          value: decision.value
        });
        repeatedDecisionCount = fingerprint === previousDecisionFingerprint
          ? repeatedDecisionCount + 1
          : 0;
        previousDecisionFingerprint = fingerprint;

        if (repeatedDecisionCount >= 2) {
          return this.escalate(runId, options, "The planner repeated the same action without progress.");
        }

        await this.logger.write({
          runId,
          actor: "model",
          event: "decision_made",
          message: decision.reason,
          details: {
            action: decision.action,
            target: describeTarget(decision.target),
            risk: decision.risk,
            value: decision.value === null ? null : "[PARAMETERIZED_OR_EPHEMERAL]",
            outputName: decision.output?.name
          }
        });

        const policyResult = this.policy.assessAction(
          decision.action,
          describeTarget(decision.target),
          decision.risk
        );
        if (decision.escalationReason) {
          const reason = decision.escalationReason;
          const handoffStartedAt = Date.now();
          const intervention = await this.controlManager.requestIntervention({
            runId,
            capabilityOrGoal: options.goal,
            reason,
            evidenceDirectory: options.evidenceDirectory,
            waitForHuman: options.waitForHuman
          });
          if (!options.waitForHuman) {
            return {
              result: {
                status: "intervention_required",
                runId,
                interventionId: intervention.id,
                reason,
                recoveries: []
              },
              outputs
            };
          }
          deadline += Date.now() - handoffStartedAt;
          // The model was stuck, so the operator may have changed the page.
          // Observe that same session again before asking for another decision.
          continue;
        }

        if (policyResult === "confirm") {
          const reason = "Policy requires human confirmation for this action.";
          const handoffStartedAt = Date.now();
          const intervention = await this.controlManager.requestIntervention({
            runId,
            capabilityOrGoal: options.goal,
            reason,
            evidenceDirectory: options.evidenceDirectory,
            waitForHuman: options.waitForHuman
          });
          if (!options.waitForHuman) {
            return {
              result: {
                status: "intervention_required",
                runId,
                interventionId: intervention.id,
                reason,
                recoveries: []
              },
              outputs
            };
          }
          deadline += Date.now() - handoffStartedAt;
          await this.logger.write({
            runId,
            actor: "system",
            event: "human_confirmation_received",
            message: "The operator approved the reviewed discovery action; automation will now execute it."
          });
        }

        if (decision.action === "complete") {
          this.recorder.record(decision);
          const artifact = this.recorder.build();
          const checkpoint = await this.withinDeadline(
            this.surface.verify(artifact.checkpoint),
            deadline,
            "completion checkpoint"
          );
          if (!checkpoint.ok) {
            consecutiveActionFailures += 1;
            lastActionFailure = {
              action: "complete",
              target: describeTarget(decision.checkpoint?.target ?? null),
              message: `Completion checkpoint failed: ${checkpoint.observed}`
            };
            await this.logger.write({
              runId,
              actor: "automation",
              event: "checkpoint_failed_replanning",
              message: "The completion checkpoint did not match the live UI. Re-observing before asking the model for a corrected checkpoint.",
              details: {
                checkpointKind: artifact.checkpoint.kind,
                observed: checkpoint.observed,
                attempt: consecutiveActionFailures
              }
            });
            if (consecutiveActionFailures >= 3) {
              return this.escalate(
                runId,
                options,
                `The model could not produce a verifiable completion checkpoint after ${consecutiveActionFailures} attempts.`
              );
            }
            continue;
          }

          await this.logger.write({
            runId,
            actor: "system",
            event: "discovery_completed",
            message: "Discovery reached and verified its checkpoint.",
            details: { outputNames: Object.keys(outputs), stepCount: artifact.steps.length }
          });
          return {
            result: { status: "success", runId, outputs, recoveries: [] },
            artifact,
            outputs
          };
        }

        try {
          let extractedValue: unknown;
          if (decision.action === "extract") {
            if (!decision.target || !decision.output) {
              throw new Error("Extraction decision is missing a target or output contract.");
            }
            extractedValue = await this.withinDeadline(
              this.surface.extract(
                decision.target,
                decision.output.source,
                decision.output.attribute
              ),
              deadline,
              "extract action"
            );
            outputs[decision.output.name] = extractedValue;
          } else {
            if (decision.action === "navigate") {
              if (!decision.value) {
                throw new Error("Navigate decision is missing a target URL.");
              }
              this.policy.assertTarget(decision.value);
            }
            await this.withinDeadline(
              this.surface.act(decision.action, decision.target, decision.value, decision.waitMs),
              deadline,
              `${decision.action} action`
            );
          }
        } catch (error) {
          if (error instanceof PolicyViolation || error instanceof DiscoveryDeadlineExceeded) {
            throw error;
          }
          consecutiveActionFailures += 1;
          const actionError = error instanceof Error ? error.message : String(error);
          lastActionFailure = {
            action: decision.action,
            target: describeTarget(decision.target),
            message: actionError.slice(0, 500)
          };
          await this.logger.write({
            runId,
            actor: "automation",
            event: "action_failed_replanning",
            message: `The ${decision.action} action did not match the current UI. Re-observing before another attempt.`,
            details: {
              action: decision.action,
              target: describeTarget(decision.target),
              attempt: consecutiveActionFailures,
              error: actionError
            }
          });
          if (consecutiveActionFailures >= 3) {
            throw new Error(`Discovery could not recover from ${consecutiveActionFailures} action failures: ${actionError}`);
          }
          continue;
        }

        consecutiveActionFailures = 0;
        lastActionFailure = undefined;
        this.recorder.record(decision);
        history.push(decision);
        await this.logger.write({
          runId,
          actor: "automation",
          event: "action_completed",
          message: `Completed ${decision.action}.`,
          details: {
            action: decision.action,
            outputName: decision.output?.name,
            extracted: decision.output ? true : undefined
          }
        });
      }

      return this.escalate(runId, options, `Discovery reached the ${options.maxSteps}-step limit.`);
    } catch (error) {
      if (error instanceof DiscoveryDeadlineExceeded) {
        return this.escalate(runId, options, error.message);
      }
      const message = error instanceof Error ? error.message : String(error);
      const code = error instanceof PolicyViolation ? error.code : "discovery_error";
      const screenshotFile = resolve(options.evidenceDirectory, `${runId}-failure.png`);
      const snapshotFile = resolve(options.evidenceDirectory, `${runId}-failure.html`);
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
        event: "discovery_failed",
        message,
        details: { code, evidence }
      });
      return {
        result: {
          status: "failure",
          runId,
          error: {
            code,
            message,
            ...(Object.keys(evidence).length > 0 ? { evidence } : {})
          },
          recoveries: []
        },
        outputs
      };
    }
  }

  private async withinDeadline<T>(
    operation: Promise<T>,
    deadline: number,
    phase: string
  ): Promise<T> {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new DiscoveryDeadlineExceeded(`Discovery timed out before ${phase}.`);
    }

    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timeoutHandle = setTimeout(() => {
        reject(new DiscoveryDeadlineExceeded(`Discovery timed out during ${phase}.`));
      }, remainingMs);
    });

    try {
      return await Promise.race([operation, timeout]);
    } finally {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
    }
  }

  private async escalate(
    runId: string,
    options: DiscoveryOptions,
    reason: string
  ): Promise<DiscoveryOutcome> {
    const intervention = await this.controlManager.requestIntervention({
      runId,
      capabilityOrGoal: options.goal,
      reason,
      evidenceDirectory: options.evidenceDirectory,
      waitForHuman: options.waitForHuman
    });
    return {
      result: {
        status: "intervention_required",
        runId,
        interventionId: intervention.id,
        reason,
        recoveries: []
      },
      outputs: {}
    };
  }
}
