# State — ollama-cache-pi

## Goal
`ollama-cache-pi`: an omp/pi extension that (1) keeps outgoing prompt bytes
stable so ollama's prefix cache is reused, (2) **overrides** omp's built-in
`ollama-cloud` provider with the host's hosted catalog plus the local server's
models, every row named, and (3) reports usage via `/ollama-usage`.

Published at `dumbzombies/ollama-cache-pi`, installed here from GitHub.

## Progress (all committed, `main` = `a46afde`, working tree clean)

Layout: `extensions/ollama-cache.ts` (single self-contained file),
`test/plugin.test.ts`, `README.md`, `LICENSE`, `package.json`
(`files: ["extensions"]`, `omp.extensions`/`pi.extensions` →
`./extensions/ollama-cache.ts`, `engines.node >=22`), `docs/wire-choice.md`,
`.agents/`.

Commits this session:
- `499c4ee` — the `ollama-cloud` override + four `before_provider_request` fixes.
- `7c76381` — key refresh on `/login`; hosted wire stated truthfully.
- `b89afc6` — `/ollama-usage` names both wires.
- `a46afde` — README + bank correction of the hosted-wire claim.

### Provider override
- One provider, `ollama-cloud`: 62 hosted rows + the local rows. Names always
  come from `displayName()` (`Beam (Ollama)`, `Gemma3 27B (Ollama)`); a
  colliding label becomes `<name> · <id>`. Live result: 63 rows, 63 unique
  labels.
- `readHostCatalog()` (exported) reads `~/.omp/agent/models.db` →
  `model_cache` (`order by authoritative desc, updated_at desc limit 1`).
  Never probes `/api/tags`: the host expands 25 wire names into 62 rows via a
  bundled map, so a probe would shrink the catalog.
- **Refuses to register a partial catalog** (`if (hosted.length === 0) return;`):
  an unreadable cache leaves the host's rows untouched instead of replacing
  them with the local handful.
- Hosted rows: `api: "ollama-chat"` (`HOSTED_WIRE`), `baseUrl:
  https://ollama.com`. Local rows: `api: wireApi()` (default
  `openai-responses`), `baseUrl: <OLLAMA_BASE_URL>/v1`. Per-model `baseUrl` is
  honored by the host; per-model `api` for `ollama-cloud` is **not**.
- `storedCloudKey()` (exported): `OLLAMA_CLOUD_KEY` first, else the newest
  enabled `api_key` row in `agent.db` → `auth_credentials` for `ollama-cloud`
  (`order by updated_at desc, id desc`). The key is part of the registration
  signature and `session_start` re-registers, so a later `/login` applies
  without a restart. (Registration happens in the factory, where no model
  context exists; a placeholder key there shadows the real one — measured 401.)

### Request rewriting
- `before_provider_request` **first** gates on the provider
  (`targetsOllama(ctx)` — `ollama`, `ollama-cloud`, `ollama-*`). No resolvable
  model in the context → payload returned untouched.
- Then: flatten `messages[].content` parts to a string on a chat wire
  (`flattenParts`, which returns `undefined` for any part list containing a
  non-text/image type), strip fence-aware volatile `<system-reminder>` blocks,
  drop volatile whole lines from system text, trim it, sort `tools` by name, and
  re-attach the stripped bytes once as a trailing `<environment>` item (a
  **string** on a chat wire).
- `contentView(content, write?)` needs the writer for string content, and the
  leading-turn scan skips leading `system` rows (`stringContent`).
- Append-only assert: per-item `JSON.stringify` joined with `\u0000`, compared
  to the previous request; a non-append logs
  `prefix changed without an append (<kind>) at byte N` and bumps `stats.drift`.
  Diagnostic only.
- Local discovery: `/api/tags` + `/api/show`, 5-min cache, 6 concurrent, mirrored
  to `${XDG_CACHE_HOME:-~/.cache}/ollama-cache-pi/models.json`.
- `readCloudInfo()` also parses `groups[]` from `usage?group_by=model` into
  `models[]` (id, requests, usd), sorted by spend; the report prints the top 3.
- `/ollama-usage`: server/loaded models, request/turn counters, cache-hit rate,
  latency, session id, cloud account block (`/api/balance` +
  `/api/usage?range=24h`, 60 s cache, ≤3 retries honoring `Retry-After` ≤5 s,
  429 never cached), and both wires.
- `usableKey(value)` (exported) rejects empty/placeholder keys.
  `OLLAMA_CACHE_DEBUG=1` routes failures through `debug()`.
  Test hooks: `resetCloudCacheForTests()`, `resetDriftForTests()`,
  `probeSignalsForTests()`.

## Verification (run against the installed copy, not just the repo)
- `bun test` → **35 pass / 0 fail**. Coverage added this session:
  `targetsOllama`, `flattenParts` refusing non-text parts, provider isolation
  (a foreign payload returns `undefined` and is byte-identical), chat-wire
  sanitation (string content really rewritten, `<environment>` stays a string),
  merged `ollama-cloud` registration (hosted + local rows, per-row
  `baseUrl`/name), partial-catalog refusal, and credential refresh on
  `session_start`.
- Each of those tests was proven to fail against the broken code by reverting
  the specific fix (provider gate, string writer, catalog guard, key-in-
  signature).
- Live: `omp models` → `ollama (2)` (the host's own keyless provider) +
  `ollama-cloud (63)` with 63 unique names. `omp plugin doctor` → 10 ok /
  0 warnings / 0 errors.
- Live hosted turn: `omp -p --model ollama-cloud/deepseek-v4.1-flash ...` → OK.
- The plugin's key is the one sent: `OLLAMA_CLOUD_KEY=bogus` → `HTTP 401 from
  https://ollama.com/api/chat`.
- **Cache reuse happens but the plugin does not cause it.** A/B, 4 sessions ×
  3 turns per arm: plugin ON `input=1188 cached=198144`, plugin OFF
  `input=1116 cached=198144` — identical, 4/4 fully cached both ways. Tool
  turns work and stay cached with the plugin disabled, and no 400s appear in
  either arm. The plugin's real, demonstrated value is named/merged models and
  `/ollama-usage`; its cache work is insurance against cross-process prefix
  drift (date rollover, cwd change, tool order), proven in isolation but not
  observable in the single-machine A/B.
- `/ollama-usage` live: account block with plan/credits/24h
  (`1306 req · $1.4662 · 122M in · 96% cached`), **top-3 spenders by model**
  (`group_by=model`: `deepseek-v4.1-flash:1017 $0.94 · 805 req · 64%`,
  `beam $0.47 · 474 req · 32%`, …), and
  `wire local openai-responses · hosted ollama-chat`.
- Installed copy `diff`s clean against HEAD; reinstall verified twice.
- `tsc --noEmit` is not usable here: no `node_modules/` in the repo (deps come
  from the host install), so it reports pre-existing unresolved-module errors.

## Blockers
None.

## Next actions
- **No real ollama server on this device.** Local rows come from the model
  mirror and every local-path E2E used a stub. With a server up: confirm local
  rows refresh past the mirror and route to `<OLLAMA_BASE_URL>/v1`.
- `ollama-chat` turns out to be the RIGHT wire (it reports
  `prompt_eval_cached_count`; `/v1/*` reports `cached_tokens` only once warm),
  so the host's pin is not a limitation. Left as is.
- Cost driver is reasoning output, not cache: `glm-5.3` was 58% of 7-day spend
  at $0.057/request. `"think": false` on `/api/chat` collapses output 10-16x on
  every reasoning model tested, but omp never sends `think`, and forcing it
  would change behaviour the user did not ask for. Open decision, not a bug.
- The plugin is installed as a **copy** from GitHub: after any code change,
  `rm -rf ~/.omp/plugins/node_modules/ollama-cache-pi && omp plugin install
  github:dumbzombies/ollama-cache-pi`, then `diff` the installed
  `extensions/ollama-cache.ts` against HEAD — the install can serve a stale
  tarball right after a push.
- Keep README in the same commit as any provider-id, key-source, or startup
  change; docs and code have drifted twice here.
- The three sibling repos (`ollama-cache-opencode`, `ollama-cache-hermes`) and
  the umbrella bank were not touched this session; the override is omp-specific.
