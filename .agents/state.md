# State — ollama-cache-pi

## Goal
`omp-ollama-cache`: an omp/pi extension that maximizes ollama's prefix-cache hit
rate by keeping outgoing prompt bytes stable, registers the local ollama models
under omp's built-in `ollama-cloud` provider with human names, and reports usage
via `/ollama-usage`.

## Current (v0.6.0, verified 2026-11-27)

Layout mirrors the mistral-vibe trio: `extensions/ollama-cache.ts` (single file,
self-contained), `test/plugin.test.ts`, `LICENSE`, `README.md`, `package.json`
(`files: ["extensions"]`, `omp.extensions`/`pi.extensions` →
`./extensions/ollama-cache.ts`, `engines.node >=22`).

Behaviour:
- `before_provider_request` strips fence-aware volatile `<system-reminder>`
  blocks (date / `current working directory` / `cwd:`) from system text and the
  leading user turn, drops volatile whole lines in system text, trims system
  text, sorts `tools` by name, and re-attaches the stripped bytes once as a
  trailing `<environment>` item (skipped when an identical one already exists).
- Append-only assert: prefix = `JSON.stringify` per item joined with `\u0000`
  (no enclosing array), compared with the previous request; a non-append logs
  `prefix changed without an append (<kind>) at byte N` and increments
  `stats.drift`.
- `/api/tags` + `/api/show` probed 5-min-cached, 6 at a time; rows registered
  under `ollama-cloud` with `fetchDynamicModels`, mirrored to
  `${XDG_CACHE_HOME:-~/.cache}/omp-ollama-cache/models.json`.
- `/ollama-usage`: server/loaded models, request/turn counters, cache-hit rate,
  latency, session id, and the ollama.com account block from
  `/api/balance` + `/api/usage?range=24h` (60 s cache, ≤3 retries honoring
  `Retry-After` ≤5 s, 429 never cached).
- `OLLAMA_CACHE_DEBUG=1` logs probe / mirror / account / session-stat failures
  to stderr through `debug()`; pure helpers stay silent.
- Test hooks: `resetCloudCacheForTests()`, `resetDriftForTests()` (iterates the
  `driftResets` set each live instance joins), `probeSignalsForTests()`.
- `usableKey(value)` (exported) rejects empty/placeholder credentials
  (`no-auth`, `local`, `missing`, …) so the registration placeholder is never
  sent to ollama.com as an account key.

## Verification
- `bun test` → 25 pass / 0 fail (pure helpers, 4 factory/hook tests driving the
  real default export through a FakePi, and the placeholder-key contract).
- `node node_modules/typescript/bin/tsc --noEmit` → exit 0.
- `omp plugin list` → `omp-ollama-cache@0.6.0`; `~/.omp/plugins/node_modules/
  omp-ollama-cache` symlinks here; `omp plugin doctor` → 10 ok / 0 warnings /
  0 errors; `omp models` renders `ollama-cloud` rows.
- Installed against a stub ollama: `omp -p --model ollama-cloud/qwen3-coder:30b`
  returns an answer, the captured wire body shows the strip + sort + single
  trailing `<environment>` item, and `/ollama-usage` renders both the keyless and
  keyed account states.
- Combined with the sibling ports (`ollama-cache-opencode`,
  `ollama-cache-hermes`) the same rule set is verified against a stub ollama on
  all three hosts.

## Blockers
None.

## Next actions
- Publish when ready (metadata/`files` are already publish-ready; nothing was
  published).
- Live ollama was not running during this session: the `ollama-cloud` rows came
  from the existing mirror. Re-check `omp models` with a real server up.
