# Computer-use capability runner

This project is a small end-to-end slice of a computer-use system for legacy business software. An LLM explores a real browser UI once, the successful run becomes a typed capability artifact, and production-style replay runs the artifact without asking the model what to do.

The target is a local, synthetic member-servicing console. It intentionally looks like an older server-rendered application: nested tables, no test IDs, full-page form posts, runtime outcome screens, a slow-host state, and an unexpected dialog. No real customer records or credentials are used.

## What is implemented

- A goal-driven observe -> decide -> act loop using strict structured decisions through OpenAI, or JSON mode with local validation through Groq.
- Accessibility-first observations and accessible locator bundles, with relational targeting for dynamic table values.
- A versioned, action-aware JSON capability contract with typed inputs and outputs, ordered steps, policy, bounded runtime rules, and a verifiable final checkpoint.
- LLM-free deterministic replay with distinct `success`, `business_outcome`, `failure`, and `intervention_required` results.
- Explicit handling for not found, required input, slow load, a known dialog, permission denial, and application errors.
- An allowlist for HTTP(S) origins, paths, and action types, plus conservative handling of irreversible actions, dangerous target phrases, URL credentials, and redirect escapes.
- JSONL run logs, failure screenshots, HTML snapshots, and redaction before log persistence.
- Context-aware privacy controls: exact sensitive invocation values are removed from logs and replaced with templates throughout the recorded artifact.
- A real control-transfer seam: risky actions, failed checkpoints, and unrecoverable runtime states can pause on the same live Playwright page, let an operator act, and recheck the blocked condition before automation continues.
- Twenty-six focused unit tests for malformed artifacts, policy boundaries, Groq response normalization, extraction-field cleanup, guarded discovery ordering, deadlines, action and checkpoint replanning, contextual redaction, replay contracts, reusable recovery budgets, approval, validated operator commands, and same-session human recovery.
- A separate real-Chromium integration test that performs discovery in one browser session and deterministic replay in a fresh session.

## Architecture at a glance

```mermaid
flowchart TD
    Goal["Goal + target + inputs"] --> Discovery["LLM discovery runner"]
    Discovery --> Surface["ComputerSurface adapter"]
    Surface --> Legacy["Legacy demo UI"]
    Discovery --> Artifact["Versioned capability JSON"]
    Artifact --> Replay["Deterministic replay runner"]
    Replay --> Surface
    Discovery --> Handoff["Control manager + operator console"]
    Replay --> Handoff
```

`ComputerSurface` is the important seam. The discovery runner, recorder, replay engine, policy layer, and handoff manager do not depend on raw browser selectors. `BrowserSurface` supplies browser-specific observation and action behavior today; another adapter can supply accessibility APIs or OS automation for a desktop surface later.

## Setup

Requirements:

- Node.js 20 or newer
- npm
- An OpenAI or Groq API key only for genuine hosted-LLM discovery

Install the project and Chromium:

```bash
npm install
npx playwright install chromium
```

For OpenAI, set `OPENAI_API_KEY` in your shell before a live run. `.env.example` documents the available variables if you use your normal environment loader:

```bash
export OPENAI_API_KEY="your-key"
export OPENAI_MODEL="gpt-5.6-luna"
```

The OpenAI model defaults to `gpt-5.6-luna` because each turn is a small, well-defined UI decision. That integration uses the Responses API with strict Zod structured output and `store: false`. The model can be changed with `OPENAI_MODEL` without changing the artifact or replay engine.

### Free hosted option

Groq's Free tier can produce genuine hosted-LLM evidence without adding a payment method. Create a Groq API key, then export it:

```bash
export GROQ_API_KEY="your-groq-key"
npm run demo:free
```

This uses `openai/gpt-oss-20b` with JSON Object mode, local schema validation, vocabulary normalization, bounded correction retries, and narrow UI-state preconditions for the read-only lookup. A rejected decision is returned to Groq with a specific correction; the code does not replace it with a fixture action. Those checks prevent blank submission, repeated actions, invented table labels, browser-title checkpoints, multi-element text combinations, and changing output values from entering the reusable checkpoint while keeping Groq in the decision loop. The artifact provenance records `planner: "groq"` and the exact model, so the evidence is transparent. Change it with `GROQ_MODEL` only if the replacement supports JSON output.

## Demo path: genuine discovery, then deterministic replay

The shortest complete demonstration starts the local app, runs a genuine model-planned discovery, writes the artifact, then replays and validates success, not-found, slow-recovery, and permission-denied scenarios. A new run is first written under `evidence/attempts/`; the last successful submission evidence is replaced only after discovery and all four replays pass. Failed attempts therefore remain available for debugging without deleting known-good evidence. Use either the free Groq path or OpenAI:

```bash
npm run demo:free
# or
npm run demo:live
```

Expected files:

```text
evidence/
  capability.lookup-savings-balance.json
  demo-summary.json
  discovery-run.jsonl
  discovery-result.json
  replay-success.jsonl
  replay-success-result.json
  replay-not-found.jsonl
  replay-not-found-result.json
  replay-recovery.jsonl
  replay-recovery-result.json
  replay-failure.jsonl
  replay-failure-result.json
  failures/
```

For a reviewer who does not have model access, the same browser flow can be exercised with a transparent fixture planner:

```bash
npm run demo:offline
```

That command is useful for setup checks, but it does not pretend to satisfy the assignment's genuine-LLM evidence requirement. The artifact provenance and discovery log say `fixture` clearly.

## Exact two-command path

To inspect discovery and replay separately, start the local application in terminal 1:

```bash
npm run app
```

In terminal 2, run discovery:

```bash
npm run discover -- \
  --planner groq \
  --goal "Look up member {{memberId}} and return their current savings balance." \
  --target http://127.0.0.1:4173 \
  --input memberId=1001 \
  --artifact evidence/capability.lookup-savings-balance.json \
  --log evidence/discovery-run.jsonl
```

Then replay the saved capability without an LLM:

```bash
npm run replay -- \
  --artifact evidence/capability.lookup-savings-balance.json \
  --input memberId=1001 \
  --log evidence/replay-run.jsonl
```

Try the error taxonomy with different synthetic inputs:

```bash
# Expected business outcome: member_not_found
npm run replay -- --input memberId=4040

# Recoverable condition: slow host, then success
npm run replay -- --input memberId=7000

# Hard failure: permission_denied, with screenshot and HTML evidence
npm run replay -- --input memberId=9000

# Recoverable condition: known Daily notice dialog, then success
npm run replay -- --input memberId=1002
```

## Human handoff

Run the handoff demonstration:

```bash
npm run handoff -- --headless true
```

Open the printed operator-console URL. The console shows the paused session screenshot and intervention context. It can click or fill accessible targets on the same Playwright `Page` used by automation, record the human actions, and signal resume. Using `--headless false` also lets the operator watch the live browser window.

Normal discovery and replay can opt into waiting for that console:

```bash
npm run discover -- --planner groq --input memberId=1001 --handoff interactive
npm run replay -- --input memberId=1001 --handoff interactive
```

Without `--handoff interactive`, a blocked run returns an `intervention_required` result instead of waiting forever in unattended execution.

## Tests and schema

```bash
npm test
npm run check
npm run schema
npm run test:e2e
npm run evidence:check
```

The code-level schema is in `src/artifact/schema.ts`; the generated reviewer-friendly JSON Schema is `schema/capability.schema.json`. Keeping one source of truth prevents the runtime validator and published schema from drifting apart. `npm run test:e2e` requires the Chromium installation from setup and catches browser-only errors such as confusing the document title with visible page text. Run `npm run evidence:check` after a genuine demo: it correlates artifact, summary, results, and JSONL run IDs; verifies model decisions and LLM-free replay markers; checks typed outputs and scenario events; validates portable failure files; and rejects secrets or malformed logs.

## Result contract

Replay returns one of four shapes:

- `success`: declared outputs plus any recoveries used.
- `business_outcome`: a known domain outcome such as `member_not_found`; this is not treated as a crash.
- `failure`: a code, message, step, expected state, observed state, and richer evidence paths when available.
- `intervention_required`: an intervention identifier, reason, and blocked step when unattended policy cannot safely continue.

The model is not imported or called by `ReplayRunner`. Input templates are resolved locally, locator fallbacks are tried in a fixed order, runtime rules run in a fixed order, and the final checkpoint must pass.

## Safety notes

- The runtime policy is the authority even if an artifact requests broader access, and its configuration is validated before use.
- Exact root paths and narrow path prefixes are allowlisted; an arbitrary same-origin admin route is still blocked.
- Irreversible actions need human confirmation, and dangerous target phrases are blocked outright in this demo policy.
- Invocation values are replaced by templates such as `{{memberId}}` in action values, descriptions, checkpoints, and locator text before the artifact is serialized.
- The logger also removes exact sensitive values for the current invocation and common OpenAI, Groq, GitHub, Slack, bearer-token, account, card, SSN, and email patterns.
- Raw screen text is sent to the planner in memory but is not copied into logs. The OpenAI integration explicitly uses `store: false`.
- Logs store output names, not financial values. Demo result files contain only synthetic outputs so a reviewer can verify replay; a production evidence policy should omit or encrypt returned values.
- Failure screenshots and snapshots can contain what was on screen. The demo contains synthetic records. A production evidence store needs encryption, tenant isolation, strict access controls, and a short retention policy.
- Secrets belong in environment variables and `.env` is ignored by git.

## Repository guide

```text
config/policy.json                 Runtime allowlist and risk policy
schema/capability.schema.json      Generated artifact JSON Schema
src/agent/                         Planner contract and discovery loop
src/artifact/                      Runtime schema and artifact recorder
src/handoff/                       Control manager and operator console
src/legacy-app/                    Synthetic legacy member console
src/replay/                        Deterministic execution and error taxonomy
src/surface/                       Surface abstraction and Playwright adapter
tests/core.test.ts                 Focused contract and behavior tests
tests/browser.e2e.ts               Real-browser discovery and replay test
REPORT.md                          Design decisions, trade-offs, and cuts
evidence/                          Generated artifacts, logs, and failure signals
```

## Submission reminder

Before submitting, run `npm run verify`, then run `npm run demo:free` or `npm run demo:live`, followed by `npm run evidence:check`. Inspect the checked-in evidence, confirm `git status` contains no secret or `.env` file, optionally record the brief visible-browser demo, push the repository publicly, and send only the repository URL to `assignments@interface.ai`. Do not email a zip file.
