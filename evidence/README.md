# Evidence directory

Run `npm run demo:free` (Groq Free tier) or `npm run demo:live` (OpenAI) to populate this directory with the submission evidence:

- one genuine hosted-LLM discovery log from Groq or OpenAI,
- its typed capability artifact,
- a successful deterministic replay,
- a `member_not_found` business outcome,
- a recovered slow-host replay, and
- a permission-denied hard failure with screenshot and HTML snapshot.

`npm run demo:offline` produces the same files with `planner: "fixture"`. That mode is useful for local setup and CI, but it is deliberately not presented as genuine LLM evidence.

`capability.example.fixture.json` is checked in so the artifact can be reviewed before any run. Its provenance explicitly says it is not live evidence; either genuine demo command writes the actual submission artifact to `capability.lookup-savings-balance.json`.

Each demo first writes to an ignored `evidence/attempts/` directory. It validates discovery and all four required replay outcomes before replacing the published artifact, logs, result files, and referenced failure captures. A failed attempt therefore does not destroy the last successful evidence. After a genuine run, `npm run evidence:check` independently correlates artifact, summary, results, and JSONL run IDs; confirms model decisions and LLM-free replay events; validates outputs and recoveries; inspects portable failure files; and rejects malformed logs, stale captures, secrets, or leaked synthetic input values.

All application records are synthetic. Do not copy production screenshots or page snapshots into this repository.
