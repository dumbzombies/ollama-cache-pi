# Why ollama-cloud speaks `/api/chat` — and what that costs

Measured 2026-11-28/29 against `https://ollama.com` with a real account key.
Every claim below is a reproduction, not a reading of the docs.

## Short answer

The plugin does not pick the wire for `ollama-cloud`; the **host** does, and it
picks wrong. `ollama-cache-pi` registers models under the built-in **`ollama`**
provider (local, keyless) with `api: openai-responses` by default. The
built-in **`ollama-cloud`** provider — the one that actually holds the hosted
catalog and the `/login` key — hard-codes `api: "ollama-chat"` in the host
bundle. No plugin setting can change that; `OLLAMA_WIRE_API` only touches the
`ollama` provider the plugin registers.

So the answer to "why does it use the ollama endpoint when ollama gives
OpenAI/Anthropic-compatible ones?" is: **it was not a choice made here, and it
is the wrong wire for the two things people use ollama-cloud for** — prompt
cache accounting and part-array clients. Both failures below are direct
consequences.

## What the host actually does

Extracted from the bundled host (`$PREFIX/libexec/omp/omp.bin`, `../ai/src/providers/ollama.ts`):

```js
// ollamaCloudModelManagerOptions2(...)
return { id, name, api: "ollama-chat", provider: "ollama-cloud", baseUrl, ... };

// createChatBody → POST `${baseUrl}/api/chat`
// convertMessages5 → toPlainContent → `{ role, content: joinedText }`
```

Three facts follow:

1. `ollama-cloud` rows are `ollama-chat`. There is no per-model wire override
   and no compat flag that reroutes the endpoint.
2. The native client is *not* sloppy: `toPlainContent` collapses text blocks to
   a joined string, and the stream parser maps
   `usage.cacheRead = chunk.prompt_eval_cached_count`.
3. The native endpoint speaks a **different shape** from the OpenAI one — it is
   a separate code path with its own body builder, retry rule
   (`shouldRetryOllamaResponse`), error class (`OllamaApiError`), and streaming
   delta parser.

## Failure 1 — the 400. `Alias.content` is a Go `string`

Reproduced end to end: the captured body is
`~/.omp/logs/http-400-requests/1795917677059-u964id0djevl.json`.

```
HTTP 400 from https://ollama.com/api/chat
json: cannot unmarshal array into Go struct field Alias.content of type string
```

The offending message:

```json
{ "role": "user",
  "content": [{ "type": "input_text",
                "text": "<environment>\nCurrent working directory: …\n</environment>" }] }
```

`/api/chat` decodes into a Go struct whose `Alias.content` is `string`. An array
of OpenAI-responses parts is a hard type error — not a handled one.

Measured acceptance of `content: [{type:"input_text",text}]`, same body:

| endpoint | result |
|---|---|
| `/api/chat` | 400 `json: cannot unmarshal array into Go struct field Alias.content of type string` |
| `/v1/chat/completions` | 400 `invalid message format` (accepts `{type:"text"}` parts and plain strings, **not** `input_text`) |
| `/v1/responses` | **200** — `input_text` is that wire's native part type |

So it is not "OpenAI wire tolerant, native wire strict". Only the responses wire
accepts the exact part shape the host emits; the completions wire rejects the
same body with a less informative error. The flattening fix is therefore needed
for the completions wire too, and the responses wire is the only one where the
host's own output is legal input.

Why the client can emit parts at all despite `toPlainContent`: the host's
transcript can carry a turn that arrived from a messages-style client (or a
replayed provider payload) as already-serialized parts. `toPlainContent` handles
the host's own `text`/`image` block types; anything already in wire form
(`input_text`) falls through `partitionVisionContent2`'s `block.type === "text"`
filter and is carried verbatim. No wire client downcasts it: not the native one,
not the completions one (which 400s `invalid message format` on the same body).

**Fixed in `ollama-cache-pi` 0.6.x** (`flattenParts` in
`before_provider_request`): every `messages[].content` array is joined to a
string before anything else runs, so downstream passes write back into a
string rather than a vanished block array. Text parts join with `\n`; images
become `[image: <url>]` placeholders (the chat wire has no image-block form
worth guessing at). Strings and non-arrays are left alone.

That patch is a **workaround for a host bug**, not a design statement. It keeps
working if the host keeps sending parts, but it exists because the host chose a
wire whose schema cannot represent what the host emits.

## Failure 2 — the ledger. `/api/chat` reports zero cache hits

The plugin's entire purpose is prefix-cache reuse, observed through
`usage.cacheRead`. Measured on a 7.2k-token stable prefix, second request
sharing it:

| wire | endpoint | usage field | observed |
|---|---|---|---|
| openai-completions | `/v1/chat/completions` | `prompt_tokens_details.cached_tokens` | **7168** |
| openai-responses | `/v1/responses` | `input_tokens_details.cached_tokens` | **7168** |
| ollama-chat | `/api/chat` | `prompt_eval_cached_count` | **0** |

Same model (`deepseek-v4.1-flash:1017`), same prefix bytes, same account. The
prompt **is** cached — `total_duration` drops and the model answers from the
same context — but the native endpoint's `done` chunk reports
`prompt_eval_cached_count: 0`, so `cacheRead` is 0 and the plugin's meter
(as a localhost ollama user, and `/ollama-usage`'s `24h …% cached` line) reads
"no reuse" on the one provider where reuse is the whole point.

This is the bigger issue than the 400. The 400 is loud and dies in one request;
the zero ledger silently reports a healthy cache as a cold one, forever, and
any optimisation built on that number is optimising against a lie.

Caveat, stated precisely: the native endpoint does report
`prompt_eval_cached_count` on some local ollama builds; the zero above is what
**ollama.com** returns for this model. The row is about the hosted service.

## What the compatible wires give you

Verified live against the same key:

- `/v1/chat/completions` — OpenAI shape, `stream`, `tools` (function schema),
  `usage.prompt_tokens_details.cached_tokens`. Accepts strings and part arrays.
- `/v1/responses` — `instructions` + `input` items, `max_output_tokens`,
  `usage.input_tokens_details.cached_tokens`. Accepts `input_text` parts, which
  is exactly what the host already emits.
- `/v1/messages` (Anthropic shape) — the same platform also serves it; Ollama
  documents OpenAI/Anthropic compatibility for the hosted service.

So the host's pick costs: a strict Go decoder on `content`, a different error
model (`Alias.content` instead of `invalid_request_error` with a JSON pointer),
and a cache counter that does not work on the hosted service. It buys: nothing
observable in this plugin's scope. The native endpoint's only native advantage
is that it is what local ollama serves first-class — but even local ollama
serves `/v1/*` now.

## Recommendation

Wire the **`ollama-cloud`** built-in to `openai-responses`. Not
`openai-completions` — that wire rejects the host's own `input_text` parts
(400 `invalid message format`), so it needs the same flattening patch the
native wire does. `openai-responses` is the only endpoint where the host's
output is already legal input and the cache counter works. Concretely, any one
of:

1. **Host fix (correct):** change `api: "ollama-chat"` to
   `api: "openai-responses"` in `ollamaCloudModelManagerOptions2`, or allow a
   per-provider wire override (`ollama-cloud` already honours
   `config.baseUrl`; `api` is the one field that is hard-coded). Then
   `cacheRead` is populated from `cached_tokens`, `input` is `prompt_tokens −
   cached_tokens` (the same arithmetic the native parser does), and part arrays
   are the expected input instead of a 400.
2. **Plugin workaround, if the host stays as-is:** register a shadow provider
   (as this plugin already does for `ollama`) pointing at
   `https://ollama.com/v1` with `api: openai-responses` and the cloud key
   resolved from `/login`. Cost: the user's `ollama-cloud/<model>` ids change,
   and the plugin has to reproduce the hosted catalog and key lookup — which is
   exactly the coupling the plugin has so far avoided.
3. **Keep the native wire and patch the two holes** (current state): flatten
   parts before send (done), assert `cacheRead` against a self-measured prefix
   hash rather than trusting `prompt_eval_cached_count` of 0, and note in the
   README that hosted cache accounting is unavailable. Weakest option:
   reconstructs a number the wire already had.

Option 1 is the only one that removes both failures at the root, and it is a
one-line change in the host. Options 2 and 3 are damage control for as long as
the host pins the wrong endpoint.

## Reproduction

```bash
KEY=$(sqlite3 ~/.omp/agent/agent.db \
  "select json_extract(data,'$.key') from auth_credentials where provider='ollama-cloud' limit 1")

PAD=$(python3 -c "print('You are a coding agent. Always answer concisely. '*400)")

# 1. part-array acceptance per wire (observed 2026-11-29: 400, 400, 200)
for URL in https://ollama.com/api/chat https://ollama.com/v1/chat/completions; do
  curl -s -o /dev/null -w "$URL %{http_code}\n" \
    -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
    -d '{"model":"deepseek-v4.1-flash:1017","stream":false,"messages":[{"role":"user","content":[{"type":"input_text","text":"hi"}]}]}' \
    "$URL"
done
curl -s -o /dev/null -w "https://ollama.com/v1/responses %{http_code}\n" \
  -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"model":"deepseek-v4.1-flash:1017","stream":false,"input":[{"role":"user","content":[{"type":"input_text","text":"hi"}]}]}' \
  https://ollama.com/v1/responses

# 3. cache ledger: send a large stable prefix + a follow-up, twice each wire,
#    compare prompt_eval_cached_count (native) with cached_tokens (v1).
#    Observed 2026-11-29: 0 vs 7168.
```

Related: `~/.omp/logs/http-400-requests/` holds the raw captured body for every
host-side 400, which is how the `Alias.content` failure was identified.
