# State — ollama-cache-pi

## Goal
`ollama-cache-pi`: an omp/pi extension that maximizes ollama's prefix-cache hit
rate by keeping outgoing prompt bytes stable, registers the local ollama models
under omp's built-in `ollama` provider with human names, and reports usage via
`/ollama-usage`. Published and installed.

## Current (v0.6.0, public `dumbzombies/ollama-cache-pi`, branch `main`, code as of `7d70310` — later commits here only touch this bank)

Layout mirrors the mistral-vibe trio: `extensions/ollama-cache.ts` (single file,
self-contained), `test/plugin.test.ts`, `LICENSE`, `README.md`, `package.json`
(`files: ["extensions"]`, `omp.extensions`/`pi.extensions` →
`./extensions/ollama-cache.ts`, `homepage`/`repository`, `engines.node >=22`),
`.agents/` memory bank.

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
  `${XDG_CACHE_HOME:-~/.cache}/ollama-cache-pi/models.json`.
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
- `bun test` → 27 pass / 0 fail (pure helpers, 6 factory/hook tests driving the
  real default export through a FakePi, the placeholder-key contract, the
  provider-registration target, and a mirror round-trip that keeps `input:
  ["text","image"]`).
- `node node_modules/typescript/bin/tsc --noEmit` → exit 0.
- `omp plugin install github:dumbzombies/ollama-cache-pi` in a scratch HOME →
  `ollama-cache-pi@0.6.0`; files land in `.omp/plugins/node_modules/`.
- Installed here: `omp plugin list` → `ollama-cache-pi@0.6.0` (symlink →
  repo), `omp plugin doctor` → 10 ok / 0 warnings / 0 errors, lockfile has only
  `ollama-cache-pi` (the stale `omp-ollama-cache` orphan was removed by hand).
- `omp models` → `ollama (2)` named local rows + `ollama-cloud (62)` hosted
  catalog intact.
- Live session on `ollama-cloud/deepseek-v4.1-flash:1017`: 49 turns, 2.30M
  prompt tokens, 2.18M cached (94.4%), 5 drift events all "current is a prefix
  of previous" (history shrink on resume/compact), $0.0547 spent against
  $0.3745 with a cold prefix.
- Mirror migrated from `~/.cache/omp-ollama-cache/` to
  `~/.cache/ollama-cache-pi/` (the old dir is not read).

## Blockers
None.

## Next actions
- No real ollama server runs on this device; every end-to-end run used a stub.
  With one up: confirm the named rows refresh past the mirror.
- Reinstalling means removing the symlink first
  (`rm ~/.omp/plugins/node_modules/ollama-cache-pi`, then
  `omp plugin install .`) — `omp plugin uninstall` reports "not installed" for
  a linked local package.
