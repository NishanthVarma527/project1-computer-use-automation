import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { chromium, type Browser, type Locator, type Page } from "playwright";
import type { AgentTarget } from "../agent/decision.js";
import type {
  ActionKind,
  LocatorBundle,
  LocatorSpec,
  SurfaceObservation
} from "../types.js";
import type { ActionResult, ComputerSurface } from "./surface.js";

function escapeForCssText(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

function cleanText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export class BrowserSurface implements ComputerSurface {
  readonly kind = "legacy_web" as const;
  private browser?: Browser;
  private page?: Page;

  constructor(
    private readonly headless: boolean,
    private readonly navigationRules?: {
      allowedOrigins: string[];
      allowedExactPaths: string[];
      allowedPathPrefixes: string[];
    }
  ) {}

  async start(): Promise<void> {
    this.browser = await chromium.launch({ headless: this.headless });
    const context = await this.browser.newContext({
      viewport: { width: 1280, height: 900 },
      locale: "en-US"
    });
    if (this.navigationRules) {
      await context.route("**/*", async (route) => {
        const request = route.request();
        const requestUrl = new URL(request.url());
        if (!["http:", "https:"].includes(requestUrl.protocol)) {
          if (request.resourceType() === "document") {
            await route.abort("blockedbyclient");
          } else {
            await route.continue();
          }
          return;
        }
        if (requestUrl.username || requestUrl.password) {
          await route.abort("blockedbyclient");
          return;
        }
        const originAllowed = this.navigationRules!.allowedOrigins.includes(requestUrl.origin);
        if (!originAllowed) {
          await route.abort("blockedbyclient");
          return;
        }

        if (request.resourceType() !== "document") {
          await route.continue();
          return;
        }

        const pathAllowed = this.navigationRules!.allowedExactPaths.includes(requestUrl.pathname)
          || this.navigationRules!.allowedPathPrefixes.some((prefix) => requestUrl.pathname.startsWith(prefix));
        if (!pathAllowed) {
          await route.abort("blockedbyclient");
          return;
        }
        await route.continue();
      });
    }
    this.page = await context.newPage();
    this.page.setDefaultTimeout(6_000);
  }

  async close(): Promise<void> {
    await this.browser?.close();
  }

  currentUrl(): string {
    return this.getPage().url();
  }

  async navigate(url: string): Promise<void> {
    await this.getPage().goto(url, { waitUntil: "domcontentloaded" });
  }

  async observe(): Promise<SurfaceObservation> {
    const page = this.getPage();
    const body = page.locator("body");
    const accessibilityTree = await body.ariaSnapshot({ timeout: 5_000 }).catch(() => "Unavailable");
    const visibleText = cleanText(await body.innerText()).slice(0, 10_000);
    const textFragments = await page
      .locator("h1, h2, h3, [role='status'], [role='alert'], button, a, label, th, td, p")
      .evaluateAll((elements) => elements
        .filter((element) => {
          const htmlElement = element as HTMLElement;
          const style = window.getComputedStyle(htmlElement);
          return style.visibility !== "hidden" && style.display !== "none";
        })
        .map((element) => (element as HTMLElement).innerText.replace(/\s+/g, " ").trim())
        .filter((text) => text.length > 0)
        .slice(0, 120));
    const controls = await page.locator("button, a, input, select, textarea, [role]").evaluateAll((elements) =>
      elements
        .filter((element) => {
          const htmlElement = element as HTMLElement;
          const style = window.getComputedStyle(htmlElement);
          return style.visibility !== "hidden" && style.display !== "none";
        })
        .map((element) => {
          const htmlElement = element as HTMLElement;
          const input = element as HTMLInputElement;
          const labelledBy = htmlElement.getAttribute("aria-label") ?? "";
          const label = input.labels?.[0]?.textContent?.trim() ?? undefined;
          const tag = htmlElement.tagName.toLowerCase();
          const inferredRole = htmlElement.getAttribute("role")
            ?? (tag === "button" ? "button" : tag === "a" ? "link" : tag === "input" ? "textbox" : tag);
          return {
            role: inferredRole,
            name: labelledBy || label || htmlElement.textContent?.trim() || input.value || "",
            label,
            placeholder: input.placeholder || undefined
          };
        })
        .slice(0, 80)
    );
    const tableRows = await page.locator("table tr").evaluateAll((rows) =>
      rows
        .map((row) => {
          const cells = Array.from(row.querySelectorAll("th, td"))
            .map((cell) => cell.textContent?.replace(/\s+/g, " ").trim() ?? "")
            .filter(Boolean);
          return {
            label: cells[0] ?? "",
            value: cells.slice(1).join(" | ")
          };
        })
        .filter((row) => row.label.length > 0)
        .slice(0, 40)
    );

    return {
      url: page.url(),
      title: await page.title(),
      accessibilityTree: accessibilityTree.slice(0, 16_000),
      visibleText,
      textFragments,
      controls,
      tableRows
    };
  }

  async act(
    action: ActionKind,
    target: AgentTarget | null,
    value: string | null,
    waitMs: number | null
  ): Promise<ActionResult> {
    if (action === "wait") {
      await this.wait(waitMs ?? 750);
      return {};
    }

    if (action === "navigate") {
      if (!value) {
        throw new Error("Navigate action is missing a URL.");
      }
      await this.navigate(value);
      return {};
    }

    if (!target) {
      throw new Error(`${action} action is missing a target.`);
    }

    const bundle = this.locatorBundleFor(target);

    if (action === "click") {
      const locator = await this.resolveBundle(bundle, 6_000);
      await locator.click();
      await this.getPage().waitForLoadState("domcontentloaded").catch(() => undefined);
      return { locator: bundle };
    }

    if (action === "fill") {
      if (value === null) {
        throw new Error("Fill action is missing a value.");
      }
      const locator = await this.resolveBundle(bundle, 6_000);
      await locator.fill(value);
      return { locator: bundle };
    }

    if (action === "extract") {
      // The saved CSS bundle is more reliable for legacy table rows because
      // Chromium may expose the row header as a rowheader instead of a cell.
      const extractionLocator = await this.resolveBundle(bundle, 6_000);
      const extractedValue = cleanText(await extractionLocator.innerText());
      return { locator: bundle, extractedValue };
    }

    return { locator: bundle };
  }

  async extract(
    target: AgentTarget,
    source: "text" | "value" | "attribute",
    attribute: string | null
  ): Promise<unknown> {
    const bundle = this.locatorBundleFor(target);
    const locator = await this.resolveBundle(bundle, 6_000);
    if (source === "value") {
      return locator.inputValue();
    }
    if (source === "attribute") {
      if (!attribute) {
        throw new Error("Attribute extraction is missing the attribute name.");
      }
      return locator.getAttribute(attribute);
    }
    return cleanText(await locator.innerText());
  }

  locatorBundleFor(target: AgentTarget): LocatorBundle {
    if (target.relation === "following_cell") {
      const rowLabels = [target.text, target.label, target.name]
        .filter((rowLabel): rowLabel is string => Boolean(rowLabel?.trim()))
        .filter((rowLabel, index, labels) => labels.indexOf(rowLabel) === index);
      if (rowLabels.length === 0) {
        throw new Error("A following-cell target needs a row label.");
      }
      const candidates = rowLabels.flatMap((rowLabel) => {
        const safeLabel = escapeForCssText(rowLabel);
        return [
          {
            kind: "css" as const,
            value: `table[aria-label="Member profile"] tr:has-text("${safeLabel}") td:last-child`
          },
          {
            kind: "css" as const,
            value: `tr:has-text("${safeLabel}") td:last-child`
          }
        ];
      });
      return {
        preferred: candidates[0]!,
        fallbacks: candidates.slice(1),
        rationale: "Anchors to the stable row label instead of the changing account value."
      };
    }

    const candidates: LocatorSpec[] = [];
    if (target.role && target.name) {
      candidates.push({ kind: "role", role: target.role, value: target.name, exact: true });
    }
    if (target.label) {
      candidates.push({ kind: "label", value: target.label, exact: true });
    }
    if (target.placeholder) {
      candidates.push({ kind: "placeholder", value: target.placeholder, exact: true });
    }
    if (target.text) {
      candidates.push({ kind: "text", value: target.text, exact: true });
    }
    if (candidates.length === 0) {
      throw new Error("The target does not contain a usable accessible locator.");
    }

    return {
      preferred: candidates[0]!,
      fallbacks: candidates.slice(1),
      rationale: "Prefers an accessible role/name or label, with human-readable fallbacks."
    };
  }

  async isVisible(spec: LocatorSpec, timeoutMs = 250): Promise<boolean> {
    return this.locatorForSpec(spec).first().isVisible({ timeout: timeoutMs }).catch(() => false);
  }

  async read(spec: LocatorSpec): Promise<string> {
    const locator = this.locatorForSpec(spec).first();
    return cleanText(await locator.innerText());
  }

  async click(spec: LocatorSpec): Promise<void> {
    await this.locatorForSpec(spec).first().click();
  }

  async fill(spec: LocatorSpec, value: string): Promise<void> {
    await this.locatorForSpec(spec).first().fill(value);
  }

  async clickBundle(bundle: LocatorBundle): Promise<void> {
    const locator = await this.resolveBundle(bundle, 2_000);
    await locator.click();
    await this.getPage().waitForLoadState("domcontentloaded").catch(() => undefined);
  }

  async fillBundle(bundle: LocatorBundle, value: string): Promise<void> {
    const locator = await this.resolveBundle(bundle, 2_000);
    await locator.fill(value);
  }

  async extractBundle(
    bundle: LocatorBundle,
    source: "text" | "value" | "attribute",
    attribute?: string
  ): Promise<unknown> {
    const locator = await this.resolveBundle(bundle, 2_000);
    if (source === "value") {
      return locator.inputValue();
    }
    if (source === "attribute") {
      if (!attribute) {
        throw new Error("Attribute extraction is missing the attribute name.");
      }
      return locator.getAttribute(attribute);
    }
    return cleanText(await locator.innerText());
  }

  async wait(waitMs: number): Promise<void> {
    await this.getPage().waitForTimeout(waitMs);
  }

  async verify(expectation: {
    kind: "url_contains" | "text_visible" | "element_visible" | "none";
    value?: string;
    target?: LocatorBundle;
    timeoutMs: number;
  }): Promise<{ ok: boolean; observed: string }> {
    if (expectation.kind === "none") {
      return { ok: true, observed: "No checkpoint was required." };
    }

    if (expectation.kind === "url_contains") {
      const url = this.currentUrl();
      return {
        ok: expectation.value ? url.includes(expectation.value) : false,
        observed: url
      };
    }

    if (expectation.kind === "text_visible") {
      const text = expectation.value ?? "";
      const visible = await this.getPage().getByText(text, { exact: false }).first()
        .isVisible({ timeout: expectation.timeoutMs })
        .catch(() => false);
      return { ok: visible, observed: visible ? `Visible text: ${text}` : `Text not visible: ${text}` };
    }

    if (!expectation.target) {
      return { ok: false, observed: "Element checkpoint did not include a target." };
    }
    const matched = await this.resolveBundle(expectation.target, expectation.timeoutMs).catch(() => undefined);
    return {
      ok: Boolean(matched),
      observed: matched ? "Checkpoint element is visible." : "Checkpoint element was not visible."
    };
  }

  async saveScreenshot(path: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    await this.getPage().screenshot({ path, fullPage: true });
  }

  async saveSnapshot(path: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, await this.getPage().content(), "utf8");
  }

  async locatorFromBundle(bundle: LocatorBundle, timeoutMs = 2_000): Promise<Locator> {
    return this.resolveBundle(bundle, timeoutMs);
  }

  private getPage(): Page {
    if (!this.page) {
      throw new Error("Browser surface has not been started.");
    }
    return this.page;
  }

  private locatorForSpec(spec: LocatorSpec): Locator {
    const page = this.getPage();
    if (spec.kind === "role") {
      return page.getByRole(spec.role as "button", { name: spec.value, exact: spec.exact });
    }
    if (spec.kind === "label") {
      return page.getByLabel(spec.value, { exact: spec.exact });
    }
    if (spec.kind === "placeholder") {
      return page.getByPlaceholder(spec.value, { exact: spec.exact });
    }
    if (spec.kind === "text") {
      return page.getByText(spec.value, { exact: spec.exact });
    }
    return page.locator(spec.value);
  }

  private async resolveBundle(bundle: LocatorBundle, timeoutMs: number): Promise<Locator> {
    const candidates = [bundle.preferred, ...bundle.fallbacks];
    for (const candidate of candidates) {
      const locator = this.locatorForSpec(candidate).first();
      const visible = await locator.isVisible({ timeout: timeoutMs }).catch(() => false);
      if (visible) {
        return locator;
      }
    }
    throw new Error(`No locator matched. Tried: ${candidates.map((item) => item.kind).join(", ")}`);
  }
}
