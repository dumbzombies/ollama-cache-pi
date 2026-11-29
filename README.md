# ollama-cache-pi

Ollama prefix-cache maximizer as an [omp](https://github.com/dumbzombies/omp) plugin and a
[pi](https://pi.dev) package.

Ollama's prefix cache is automatic and client-invisible: it keys on the exact bytes of
system prompt + tool schemas + message prefix and reports the hit as
`prompt_eval_cached_count` (omp surfaces it as `usage.cacheRead`). This plugin never
memoizes responses, dedupes requests or wraps `fetch`. It only stabilizes the bytes omp
already sends, merges the local ollama models into the built-in **Ollama Cloud**
provider under human names, and reports usage.

A live session (`ollama-cloud/deepseek-v4.1-flash`, 49 turns, 2.3M prompt tokens) ran at
94.4% cached prompt tokens. Note that omp already sends a byte-stable prefix within a
session, so an A/B on one machine shows **no difference with the plugin on or off** (4
sessions x 3 turns per arm, 198144 cached tokens both ways). The stability work pays off
when the head would otherwise change under the cache — a date rollover, a different working
directory, or a differently ordered tool list — which is a cross-session effect this plugin
pins down and an in-session A/B cannot show.

Works with `omp` and `pi`. Sibling repos: [ollama-cache-opencode](https://github.com/dumbzombies/ollama-cache-opencode)
(loopback proxy for opencode) and [ollama-cache-hermes](https://github.com/dumbzombies/ollama-cache-hermes)
(Python model-provider port).

## Install

```bash
omp plugin install github:dumbzombies/ollama-cache-pi
```

```bash
pi install git:github.com/dumbzombies/ollama-cache-pi
```

Install both if you use both agents; they are independent and share only the model mirror.
A hosted model uses the `ollama-cloud` credential you already have from `/login`. Local
models point at your own server — set `OLLAMA_BASE_URL` if it is not
`http://127.0.0.1:11434`.

Check the install:

```bash
omp plugin list    # ollama-cache-pi@0.6.0
pi list            # git:github.com/dumbzombies/ollama-cache-pi
```

Remove it with `omp plugin uninstall ollama-cache-pi` or
`pi remove git:github.com/dumbzombies/ollama-cache-pi`.

## First run

```bash
ollama serve            # or the ollama app
ollama pull qwen3-coder:30b
```

Restart the agent, then:

```
/model          pick an ollama model — names read "Qwen3 Coder 30B (Ollama)"
/ollama-usage   server, loaded models, cache hit rate, latency, account block
```

The hosted half renders immediately from omp's catalog cache. A local probe then refreshes
`/api/tags` + `/api/show` once (six models at a time) and the merged list updates when it
settles; a server that is down costs no startup delay.

## Models

Two catalogs become one list under omp's built-in **`ollama-cloud`** provider:

- **hosted rows** — the catalog omp already caches (see below), every label rewritten by
  the same naming rule;
- **local rows** — every tag on your server, with the capabilities `/api/show` reports and
  `baseUrl` pointed at your own server.

```
deepseek-v4.1-flash       →  DeepSeek V4.1 Flash (Ollama)
beam                      →  Beam (Ollama)
qwen3-coder:30b           →  Qwen3 Coder 30B (Ollama)
gpt-oss:20b               →  GPT-OSS 20B (Ollama)
```

Two ids can reduce to the same label (`deepseek-v4-flash` and `deepseek-v4-flash:0731`), so
a colliding name keeps its id after a `·`. Every label in the picker is unique.

Context window comes from `num_ctx` / `*context_length`; `thinking` and `vision` come from
the model's capabilities. A reasoning model registers a
`thinking: { mode: "effort", efforts: ["low", "medium", "high"] }` ladder, so omp's effort
selector offers real levels. Embedding and rerank tags are skipped.

The catalog is mirrored to `${XDG_CACHE_HOME:-~/.cache}/ollama-cache-pi/models.json`, so a
restart is named before the server answers.

**How the hosted half is preserved.** An extension `models` list *replaces* a provider's
catalog, so the override has to reproduce the hosted rows instead of dropping them. It reads
them from omp's own cache (`~/.omp/agent/models.db`, table `model_cache`) rather than
probing `https://ollama.com/api/tags`: the host expands 25 wire names into ~62 catalog rows
through a bundled map, so a plugin-side probe would silently shrink your list. If that cache
cannot be read, the plugin registers **nothing** and leaves the host's rows untouched rather
than replacing them with the local handful.

Hosted rows stay on the host's `/api/chat` wire: omp pins that wire for every
`ollama-cloud` model and a registered `api` does not override it (verified — a row
declared `openai-responses` still requested `/api/chat`). Local rows use
`OLLAMA_WIRE_API` (default `openai-responses`). `/api/chat` rejects message part arrays,
so the plugin flattens content to a string before it is sent; see `docs/wire-choice.md`.

## How it runs

In-process. No server, no child process, no port, no timer that outlives the session.

1. **Byte-stable prefix.** `before_provider_request` runs **only for ollama requests** (it
   fires for every provider, so it first checks the active model's provider — other
   providers' payloads are returned untouched). On those requests it moves per-request
   volatile content out of the head and re-attaches it once at the tail:
   - `<system-reminder>` blocks carrying a date or working directory are cut from the
     system text and the first user turn (fenced code and user-authored text are never
     touched);
   - standalone `Today:` / `cwd:` / `session-id:` lines in the **system** prompt are
     dropped, so the prompt stays identical across days and directories;
   - tool schemas are put in a fixed order (ollama hashes tools in order);
   - the stripped values ride in one trailing `<environment>` user item, and an identical
     item is **not** re-added turn after turn.

   No recursive key sorting: the serialized prefix is one plain `JSON.stringify` per item,
   so the per-turn cost stays linear.

2. **Append-only assert.** The prefix below the newest real user turn is compared with the
   previous request's; a non-append (a real cache break) is logged once with the first
   differing byte offset and counted in `/ollama-usage`. Diagnostic only, never a rewrite.

3. **Live catalog.** `/api/tags` + `/api/show` probed once per 5 minutes, cached, mirrored,
   and served through `fetchDynamicModels` so a new tag appears without a host change.

4. **`/ollama-usage`** — server address and version, models currently loaded with size and
   keep-alive, catalog size, account balance from ollama.com, request/turn counts,
   prompt-cache hit rate, last-turn latency, tok/s, first-token time and the session id.
   Totals come from the transcript (`getUsageStatistics()`), so a resumed session reports
   what it already spent.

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

   The account block reads the key stored by `/login` for the built-in `ollama-cloud`
   provider (`ctx.modelRegistry.getApiKeyForProvider`), overridable with
   `$OLLAMA_CLOUD_KEY`, and queries `GET /api/balance` + `GET /api/usage?range=24h` (60 s
   cache; both endpoints are rate limited). Account reads retry up to 3 attempts on
   401/403/429/5xx honoring `Retry-After` (clamped to 5 s); a persistent 429 is reported —
   and **not** cached — as `account rate limited (HTTP 429)`.

5. **Nothing lingers.** Every probe is abortable and aborted on `session_shutdown`; probe
   caches, the server cache and the drift baseline are dropped there. The only file written
   is the model mirror (atomic rename), and the process exits as soon as the host does.

## Configuration

| variable | default | meaning |
|---|---|---|
| `OLLAMA_BASE_URL` | `http://127.0.0.1:11434` | ollama server (`OLLAMA_HOST` also read) |
| `OLLAMA_WIRE_API` | `openai-responses` | wire the host should use for these models |
| `OLLAMA_CLOUD_KEY` | — | account key override; `/login` is the primary source |
| `OLLAMA_CLOUD_URL` | `https://ollama.com` | account API host (mirror or test double) |
| `OLLAMA_CACHE_DEBUG` | — | `1` logs probe/cache/account failures to stderr |
| `XDG_CACHE_HOME` | `~/.cache` | parent of `ollama-cache-pi/models.json` |

Model rows carry a wire-specific `compat` block: `supportsStore: false` on every wire, plus
`supportsReasoningEffort: true` and `maxTokensField: "max_tokens"` on the chat-completions
wires.

## Troubleshooting

No models listed: the server is not answering `OLLAMA_BASE_URL`; a cold start without one
registers nothing, and the host's own `ollama` rows stand. Run `OLLAMA_CACHE_DEBUG=1 omp`
and look for the probe failure.
Wrong server: `OLLAMA_BASE_URL`/`OLLAMA_HOST` is read at load; check `curl $OLLAMA_BASE_URL/api/version`.
`/ollama-usage` says no account key: run `/login` for Ollama Cloud, or export `OLLAMA_CLOUD_KEY`.
Local numbers are still correct without it.
Names missing after a model pull: the probe cache is 5 minutes; delete
`~/.cache/ollama-cache-pi/models.json` and restart to force a fresh probe.
Cache hit rate low: `prefix drift` above zero means something rewrote the prompt mid-session
(compaction, a model switch, a rewind). Drift is expected on those events and resets the
baseline.

## Tests

```bash
bun test                        # 27 tests: pure helpers + factory/hook contract
node node_modules/typescript/bin/tsc --noEmit
```

End-to-end, against a stub ollama server (`/api/tags`, `/api/show`, `/api/version`,
`/api/ps`, `/v1/responses`):

| Check | Result |
|---|---|
| Cold start (empty mirror) | `DeepSeek V4.1 Flash (Ollama)`, `Qwen3 Coder 30B (Ollama)`, ctx 131072 / 65536 |
| Warm start (mirror present) | same names, no probe |
| 3 real omp turns | prefix append-only, 0 drift warnings, 1 `<environment>` item total |
| `/ollama-usage` after a turn | `cached 1.1k (91.7%)`, session id, loaded model + keep-alive |
| Account block, no key / bad key | `account: no OLLAMA_CLOUD_KEY set and no /login credential…` / `…key rejected` |
| Shutdown | process exits on its own; no active handles |

## Limits

- Removing a `<system-reminder>` block means the model sees that reminder only in the
  trailing `<environment>` item for the turn it changed.
- The mirror is a cache: delete `~/.cache/ollama-cache-pi/models.json` to force a fresh
  probe.
- Costs are 0 for local ollama, so `/ollama-usage` reports tokens and speed rather than
  money; `cost` appears only if the model reports one.

## License

MIT
