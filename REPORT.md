# Design report

## Architecture

I kept the implementation in one Node.js process because the important problem is the boundary between model-guided discovery and deterministic replay, not service plumbing. The CLI composes six focused pieces: `Planner`, `ComputerSurface`, `ArtifactRecorder`, `ReplayRunner`, `PolicyGuard`, and `ControlManager`. The synthetic Northstar application is a separate HTTP surface but starts in the same process for the one-command demo.

Discovery observes accessibility state, visible controls, stable text fragments, and legacy table rows, then asks OpenAI or Groq for one small action. Groq responses go through vocabulary normalization, schema validation, and narrow UI-state checks. Invalid decisions are explained back to Groq for a bounded retry; the code never silently substitutes a fixture action. Only actions that actually execute are recorded, and discovery must verify a stable visible-text checkpoint before returning an artifact. If a proposed completion checkpoint still fails on the live page, the runner re-observes and asks for a corrected checkpoint instead of immediately closing the session. Max steps, repeated-action detection, and a real deadline stop open-ended runs.

Replay has no planner dependency. It validates the saved capability and invocation inputs, resolves templates locally, tries recorded locators in order, handles reviewed runtime rules, extracts typed outputs, and verifies the final checkpoint. `ComputerSurface` keeps browser mechanics out of the recorder, replay engine, policy layer, and handoff state machine.

## Artifact schema

The artifact is an agent-callable contract rather than a macro. It carries independent schema and capability versions, human-readable identity, vendor/product/surface/tenant metadata, typed inputs and outputs, policy constraints, ordered steps, runtime rules, a final checkpoint, and discovery provenance. Zod is the runtime source of truth and generates the checked-in JSON Schema.

Steps are an action-aware discriminated union. A fill requires a locator and value template; a click requires a locator; a wait requires a positive duration; an extraction requires a target and extraction contract; and navigation requires a URL template. Completion is represented by the final checkpoint, not a no-op step. Locator bundles contain a preferred locator, ordered fallbacks, an optional frame locator, and a rationale. The schema rejects duplicate step IDs, duplicate contract names, undeclared templates, invalid recovery shapes, output type mismatches, and declared outputs that are not produced exactly once.

Inputs become templates such as `{{memberId}}`, so the discovery value is absent from the artifact. Dynamic output values are never saved into locators or checkpoints. Runtime rules remain beside the flow because signals are product-specific: Northstar's no-match message is a business outcome, a slow-host screen is recoverable, and a permission screen is a hard failure.

## Determinism & error handling

Replay never calls an LLM. It validates required, typed, and unexpected inputs; substitutes templates locally; executes the saved action sequence; and tries locator fallbacks in a fixed order. Runtime rules run before and after each step. Every recovery has a reviewed signal, action, and attempt limit, and recovery counters reset for every invocation so one run cannot consume the next run's budget.

The result is discriminated into `success`, `business_outcome`, `failure`, or `intervention_required`. Success is returned only after the final checkpoint passes and every declared output exists with the correct runtime type. A no-match result is a caller-visible business outcome, not a crash. Known dialogs and transient loading states have bounded recovery. Hard failures and unexpected execution errors include the active step, expected condition, observed error, and screenshot/HTML evidence when the surface is available.

The demo covers success (`1001`), not found (`4040`), slow recovery (`7000`), a known dialog (`1002`), and permission denial (`9000`). New evidence is staged and published only when genuine discovery and all four required replay scenarios pass. The verifier correlates artifact, result, summary, and JSONL run IDs; checks model decisions and LLM-free replay markers; validates typed outputs and scenario events; rejects secrets and malformed logs; and confirms portable, non-empty failure evidence.

The unit suite covers contracts and edge cases quickly. A separate Chromium test performs discovery and then replays the artifact in a fresh browser, proving that replay succeeds because of the artifact rather than leftover discovery state.

## Heterogeneity & multi-tenant

`ComputerSurface` separates perception/action from the recorded flow. A stronger legacy-web adapter could add frames, OCR, or image matching while returning the same observation and locator types. A desktop adapter could map roles and accessible names to Windows UI Automation or macOS Accessibility, using image or coordinate fallbacks only when accessibility data is unavailable. Replay, policy, results, and handoff would not need to change.

For tenant reuse, I would store a base artifact by vendor product and major version, then apply small version and tenant override patches for routes, frame paths, branding aliases, or individual locators. The existing vendor, product, surface, and `tenantProfile` fields support that model. At session start, the adapter would fingerprint version and stable landmarks. A close match could run a read-only canary; a mismatch would stop or route to discovery rather than guessing. Fallback usage, checkpoint latency, and outcome rates would surface drift.

## Escalation & handoff

Discovery escalates on a deadline, max steps, repeated no-progress decisions, unsafe ambiguity, or an irreversible action requiring approval. Interactive replay escalates for risky steps, failed checkpoints, exhausted recovery, and hard runtime conditions. The request includes goal or capability, run ID, step, reason, current URL, timestamp, and screenshot.

`ControlManager` explicitly tracks `automation`, `human`, or `unassigned`. Interactive mode pauses the runner while retaining the same `ComputerSurface` and Playwright page. The local operator console validates manual click/fill/note commands, sends them to that same page, records human actions without fill values, and signals resume. Replay rechecks the original blocked condition and continues only when it is resolved. For a policy approval, resume authorizes automation to execute the reviewed action. Unattended runs return `intervention_required` instead of waiting forever.

The console is deliberately minimal, not production co-browsing. Production work would add SSO, named operator identity, exclusive leases, reconnect handling, live streaming, audited approval reasons, and a queue. The real control-transfer seam does not depend on those additions.

## Safety

The runtime policy is authoritative even if an artifact asks for broader access. It validates configuration, restricts HTTP(S) origins and routes, rejects credentials embedded in URLs, blocks non-HTTP document navigation, limits action types, blocks dangerous target phrases, and requires confirmation for irreversible actions. The browser also intercepts navigation so a click or redirect cannot quietly escape the allowlist.

Secrets come from environment variables; `.env` and failed attempts are ignored by git. Sensitive invocation values become templates in the artifact and contextual redaction values in logs. Structured keys, OpenAI/Groq/GitHub/Slack-style tokens, bearer tokens, SSNs, account/card patterns, and email addresses are redacted. Logs store output names rather than financial values. OpenAI requests use `store: false`.

Screenshots and HTML snapshots are the remaining sharp edge because they can contain screen data. This demo uses synthetic records. Production evidence would require encrypted tenant-scoped storage, access logging, short retention, and masking before upload.

## Cuts

I did not build distributed workers, a capability database, desktop automation, tenant administration, or a polished co-browsing console. Those would add breadth without improving this vertical slice. Automated artifact approval and tenant overrides remain design-only, although provenance and approval state are already represented.

With more time I would add immutable catalog versions, signed approvals, canary history, locator reliability metrics, tenant override patches, and then a Windows UI Automation adapter. The fixture planner remains only for model-free reviewer setup and is clearly marked; submission evidence must come from Groq or OpenAI.
