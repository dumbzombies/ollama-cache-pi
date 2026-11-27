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
