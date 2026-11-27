# State — ollama-cache-pi

## Goal
`omp-ollama-cache`: an omp/pi extension that maximizes ollama's prefix-cache hit
rate by keeping outgoing prompt bytes stable, registers the local ollama models
under omp's built-in `ollama-cloud` provider with human names, and reports usage
via `/ollama-usage`. Installed and working on this device.

## Progress — complete (v0.6.0, HEAD `8f50e65`)

Layout mirrors the mistral-vibe trio: `extensions/ollama-cache.ts` (single file,
self-contained), `test/plugin.test.ts`, `LICENSE`, `README.md`, `package.json`
(`files: ["extensions"]`, `omp.extensions`/`pi.extensions` →
`./extensions/ollama-cache.ts`, `engines.node >=22`), `.agents/` memory bank.

Behaviour as implemented:
- `before_provider_request` strips fence-aware volatile `<system-reminder>`
  blocks (date / `current working directory` / `cwd:`) from system text and the
  leading user turn, drops volatile whole lines in system text, trims system
  text, sorts `tools` by name, and re-attaches the stripped bytes once as a
  trailing `<environment>` item (skipped when an identical one already exists).
  Returns the payload object it received, never a copy.
- Append-only assert: prefix = `JSON.stringify` per item joined with `\u0000`
  (no enclosing array), compared with the previous request; a non-append logs
  `prefix changed without an append (<kind>) at byte N` and counts it in
  `stats.drift`. Diagnostic only.
- `/api/tags` + `/api/show` probed 5-min-cached, 6 at a time; rows registered
  under the built-in **`ollama`** provider (never `ollama-cloud`, which is the
  hosted service and owns the cloud catalog + `/login` key) with
  `fetchDynamicModels` and the constant `apiKey: "local"`, mirrored to
  `${XDG_CACHE_HOME:-~/.cache}/omp-ollama-cache/models.json`.
- `/ollama-usage`: server/loaded models, request/turn counters, cache-hit rate,
  latency, session id, and the ollama.com account block from `/api/balance` +
  `/api/usage?range=24h` (60 s cache, ≤3 retries honoring `Retry-After` ≤5 s,
  429 never cached).
- `usableKey(value)` (exported) rejects empty/placeholder credentials
  (`no-auth`, `local`, `missing`, …) so the registration placeholder is never
  sent to ollama.com as an account key; `cloudInfo()` returns early for one.
- `OLLAMA_CACHE_DEBUG=1` routes probe / mirror / account / session-stat failures
  to stderr through `debug()`; pure helpers stay deterministic and silent.
- Test hooks: `resetCloudCacheForTests()`, `resetDriftForTests()` (iterates the
  `driftResets` set each live instance joins), `probeSignalsForTests()`.

## Verification
- `bun test` → 26 pass / 0 fail (pure helpers, 5 factory/hook tests driving the
  real default export through a FakePi, the placeholder-key contract, and the
  provider-registration target).
- Real provider state: `omp models` → `ollama-cloud (57)` (hosted catalog intact)
  and `ollama (2)` (local, named); `/ollama-usage` renders the live account block
  from the `/login` key.
- `node node_modules/typescript/bin/tsc --noEmit` → exit 0 (run unpiped).
- Installed: `omp plugin list` → `omp-ollama-cache@0.6.0`; symlink
  `~/.omp/plugins/node_modules/omp-ollama-cache` → this repo; lockfile
  `enabled: true`; `omp plugin doctor` → 10 ok / 0 warnings / 0 errors.
- No id collisions with the other installed plugins; `ollama` and `ollama-cloud`
  both showing in `omp models` is expected (omp's own local provider vs. the
  overridden built-in).
- Installed against a stub ollama: `omp -p --model ollama-cloud/qwen3-coder:30b`
  returned an answer; the captured `POST /v1/responses` body showed the strip,
  sorted tools and exactly one trailing `<environment>` item, with no drift
  warning. `/ollama-usage` rendered both the keyless state
  (`account: no OLLAMA_CLOUD_KEY set and no /login credential`) and the keyed
  state (plan / credits / total / 24h).

## Blockers
None.

## Next actions
- No real ollama server runs on this device yet — every end-to-end run used a
  stub. With one up: confirm the `ollama-cloud` rows refresh past the mirror.
- Reinstalling means removing the symlink first
  (`rm ~/.omp/plugins/node_modules/omp-ollama-cache`, then
  `omp plugin install .`) — `omp plugin uninstall` reports "not installed" for a
  linked local package.
- Publishing is prepared but not done (metadata, `files`, MIT LICENSE in place).
