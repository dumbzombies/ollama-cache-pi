# State — ollama-cache-pi

## Goal
`ollama-cache-pi`: an omp/pi extension that maximizes ollama's prefix-cache hit
rate by keeping outgoing prompt bytes stable, merges the local ollama models
into omp's built-in **`ollama-cloud`** provider under human names, and reports
usage via `/ollama-usage`. Published and installed.

## Current (v0.6.0 code + unreleased provider-override work, `main`)

Layout mirrors the mistral-vibe trio: `extensions/ollama-cache.ts` (single file,
self-contained), `test/plugin.test.ts`, `LICENSE`, `README.md`, `package.json`
(`files: ["extensions"]`, `omp.extensions`/`pi.extensions` →
`./extensions/ollama-cache.ts`, `homepage`/`repository`, `engines.node >=22`),
`.agents/` memory bank, `docs/wire-choice.md`.

Behaviour as implemented:
- **Provider override (2026-11-29):** one provider, `ollama-cloud`, holding the
  host's full hosted catalog **plus** the local server's models. Names are
  forced through `displayName()` on every row (`Beam (Ollama)`,
  `Gemma3 27B (Ollama)`), with a colliding label falling back to
  `<name> · <id>` so the picker never shows duplicates. Previously the plugin
  registered a second, half-populated `ollama` provider.
- Hosted rows carry `api: "ollama-chat"` (`HOSTED_WIRE`) and
  `baseUrl: https://ollama.com`; local rows override with
  `api: wireApi()` (default `openai-responses`) and `baseUrl: <ollama>/v1`.
  **The hosted api is the host's, not ours:** omp hard-codes `ollama-chat` in
  `ollamaCloudModelManagerOptions2` and a registered `api` does not override it
  (measured — a row registered as `openai-responses` still requested
  `/api/chat`). Per-model `baseUrl` IS honored, which is what routes local rows
  to the local server. `HOSTED_WIRE` therefore states the truth.
- `readHostCatalog()` (exported) reads omp's own `models.db`
  (`OMP_CONFIG_DIR` or `~/.omp/agent`, table `model_cache`, newest
  `authoritative` row for `ollama-cloud`). It must not probe `/api/tags`: the
  host expands 25 wire names into 62 catalog rows via a bundled reference map.
- **Refuses to register a partial catalog.** If the host cache is unreadable it
  registers nothing and leaves the host's rows alone, rather than replacing 62
  hosted rows with the local handful (that was the 2026-11-27 regression).
- `storedCloudKey()` (exported) reads the `/login` credential from
  `agent.db` (`auth_credentials`, provider `ollama-cloud`, newest
  `updated_at`/`id` among enabled `api_key` rows), with `OLLAMA_CLOUD_KEY` as
  the scripted override. Required because registration happens in the extension
  factory, before any model context exists; a placeholder there shadows the
  real key (measured 401). The key is part of the registration signature and
  `session_start` re-registers, so a `/login` after startup takes effect
  without a restart.
- `before_provider_request` **first** gates on the request's provider
  (`targetsOllama(ctx)`): the hook fires for every provider, and rewriting a
  foreign payload flattens its tool parts and injects an `<environment>` turn.
  With no resolvable model in the context the payload is left untouched.
- The hook then: flattens `messages[].content` parts to a string on a chat
  wire (`flattenParts`, refusing any part list with a non-text/image type),
  strips fence-aware volatile `<system-reminder>` blocks, drops volatile whole
  lines from system text, trims system text, sorts `tools` by name, and
  re-attaches the stripped bytes once as a trailing `<environment>` item.
- `contentView(content, write?)` takes a writer for string content: the
  sanitation passes were silent no-ops on a chat wire. The leading-turn scan
  skips leading `system` rows (`stringContent`), otherwise it read a system
  message and never reached the first user turn.
- Append-only assert: prefix = `JSON.stringify` per item joined with `\u0000`
  (no enclosing array), compared with the previous request; a non-append logs
  `prefix changed without an append (<kind>) at byte N` and counts it in
  `stats.drift`. Diagnostic only.
- Local models: `/api/tags` + `/api/show` probed 5-min-cached, 6 at a time,
  mirrored to `${XDG_CACHE_HOME:-~/.cache}/ollama-cache-pi/models.json`.
- `/ollama-usage`: server/loaded models, request/turn counters, cache-hit rate,
  latency, session id, and the ollama.com account block from `/api/balance` +
  `/api/usage?range=24h` (60 s cache, ≤3 retries honoring `Retry-After` ≤5 s,
  429 never cached).
- `usableKey(value)` (exported) rejects empty/placeholder credentials so a
  registration placeholder is never sent to ollama.com as an account key.
- `OLLAMA_CACHE_DEBUG=1` routes probe / mirror / account / session-stat failures
  to stderr through `debug()`; pure helpers stay deterministic and silent.
- Test hooks: `resetCloudCacheForTests()`, `resetDriftForTests()`,
  `probeSignalsForTests()`.

## Verification
- `bun test` → **34 pass / 0 fail**. New coverage this pass: `targetsOllama`,
  `flattenParts` refusing non-text parts, a provider-isolation test (a foreign
  payload returns `undefined` and is byte-identical), chat-wire sanitation
  (string content really rewritten, env item stays a string), the merged
  `ollama-cloud` registration (local + hosted rows, per-row `baseUrl`/name),
  and the partial-catalog refusal.
- Each new test was proven to fail against the broken code: removing the
  provider gate fails the isolation test; restoring the no-op string setter
  fails the sanitation test; removing the catalog guard fails the partial-
  catalog test.
- Live, this device: `omp models` → `ollama (2)` (host's own keyless local
  provider) + `ollama-cloud (63)` = 62 hosted + 1 local row, **63 unique
  names**; zero duplicate labels after the `· <id>` fallback.
- Live hosted turn through the override: `omp -p --model
  ollama-cloud/deepseek-v4.1-flash 'reply with exactly: HOSTED-OK'` → OK. The
  wire is `ollama-chat` (the host pins it), whatever a row declares.
- The plugin's key is the one actually sent: `OLLAMA_CLOUD_KEY=bogus` →
  `HTTP 401 from https://ollama.com/api/chat`.
- **Cache reuse, measured:** a 3-turn hosted session (`--session-dir` + `-c`)
  reported `input/cacheRead` = `6489/10112`, `101/16512`, `113/16512`,
  reproduced twice. Turn 1 varies; turns 2..n hold 16512 cached tokens.
- `/ollama-usage` renders the live account block (plan/credits/24h) and now
  names both wires: `wire local openai-responses · hosted ollama-chat`.
- `tsc --noEmit` is **not** a usable gate in this checkout: the repo has no
  `node_modules/` (deps come from the host install), so it reports
  pre-existing unresolved-module / implicit-any errors. Run it only against a
  `bun install`ed tree.
- 400 fix verified against the live service: the captured body from
  `~/.omp/logs/http-400-requests/1795917677059-u964id0djevl.json`, flattened,
  returns **200** from `https://ollama.com/api/chat` (28k prompt).
- Installed here: `omp plugin list` → `ollama-cache-pi@0.6.0` (symlink → repo),
  `omp plugin doctor` → 10 ok / 0 warnings / 0 errors.

## Blockers
None.

## Next actions
- **Hosted cache counter: measured and closed.** Multi-turn sessions report
  `cacheRead` 16512 on turns 2..n, so reuse is visible through the host's
  `ollama-chat` parser. The older `curl`/`prompt_eval_cached_count: 0` result
  stands as a property of the raw endpoint, not of the plugin path
  (`docs/wire-choice.md` §Failure 2 keeps the evidence).
- Hosted rows cannot be moved to `/v1/responses` from here: the host pins
  `ollama-chat`. Would need an upstream omp change.
- No real ollama server runs on this device; local rows come from the mirror
  and every E2E used a stub. With a server up: confirm the merged local rows
  refresh past the mirror.
- README updated to the override (provider, key, catalog source, startup); keep
  it in the same commit as any future provider-id change.
- Reinstalling means removing the symlink first
  (`rm ~/.omp/plugins/node_modules/ollama-cache-pi`, then
  `omp plugin install .`) — `omp plugin uninstall` reports "not installed" for
  a linked local package.
- Installed as a real copy from GitHub, so a code change needs a reinstall.
  `omp plugin install github:...` can serve a stale tarball right after a push —
  always `diff` the installed `extensions/` against HEAD.
