# omp-ollama-cache

Ollama prefix-cache maximizer for [omp](https://github.com/dumbzombies/omp) and
[pi](https://pi.dev): byte-stable prompts, local model registration under the
built-in `ollama-cloud` provider, and `/ollama-usage`.

Ollama's prefix cache is automatic and client-invisible: it keys on the exact
bytes of system prompt + tool schemas + message prefix and reports the hit as
`prompt_eval_cached_count` (omp surfaces it as `usage.cacheRead`). This plugin
never memoizes responses, dedupes requests or wraps `fetch`. It only stabilizes
the bytes omp already sends, and it tears down completely with the session.

Works with `omp` and `pi`. Sibling ports for other hosts live in
`ollama-cache-opencode` (loopback proxy plugin) and `ollama-cache-hermes`
(Python model-provider plugin).

## Install

```bash
omp plugin install /path/to/ollama-cache-pi
```

```bash
pi install /path/to/ollama-cache-pi
```

Restart the agent. No key needed: the provider is registered with a local
placeholder key (ollama is keyless). Point it elsewhere with `OLLAMA_BASE_URL`.

```bash
omp plugin list    # omp-ollama-cache@0.6.0
```

Remove with `omp plugin uninstall omp-ollama-cache`.

## What it does

1. **Byte-stable prefix.** `before_provider_request` moves per-request volatile
   content out of the head of the request and re-attaches it once at the tail:
   - `<system-reminder>` blocks carrying a date or working directory are cut
     from the system text and the first user turn (fenced code and
     user-authored text are never touched);
   - standalone `Today:` / `cwd:` / `session-id:` lines in the **system** prompt
     are dropped, so the prompt stays identical across days and directories;
   - tool schemas are put in a fixed order (ollama hashes tools in order);
   - the stripped values ride in one trailing `<environment>` user item, and an
     identical item is **not** re-added turn after turn.

   No recursive key sorting: the serialized prefix is one plain
   `JSON.stringify` per item, so the per-turn cost stays linear.

2. **Append-only assert.** The prefix below the newest real user turn is
   compared with the previous request's; a non-append (a real cache break) is
   logged once with the first differing byte offset. It is a diagnostic, never
   a rewrite, and its count shows up in `/ollama-usage`.

3. **Named models with real capabilities.** `/api/tags` + `/api/show` are probed
   once per 5 minutes, six models at a time, and registered as `ollama-cloud`
   rows:

   ```
   deepseek-v4.1-flash-1017  →  DeepSeek V4.1 Flash (Ollama)
   qwen3-coder:30b           →  Qwen3 Coder 30B (Ollama)
   ```

   Context window comes from `num_ctx` / `*context_length`; `thinking` and
   `vision` come from the model's capabilities. Reasoning models register a
   `thinking: { mode: "effort", efforts: ["low", "medium", "high"] }` ladder so
   omp's effort selector shows real levels. Embedding/rerank tags are skipped.
   The list is mirrored to `${XDG_CACHE_HOME:-~/.cache}/omp-ollama-cache/models.json`,
   so a restart renders correct names with no probe; a cold start waits at most
   1.2 s for the probe and renders id-only rows after that.

4. **`/ollama-usage`** — server address and version, models currently loaded
   with size and keep-alive, catalog size, account balance from ollama.com,
   request/turn counts, prompt-cache hit rate, last-turn latency, tok/s,
   first-token time and the session id. Totals come from the transcript
   (`getUsageStatistics()`), so a resumed session reports what it already spent.

   ```
   Ollama usage
   server http://127.0.0.1:11434 v0.15.2 · 1 model loaded
   catalog 2 models · qwen3-coder:30b 19.0 GB keep-alive 5m
   requests 4 · errors 0 · turns 3 · prefix drift 0
   prompt 1.2k tok · cached 1.1k (91.7%) · output 210 tok
   last turn 3.42s · 61.4 tok/s · first token 410 ms · 210 tok out
   account: plan $57.53 left · 95.9% of $60 · resets 2026-12-22
   account: credits $40.00 purchased
   account: total $97.53 available
   account: 24h 41 req · $0.2894 · 233k in · 366k out · 52% cached
   ```

   The account block reads the key stored by `/login` for the built-in
   `ollama-cloud` provider (`ctx.modelRegistry.getApiKeyForProvider`),
   overridable with `$OLLAMA_CLOUD_KEY`, and queries `GET /api/balance` +
   `GET /api/usage?range=24h` (60 s cache; both endpoints are rate limited).
   Models register under the built-in `ollama-cloud` provider with a
   wire-specific `compat` block: `supportsStore: false` on every wire, plus
   `supportsReasoningEffort: true` and `maxTokensField: "max_tokens"` on the
   chat-completions wires. Account reads retry up to 3 attempts on
   401/403/429/5xx honoring `Retry-After` (clamped to 5 s); a persistent 429 is
   reported — and **not** cached — as `account rate limited (HTTP 429)`.

5. **Nothing lingers.** No server, port, child process or long-lived timer.
   Every probe is abortable and aborted on `session_shutdown`; probe caches,
   the server cache and the drift baseline are dropped there. The only file
   written is the model mirror (atomic rename), and the process exits as soon
   as the host does.

## Environment

| variable | default | meaning |
|---|---|---|
| `OLLAMA_BASE_URL` | `http://127.0.0.1:11434` | ollama server (`OLLAMA_HOST` also read) |
| `OLLAMA_WIRE_API` | `openai-responses` | wire the host should use for these models |
| `OLLAMA_CLOUD_KEY` | — | account key override; `/login` is the primary source |
| `OLLAMA_CLOUD_URL` | `https://ollama.com` | account API host (mirror or test double) |
| `OLLAMA_CACHE_DEBUG` | — | `1` logs probe/cache/account failures to stderr |
| `XDG_CACHE_HOME` | `~/.cache` | parent of `omp-ollama-cache/models.json` |

## Verification

```bash
bun test                        # 22 tests: pure helpers + factory/hook contract
node node_modules/typescript/bin/tsc --noEmit
```

End-to-end, against a stub ollama server (`/api/tags`, `/api/show`,
`/api/version`, `/api/ps`, `/v1/responses`):

| Check | Result |
|---|---|
| Cold start (empty mirror) | `DeepSeek V4.1 Flash (Ollama)`, `Qwen3 Coder 30B (Ollama)`, ctx 131072 / 65536 |
| Warm start (mirror present) | same names, no probe |
| 3 real omp turns | prefix append-only, 0 drift warnings, 1 `<environment>` item total |
| `/ollama-usage` after a turn | `cached 1.1k (91.7%)`, session id, loaded model + keep-alive |
| Account block, no key / bad key | `account: no OLLAMA_CLOUD_KEY set and no /login credential…` / `…key rejected` |
| Shutdown | process exits on its own; no active handles |

## Limits

- Removing a `<system-reminder>` block means the model sees that reminder only
  in the trailing `<environment>` item for the turn it changed.
- The mirror is a cache: delete `~/.cache/omp-ollama-cache/models.json` to force
  a fresh probe.
- Costs are 0 for local ollama, so `/ollama-usage` reports tokens and speed
  rather than money; `cost` appears only if the model reports one.
