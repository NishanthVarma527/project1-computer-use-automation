import type { AgentTarget } from "../agent/decision.js";
import type {
  ActionKind,
  LocatorBundle,
  LocatorSpec,
  SurfaceObservation
} from "../types.js";

export interface ActionResult {
  locator?: LocatorBundle;
  extractedValue?: unknown;
}

export interface ComputerSurface {
  readonly kind: "web" | "legacy_web" | "desktop";
  start(): Promise<void>;
  close(): Promise<void>;
  currentUrl(): string;
  navigate(url: string): Promise<void>;
  observe(): Promise<SurfaceObservation>;
  act(
    action: ActionKind,
    target: AgentTarget | null,
    value: string | null,
    waitMs: number | null
  ): Promise<ActionResult>;
  extract(target: AgentTarget, source: "text" | "value" | "attribute", attribute: string | null): Promise<unknown>;
  locatorBundleFor(target: AgentTarget): LocatorBundle;
  isVisible(locator: LocatorSpec, timeoutMs?: number): Promise<boolean>;
  read(locator: LocatorSpec): Promise<string>;
  click(locator: LocatorSpec): Promise<void>;
  fill(locator: LocatorSpec, value: string): Promise<void>;
  clickBundle(bundle: LocatorBundle): Promise<void>;
  fillBundle(bundle: LocatorBundle, value: string): Promise<void>;
  extractBundle(
    bundle: LocatorBundle,
    source: "text" | "value" | "attribute",
    attribute?: string
  ): Promise<unknown>;
  wait(waitMs: number): Promise<void>;
  verify(expectation: {
    kind: "url_contains" | "text_visible" | "element_visible" | "none";
    value?: string;
    target?: LocatorBundle;
    timeoutMs: number;
  }): Promise<{ ok: boolean; observed: string }>;
  saveScreenshot(path: string): Promise<void>;
  saveSnapshot(path: string): Promise<void>;
}
