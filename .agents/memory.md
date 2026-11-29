# Memory — ollama-cache-pi

## 2026-11-27 — production pass and move

- **Moved from `~/projects/omp-plugins/ollama-cache/omp-ollama-cache`** to this
  repo; the old directory is gone and the project memory bank stayed behind at
  `~/projects/omp-plugins/ollama-cache/.agents/` (it also covers the two ports).
- **Re-linking a moved local install:** `omp plugin uninstall omp-ollama-cache`
  answers "not installed" for a symlinked local install, and the symlink stays.
  Working path: `rm ~/.omp/plugins/node_modules/omp-ollama-cache` then
  `omp plugin install .` from the repo root.
- **Layout is load-bearing:** `package.json` `omp.extensions`/`pi.extensions`
  must point at `./extensions/ollama-cache.ts`; the host resolves it relative to
  the package root, so a `src/` path after the move silently loads nothing.
- **Drift baseline is module state**, so tests need a hook. `resetDriftForTests()`
  iterates a `driftResets` set that each extension instance adds itself to and
  removes on `session_shutdown` — a hook that only clears a module-global would
  miss the instance variable.
- **Probes are abortable and tracked** in a `controllers` set; shutdown aborts
  them. `probeSignalsForTests()` exposes the live signals so the abort is
  assertable without network timing assumptions.
- **Return-`undefined` vs return-payload:** `before_provider_request` returns the
  payload object it was given (the same reference) when it changed something, so
  the host never has to merge a copy; a test pins that identity.
- **System text is trimmed, user text is not.** The trim is part of
  canonicalization (equal prompts must be byte-equal); trimming user text would
  rewrite bytes the user wrote.
- **Serialization gotcha:** join per-item `JSON.stringify` with `\u0000` and no
  enclosing array. A closed `[…]` is never a prefix of its own growth, so
  wrapping false-positives every turn.
- **`tsc --noEmit` on this tree runs unpiped** — it has a known exit-1-with-no-
  output mode when piped through `head`/`tail` on this device.
- **Name formatting is the cross-repo contract** (`displayName` + `BRAND`
  table + version fold): `deepseek-v4.1-flash-1017` → `DeepSeek V4.1 Flash
  (Ollama)`, `qwen3-coder:30b` → `Qwen3 Coder 30B (Ollama)`,
  `namespace/model:q4_K_M` → `Model Q4 K M (Ollama)`. The two ports copy it
  verbatim; a hand-rolled splitter produced wrong names, so keep this the
  single source.

## 2026-11-27 (2) — placeholder credential leak (fixed in d9b2df3)

- **Symptom:** `/ollama-usage` printed
  `account: account HTTP 401 (key rejected or endpoint down)` on a machine with
  no ollama.com key at all, and the usage command could not say "no key set".
- **Cause:** registration under the built-in `ollama-cloud` provider requires a
  key, so the plugin registers with the placeholder `"no-auth"`. The host's
  registry then returns that same placeholder from
  `getApiKeyForProvider("ollama-cloud")`, and both the command path and any other
  consumer treated it as a real credential and queried ollama.com with it.
  A 401 then reads like a rejected key rather than a missing one.
- **Fix:** `usableKey(value)` (exported) rejects empty strings and the
  placeholders `no-auth`, `local`, `missing`, `none`, `null`, `undefined`
  (case-insensitive, trimmed). Applied in `envKey()`, in `cloudInfo()` (so a
  placeholder never triggers a request at all) and on the command's registry
  lookup. Tests pin all three: placeholder rejected, real key trimmed through,
  `cloudInfo("no-auth")` makes zero HTTP requests.
- **Invariant to preserve:** a value the plugin itself invented must never be
  used as a credential. If another sentinel is ever added at registration time,
  it belongs in `PLACEHOLDER_KEYS`.
- **Verification on the real host:** omp `-p` turn through the plugin captured
  `POST /v1/responses` with the leading user item reduced to `say hi`, volatile
  bytes re-attached once as a trailing `<environment>` item, `tools` sorted
  (`bash, edit, eval, glob, grep, read, task, todo`), `instructions` present; a
  live ollama with no key now reports `account: no OLLAMA_CLOUD_KEY set and no
  /login credential`, and with `OLLAMA_CLOUD_KEY` + a stub account endpoint the
  full plan/credits/total/24h block renders.

## 2026-11-27 (3) — installed-state snapshot (no code changes)

- **Current installed state, re-verified:** `omp plugin list` →
  `omp-ollama-cache@0.6.0`; symlink
  `~/.omp/plugins/node_modules/omp-ollama-cache` → this repo; lockfile
  `enabled: true`; `omp plugin doctor` → 10 ok / 0 warnings / 0 errors. Gates:
  `bun test` 25/25, `tsc --noEmit` exit 0.
- **Nothing changed since `cb0c13f`.** Any future sync that finds a clean tree
  and these numbers means "no work landed", not "sync missed something".
- **Reinstall recipe stays:** `rm ~/.omp/plugins/node_modules/omp-ollama-cache`
  then `omp plugin install .` from the repo root — `omp plugin uninstall` reports
  "not installed" for a linked local package.

## 2026-11-27 (4) — coexistence with the other installed omp plugins

- **No id collisions.** The other installed plugins register their own provider
  ids — `freepi` (freepi-plugin), `mistral-vibe` (mistral-vibe-pi),
  `minimax-plan` (minimax-pi) — while this one only overrides the *built-in*
  `ollama-cloud` provider. That override is the design, not a duplicate
  registration; `omp models` legitimately shows both `ollama` (omp's own keyless
  local provider) and `ollama-cloud` (the overridden row set) when a local ollama
  answers.
- **Hooks are additive, not exclusive.** `session_start` / `session_shutdown` are
  also registered by chisle and pi-agent-notify; the host runs every handler, so
  sharing a hook name is safe. Only `before_provider_request` (this plugin) and
  `registerCommand("ollama-usage")` matter for uniqueness, and both are unique.
- **Verified install:** `omp plugin doctor` → 10 ok / 0 warnings / 0 errors, with
  `plugin:omp-ollama-cache: v0.6.0` listed; one lockfile entry
  (`enabled: true`); one symlink in `~/.omp/plugins/node_modules/`.
- **Checking for conflicts again later:** `grep -rhoE 'registerProvider\(\s*"[^"]+"'
  ~/.omp/plugins/node_modules/<plugin>` per plugin, and
  `omp models` provider headings — a duplicate id shows up as one heading
  replaced, not two headings.

## 2026-11-27 (5) — CRITICAL: never override `ollama-cloud` (fixed in 8f50e65)

- **Symptom the user reported:** `/model` showed only 2 models under "Ollama
  Cloud" where it previously showed many, and `/ollama-usage` said no key was
  set despite a valid `/login` credential (two `ollama-cloud` rows in
  `agent.db` `auth_credentials`).
- **Cause:** omp ships **two** built-in providers — `ollama` (local,
  `127.0.0.1:11434`, keyless) and `ollama-cloud` (hosted; catalog fetched from
  `https://ollama.com/api/tags`, credential from `/login`). The plugin used to
  `registerProvider("ollama-cloud", …)` with a local `baseUrl` and our own
  `fetchDynamicModels`, which **replaced the cloud catalog** with the local
  model list, and it passed `apiKey: "no-auth"` — a value that then shadowed the
  real login key for every consumer of that provider id.
- **Measured proof:** mirror file present → `ollama-cloud (2)`; mirror removed →
  `ollama-cloud (57)`; local ollama reachable with no mirror → `(2)`. Three
  states, same conclusion: our registration owns that id's rows.
- **Fix:** register under `"ollama"` instead. Both ids are built-in, so this is
  still "no new provider", and `ollama-cloud` keeps its cloud catalog and its
  `/login` credential. `resolveCloudKey()` was deleted; the account path reads
  the credential itself (`ctx.modelRegistry.getApiKeyForProvider("ollama-cloud")`
  filtered through `usableKey`).
- **Runtime registration still demands a key** whenever `models` are defined
  (`Provider ollama: "apiKey" or "oauth" is required when defining models`), so
  registration passes the constant `LOCAL_PLACEHOLDER_KEY = "local"`. It is safe
  because it is scoped to the *local* provider, and `usableKey` guarantees it is
  never treated as a credential elsewhere.
- **Result:** `ollama-cloud (57)` with the hosted rows, `ollama (2)` with the
  local ones, and `/ollama-usage` renders the real account block
  (`plan $40.57 left · 67.6% of $60 · resets 2026-12-22`, `24h 1758 req · 98%
  cached`).
- **Empty catalog registers nothing:** `registerModels` returns early when the
  probe and the mirror are both empty (signature `""` matches the initial
  `registered`). The host's own `ollama` rows stand in that case, which is the
  desired behaviour — do not "fix" it into registering an empty model list.
- **Lesson for any future provider work here:** verify which provider id owns
  which catalog before overriding one. `grep -o 'id:"ollama[^}]*' dist/cli.js`
  in `@oh-my-pi/pi-coding-agent` shows both built-ins; overriding a hosted id
  with a local baseUrl silently deletes the user's hosted model list.

## 2026-11-27 (6) — published, renamed, and aligned with the mistral-vibe trio

- **Published:** `dumbzombies/ollama-cache-pi`, `-opencode`, `-hermes` are now
  public repos with `main` as the default branch, pushed from
  `~/projects/ollama-cache-{pi,opencode,hermes}`. Local branches were `master`;
  `git branch -M main` before the first push so the README install commands,
  the opencode `curl | bash` one-liner, and the raw URLs all resolve.
- **Renamed `omp-ollama-cache` → `ollama-cache-pi`** (package name, plugin id,
  mirror dir, README heading). The vibe trio names each package after its repo;
  keeping the old id meant `omp plugin install github:dumbzombies/ollama-cache-pi`
  installed a plugin whose id disagreed with the repo, and the plugin list read
  `omp-ollama-cache@0.6.0`. Consequences handled: re-linked the local install,
  deleted the stale `omp-ollama-cache` lockfile entry (`omp plugin doctor`
  reported `⚠ orphan`), and moved the mirror.
- **Mirror path changed** to `~/.cache/ollama-cache-pi/models.json`. The old
  `~/.cache/omp-ollama-cache/` is dead — an existing install silently loses its
  warm start after this rename unless the file is moved (done here).
- **README structure now matches the vibe family** (Install / First run /
  Models / How it runs / Configuration / Troubleshooting / Tests / Limits /
  License) with GitHub install commands. The old text still claimed registration
  "under the built-in `ollama-cloud` provider" in four places — stale since
  `8f50e65`; anyone reading it would have re-introduced the catalog-deleting bug.
- **Real bug found and fixed while cross-checking the ports:** `readModelMirror`
  compared the stored `input` field to the string `"image"`, but the writer and
  the probe store an array (`["text","image"]`). A warm start therefore silently
  downgraded every mirrored model to text-only. Fix: `Array.isArray(m.input) &&
  m.input.includes("image")`, with a regression test proven to fail on the old
  line. The opencode port does not persist vision at all (its `OllamaModel` has
  no vision field), so it was never affected.
- **Cross-port drift worth keeping aligned:** all three duplicate `displayName`
  and its `GPT OSS → GPT-OSS` normalization. The pi and opencode copies ran the
  same `.replace()` twice (first without `/g`, then with it) — harmless but two
  implementations of one rule; both are now the single `/g` form, and hermes
  uses `re.sub(r"\bGPT OSS\b", …)` so a `gpt-oss:20b` tag yields `GPT-OSS 20B`
  in every host.

## 2026-11-27 (7) — sync hygiene: do not record a HEAD you are about to move

- `state.md` had `HEAD <sha>`, but writing that file is a commit, so the recorded
  sha was always one behind. Chased it twice before settling on the right shape:
  describe the code by version + commit sha labelled **"code as of `<sha>` — later
  commits here only touch this bank"**. The sha is then a true statement about
  the source tree rather than a claim about the repo tip.
- No source changed in this pass; `bun test` 27/27 and `tsc --noEmit` clean
  against the same tree.

## 2026-11-29 — ollama-cloud 400: `Alias.content` is a Go string; the wire is the host's choice

- **Symptom (purge-pro host, omp):** every `ollama-cloud` turn with the plugin
  enabled died `HTTP 400 from https://ollama.com/api/chat` /
  `json: cannot unmarshal array into Go struct field Alias.content of type string`.
  mistral-vibe through the same plugin was fine — its daemon shim flattens the
  body before the wire, so the failing shape never reached ollama.com.
- **Cause:** the host emits turns that came from a messages-style client as
  OpenAI-responses parts (`content:[{type:"input_text",text}]`).
  `toPlainContent` only collapses the host's own `text`/`image` blocks; an
  already-serialized `input_text` block falls through
  `partitionVisionContent2`'s `block.type === "text"` filter and is sent
  verbatim. `/api/chat` decodes `content` as a Go `string` → hard type error.
- **Measured acceptance of `[{type:"input_text"}]` (2026-11-29, live key):**
  `/api/chat` → 400 `cannot unmarshal array…`; `/v1/chat/completions` → 400
  `invalid message format` (it takes `{type:"text"}` parts and plain strings,
  **not** `input_text`); `/v1/responses` → **200** (its native part type).
  Do not repeat the assumption "OpenAI wire tolerant, native wire strict".
- **Fix shipped:** `flattenParts(content)` (exported) + a flatten pass at the
  top of `before_provider_request`, before the reminder strip — so the strip
  writes back into a string instead of a vanished block array. Text parts join
  with `\n`, images become `[image: <url>]`. Strings and non-arrays pass
  through, so the responses-wire path is untouched. `bun test` 29/29; the
  captured 400 body flattened returns 200 with a real completion.
- **The deeper finding:** the wire is not the plugin's decision.
  `ollamaCloudModelManagerOptions2` builds `ollama-cloud` rows with
  `api: "ollama-chat"` hard-coded; `OLLAMA_WIRE_API` only affects the **local**
  `ollama` provider the plugin registers. So the hosted provider — the one with
  the catalog and the `/login` key — always speaks `/api/chat`.
- **Cost of that wire:** same 7.2k stable prefix, second request:
  `/api/chat` reports `prompt_eval_cached_count: 0`;
  `/v1/chat/completions` and `/v1/responses` both report `cached_tokens: 7168`.
  The prompt *is* cached (latency drops, context is answered), the hosted
  native endpoint just does not report it — so `usage.cacheRead` is 0 and the
  plugin's meter reads "no reuse" on the provider where reuse is the point.
  UNRESOLVED against the recorded 94.4% live session; re-measure before
  quoting a hosted cache percentage.
- **Recommendation:** wire `ollama-cloud` to `openai-responses` (not
  completions — that still needs flattening). Full writeup, evidence and
  reproduction: **`docs/wire-choice.md`**.
- **Gotcha for any future patch in this repo:** the installed plugin is a
  **symlink** to this checkout (`~/.omp/plugins/node_modules/ollama-cache-pi` →
  `~/projects/ollama-cache-pi`), so edits take effect live — but they are also
  uncommitted and lost by a reinstall.
- **Gotcha:** `tsc --noEmit` is noise in this checkout (no `node_modules/`;
  ~149 pre-existing unresolved-module/implicit-any errors). `bun test` is the
  gate.

## 2026-11-29 — provider override: one `ollama-cloud`, hosted + local merged

User directive: the plugin must **override** the built-in `Ollama Cloud`
provider, not add a second `ollama` provider with two local rows and no names.
This reverses the 2026-11-27 rule ("never touch `ollama-cloud`"), so the reason
that rule existed had to be re-solved rather than ignored.

- **Why the old rule existed:** `applyExtension()` in omp's provider composer
  **replaces** a provider's entire model list whenever an extension supplies
  `models`. Overriding `ollama-cloud` with the handful of local rows deleted all
  62 hosted rows — the "ollama.com lost my models" symptom.
- **Why `/api/tags` cannot be the source:** the host expands the 25 wire names
  from `ollama.com/api/tags` into **62** catalog rows through a bundled
  reference map. A plugin that fetched `/api/tags` itself would silently shrink
  the catalog to 25 + locals. Diff measured: 37 rows exist only in the host
  (`gemma3:12b`, `glm-5`, `kimi-k2.5`, `qwen3-vl:235b`, …).
- **The correct source is the host's own cache:**
  `~/.omp/agent/models.db`, table `model_cache`, columns
  `provider_id/materialization_policy/authoritative/updated_at/models`, with
  `models` a JSON array of full model objects. Pick
  `order by authoritative desc, updated_at desc limit 1`. This is exactly what
  the picker would render, so the override becomes a rename + wire fix.
- **Refuse to register a partial catalog.** If the cache is unreadable, register
  nothing (the host's own rows stand) instead of local-rows-only, which would
  recreate the exact regression. Guard is `if (hosted.length === 0) return;` and
  it is covered by a test proven to fail when removed.
- **Registration in the factory needs the raw `/login` key.** `pi` has no
  `modelRegistry` (keys: `pi,extension,runtime,cwd,events,logger,typebox,
  arktype,zod,flagValues,pendingProviderRegistrations`), the registry has 0 rows
  at factory time, and `ctx.modelRegistry` is populated only from
  `session_start` (6281 rows; cloud=62). Registering `apiKey: "local"` on
  `ollama-cloud` **shadows the real credential** — measured `HTTP 401 from
  https://ollama.com/api/chat`. So `storedCloudKey()` reads
  `agent.db` → `auth_credentials` (provider `ollama-cloud`, `data.key`), with
  `OLLAMA_CLOUD_KEY` first. Reading the DB is the price of overriding the
  provider; `bun:sqlite` is available in the host runtime.
- **Per-model wire routing works:** `buildCustomModelOverlay2` honors
  `modelDef.api` and `modelDef.baseUrl`, so one provider serves
  `openai-responses` for hosted rows and `<ollama>/v1` for local ones. Verified
  live: hosted turn OK, local rows carry the local baseUrl.
- **Force the hosted wire.** The host cache stores `api: "ollama-chat"` on every
  hosted row, so copying the row silently kept the bad wire. `HOSTED_WIRE =
  "openai-responses"` is stamped per row (this is the fix the earlier bank
  called "upstream, not patchable" — it *is* patchable from an override).
- **Force names from `displayName()`.** The host cache stores `name` equal to
  the raw id for most rows (`beam`, `clef:27b`). Two ids can collapse to one
  label (`deepseek-v4-flash` vs `:0731`), so colliding labels get ` · <id>`.
  Result: 63 rows, 63 unique names.
- **`before_provider_request` fires for EVERY provider** — this was live damage,
  not theory. With no provider gate the hook flattened `tool_use`/`tool_result`
  parts to `""`/`"hi"` and appended an `<environment>` user turn to
  mistral-vibe conversations. Gate on `ctx.model.provider` (`ollama`,
  `ollama-cloud`, `ollama-*`); no resolvable model → leave the payload alone.
- **`flattenParts` must refuse unknown part types**, not stringify them away.
  Returning `undefined` for any `tool_use`/`tool_result`/`thinking` list is what
  makes it ollama-only by construction.
- **String content needs a writer.** `contentView()` returned a no-op setter for
  string content, so on a chat/completions wire `sanitizeText` ran, reported
  "changed", and the write went nowhere. Pass a `write` callback that assigns
  back to `message.content`. Same class of bug in the leading-turn scan: it read
  `items[0]`, which is the **system** row on a chat wire, so the reminder strip
  never ran — skip leading system rows.
- **`omp models --json` omits `api`/`baseUrl`** (they live in the provider
  config and matter at request time). Read the registered config, not the JSON
  listing, when checking wire routing.
- **Verification pattern that catches this class:** build the provider config
  through the real default export with a stub `pi`, then assert on
  `providers[0].cfg.models` — a live `omp models` call cannot show per-row api.

## 2026-11-29 (sync) — README caught up; verification summary

- **The README was stale in four places** and all four would have misled a fresh reader:
  it still claimed registration under `ollama`, a constant `local` key, "registration never
  touches `ollama-cloud`", and a 1.2 s cold-start probe gate. Rewritten to the merged
  `ollama-cloud` design. This is the second time docs and code drifted apart in this repo
  (the first time the README described the exact design that deleted the cloud catalog), so
  a provider-id or startup change must land in the README in the same commit.
- **Final gate:** `bun test` 34 pass / 0 fail. Live: `omp models` → `ollama-cloud (63)`,
  63 unique labels; hosted turn `ollama-cloud/deepseek-v4.1-flash` answers on
  `openai-responses` with the `/login` key. `tsc --noEmit` remains unusable without
  `node_modules/` (pre-existing, not a regression).
- **Not verified end-to-end:** the local half of the merged list still comes from the model
  mirror, because no ollama server runs on this device. A real server is the one open
  check: confirm local rows refresh past the mirror and route to `<OLLAMA_BASE_URL>/v1`.

## 2026-11-29 (2) — two recorded claims were wrong; both corrected and tested

Live checks (not the suite) overturned two things committed an hour earlier.

- **A registered `api` does NOT move the hosted wire.** omp's
  `ollamaCloudModelManagerOptions2` hard-codes `api: "ollama-chat"` on every
  hosted row, and registering the same provider with `api: "openai-responses"`
  (per provider, per model, or as `openai-completions` to prove it was not a
  name typo) changed nothing: `ctx.model.api` stayed `ollama-chat` and the
  request went to `https://ollama.com/api/chat`. So the earlier "the override
  can fix the hosted wire — the old 'upstream, not patchable' conclusion was
  wrong" entry was itself wrong. `HOSTED_WIRE` now states `ollama-chat` so the
  declared rows and the real requests agree, and `docs/wire-choice.md` keeps
  the evidence for the wire that *would* be better.
  - Diagnostic that settles this class of question in one run: log
    `ctx.model.api` + `ctx.model.baseUrl` from inside `before_provider_request`.
    `omp models --json` omits both, so it cannot answer it.
- **The credential is captured at factory time, and `/login` does not update
  it.** `/login` inserts a NEW `auth_credentials` row (and bumps `updated_at`);
  it does not replace one. Consequences found and fixed:
  - the query was `... where provider='ollama-cloud' limit 1`, i.e. whichever
    row SQLite visited first. Two valid rows existed here (ids 17 and 23) and
    the plugin could send the older one. Now:
    `and (disabled_cause is null or disabled_cause='') and credential_type='api_key'`
    `order by updated_at desc, id desc limit 1`.
  - the key became part of the registration signature and `session_start`
    re-registers, so a `/login` after startup takes effect without restarting
    omp. Regression test proven to fail when the key is dropped from the
    signature.
- **The plugin's key really is the one sent** — `OLLAMA_CLOUD_KEY=bogus` gives
  `HTTP 401 from https://ollama.com/api/chat`. That is the test to use before
  claiming the account path works.
- **`OMP_CONFIG_DIR` is NOT an omp variable** (it appears nowhere in the omp
  binary). It is only this plugin's own test seam, so a "no-credential profile"
  built by pointing `OMP_CONFIG_DIR` at a stripped `agent.db` tests the
  plugin's reader and nothing about omp's auth.
- **`omp plugin install github:...` can serve a cached tarball.** Right after a
  push it installed the PREVIOUS commit (verified with `rg -c 'wire local'` and
  `diff` against HEAD). Re-running the same install minutes later fetched the
  new one. Always diff the installed `extensions/` file against the repo HEAD
  after installing; a version string proves nothing while the package version
  is unchanged.
- **Cache measurement (the question that started this):** a 3-turn hosted
  session (`--session-dir`, `-c` between turns) reported
  `input/cacheRead` = `6489/10112`, `101/16512`, `113/16512` — reproduced
  twice. So prefix reuse works on the hosted wire even though it stays
  `ollama-chat`, because the request path does not depend on the api stamp.
  First-turn numbers vary run to run (the host's own prompt assembly), so
  compare turns 2..n, not turn 1 against the mean.

## 2026-11-29 (sync) — distribution: installed as a real copy, and how to reinstall

- **The three installs differ, and that changes the workflow.**
  - pi/omp: installed from GitHub as a **real directory** in
    `~/.omp/plugins/node_modules/ollama-cache-pi` (previously a symlink into the
    dev checkout). A local edit no longer takes effect until reinstalled.
  - `omp plugin uninstall ollama-cache-pi` works for the copy. It reported
    "not installed" for the symlinked local package, which is why the bank
    previously said to `rm` the link by hand.
- **Reinstall sequence** (verified twice this session):
  `rm -rf ~/.omp/plugins/node_modules/ollama-cache-pi && omp plugin install
  github:dumbzombies/ollama-cache-pi`, then
  `diff -q <installed>/extensions/ollama-cache.ts
  ~/projects/ollama-cache-pi/extensions/ollama-cache.ts`.
  The `diff` is the gate, not the printed version: the package version stayed
  `0.6.0` across four commits, so `✔ Installed ollama-cache-pi@0.6.0` proves
  nothing about which commit landed.
- **The install can serve a stale tarball.** Immediately after a push, install
  fetched the *previous* commit (caught by the `diff`); re-running the same
  command minutes later fetched the new one. Treat "install succeeded" and
  "installed the code I just pushed" as separate claims.
- **Two separate install roots exist and must not be confused.** The pi/omp
  plugin lives in `~/.omp/plugins/node_modules/`; the sibling ports live in
  `~/.config/opencode` and the hermes Docker image. Editing this repo changes
  neither of the ports.
- **`omp plugin doctor` is the cheap health gate** (10 ok / 0 warnings /
  0 errors here) and it exercises the extension's load path, so run it right
  after every reinstall alongside the `diff`.
- **Cached-tarball symptom to recognize:** `/ollama-usage` shows old text that
  the repo no longer contains (e.g. a wire line you just changed). That is the
  installed copy being behind HEAD, not a plugin bug.

## 2026-11-29 (3) — A/B: the plugin does NOT improve hosted cache hits

Direct question from the user ("does it properly extend speed / reduce cost for
`ollama-cloud`?"), so it was measured instead of asserted.

**Method:** 4 sessions per arm, 3 turns each (`--session-dir` + `-c`),
`ollama-cloud/deepseek-v4.1-flash`, summing `usage.input` and `usage.cacheRead`
from the session JSONL. Plugin toggled with `omp plugin enable/disable`.

| arm | input | cached | runs fully cached |
|---|---|---|---|
| plugin ON | 1188 | 198144 | 4/4 |
| plugin OFF | 1116 | 198144 | 4/4 |

**Identical.** Within a session omp already sends a byte-stable prefix, so the
plugin's canonicalization has nothing left to fix, and ollama.com caches it
either way. Tool-using turns also work and stay cached with the plugin
disabled, and no `http-400-requests` entries appear in either arm.

**Corollary about the 400s this plugin "fixed":** they are dated 2026-11-26/28
and no longer reproduce with the current omp either way. The most likely
reading is that the plugin itself CAUSED them — it pushed
`[{type:"input_text"}]` parts into a `messages` body that ollama decodes as a Go
string (`Alias.content`). The flatten/string fixes removed self-inflicted
breakage, not a pre-existing service bug. Do not credit them as a win.

**What the plugin actually delivers, verified:**
- 62 hosted rows render with human names instead of raw ids, plus the local
  models merged in — real, visible, no equivalent without the plugin.
- `/ollama-usage` adds the account block (`/api/balance` + `/api/usage?range=24h`),
  local server state, and cache/latency stats omp does not show.
- Prefix drift CAN break the cache across processes/date rollover (a new day or
  cwd is a new prefix); the plugin pins system text and sorts tools so the head
  is stable. Proven in isolation (`prefix stable across date+cwd change: true`),
  just not observable in the single-machine A/B above.
- Cost/speed on hosted: **no measurable change.**

**Implication for docs and the README:** do not claim cache or cost savings for
`ollama-cloud`. The honest pitch is named models + one merged list + usage
reporting, with cache stability as insurance that is hard to demonstrate.

## 2026-11-29 (4) — what ollama's endpoints actually offer for cost/perf

Probed the live API with a real key to answer "can we save money via an
endpoint?". Findings, with the numbers that justify them.

**Endpoint surface (authenticated):**
- `200` — `api/version` (reports `0.0.0`, useless), `api/tags`, `api/balance`,
  `api/usage`, `v1/models`.
- `200` on `/v1/responses` and `/v1/chat/completions`.
- `401` — `api/ps` (no server-side "loaded models" for the hosted service).
- `404` — `api/pricing`, `v1/pricing`, `api/plans`, `api/subscription`,
  `api/credits`, `api/entitlements`. **There is no pricing endpoint**, so
  per-model rates have to be derived from `usage_usd` ÷ tokens.
- `api/usage` accepts `range=24h|7d|30d` (30d silently equals 7d — the account
  history starts there), `scope=self|team`, and **`group_by=model`**, which adds
  a `groups[]` array to every bucket with `model`, `request_count`, `usage_usd`
  and token counts. `granularity` is rejected (it is derived from `range`).
- `v1/models` returns only 25 ids with no metadata — reaffirms that the 62-row
  catalog must come from omp's own cache, not this endpoint.

**`store` is a no-op.** `POST /v1/responses` with `store: true` returns
`"store": false` in the response body, so there is no server-side conversation
state / `previous_response_id` to exploit. Every turn must resend history.

**Cache reporting is endpoint-dependent, and `/api/chat` wins.** Same 4031-token
prompt sent to both:
- `/api/chat` → `prompt_eval_cached_count: 3968`
- `/v1/chat/completions` → `usage.prompt_tokens_details.cached_tokens: 3968`
Both report it, but only after the prefix is warm; a cold first call reports 0
on either. An earlier note in this bank said `/api/chat` reports 0 — that was a
cold-cache artifact, corrected here.

**Derived rates** (least squares over hourly/daily buckets, 3 unknowns:
uncached-in, cached-in, out, in $/M tokens):
- `deepseek-v4.1-flash:1017` — uncached $0.067-0.150/M, cached $0.003/M,
  output $0.61-1.07/M → **cached input is ~96-98% cheaper than uncached.**
- `beam` — $0.126/M, $0.015/M, $0.40/M → 88% cheaper.
- `mimo-v2.6-flash` — 98%; `gpt-oss:120b` — 90%; `glm-5.3-flash` — 80%.
So the cache already delivers most of the available saving, and the 24h account
is at 96-97.5% cached. Moving the hit rate to 99.5% would save ~40% in a
low-output window and ~10% over 7 days — real but small, and omp already gets
the cache without this plugin's help (see the A/B entry above).

**The actual cost driver is output tokens from reasoning models.**
7-day spend by model: `glm-5.3` $12.75 of $22.10 (58%) for only 222 requests at
$0.057 each; `glm-5.3-flash` $4.33 over 1307 requests; the rest is noise.
`glm-5.3` emits ~207 output tokens and ~500 thinking characters for a "2+2"
question.

**`think` is the lever, and it is undocumented behavior worth remembering:**
on `/api/chat`, `"think": false` collapses output on every reasoning model
tested — `glm-5.3` 131→8 tokens, `kimi-k3.1-pro` 68→8, `glm-5.3-flash` 98→8,
`deepseek-v4.1-flash` 34→9 — and `message.thinking` goes to 0.
Passing `think` as an effort STRING is mostly binary, not graded:
`"think":"low"` and `"think":"high"` both DISABLE thinking (out≈10),
`"think":"medium"` and `"think":"max"` ENABLE it (out≈124-149). Verified across
repeats. `reasoning_effort` is ignored entirely.
- omp never sends a `think` field (no occurrence in the binary), so hosted
  reasoning models always think at their default. A plugin could inject
  `think: false` for cheap turns, but that is a behavior change for the user,
  not a cache fix, so it was NOT implemented.

**Implemented instead (real, verified):** `/ollama-usage` now requests
`group_by=model` and lists the three costliest models with request counts and
share of spend. Live output:
`account: spend deepseek-v4.1-flash:1017 · $0.94 · 805 req · 64%` etc.
This is the one endpoint capability the plugin was leaving unused.

**Rejected:** `api/ps` for hosted (401), pricing endpoint (absent),
`store`/`previous_response_id` (ignored), team scope (works but this account is
self-only), 30d range (clamped to 7d).
