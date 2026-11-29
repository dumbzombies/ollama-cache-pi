/**
 * ollama-cache-pi — prefix-cache maximizer, usage meter and model naming for
 * omp's ollama provider.
 *
 * Ollama's prefix cache is automatic: it keys on the exact bytes of
 * system prompt + tool schemas + message prefix, and reports the hit as
 * `prompt_eval_cached_count` (omp records it as `usage.cacheRead`). This
 * plugin never memoizes responses, dedupes requests or wraps fetch. It only:
 *
 *   1. keeps the request bytes identical turn to turn — volatile reminder
 *      blocks and clock/cwd lines are moved out of the prefix and re-attached
 *      once at the tail, tool schemas are put in a fixed order, and the
 *      serialize-every-turn cost stays linear with a single plain
 *      JSON.stringify (no recursive key sorting of the whole context);
 *   2. asserts the serialized prefix is append-only and logs the first
 *      differing byte offset when it is not (diagnostics only);
 *   3. registers ollama models with human names ("DeepSeek V4.1 Flash (Ollama)")
 *      and real capabilities discovered from /api/show — probed once, cached in
 *      SQLite by omp and mirrored to a small file so a cold start is instant;
 *   4. meters usage in memory and serves `/ollama-usage`.
 *
 * Everything is in-process. No server, no child process, no port, no timer
 * that outlives the session: probes are abortable and aborted on
 * `session_shutdown`, caches are dropped there, and the only file written is
 * the model-name mirror.
 */

import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const VERSION = "0.6.0";

//#region wire + config

/** Marker identifying this plugin's injected environment item. */
const ENV_MARKER = "<environment>";
/** One probe per model, batched this wide (mobile CPU: keep sibling fetches few). */
const PROBE_CONCURRENCY = 6;
/** Per-request probe timeout; the host caps the whole discovery at 15 s. */
const PROBE_TIMEOUT_MS = 2500;
/** Model metadata cache: long enough to make a first token fast, short enough to see new tags. */
const PROBE_CACHE_MS = 5 * 60_000;
/** How long a cold start waits for model names before registering what it has. */
/** Server-shape probe cache for `/ollama-usage`. */
const SERVER_CACHE_MS = 3_000;
/** Statuses worth retrying on the cloud account API (mirrors mistral-vibe). */
const RETRY_STATUS = new Set([401, 403, 429, 500, 502, 503, 504]);
/** Total attempts per cloud endpoint (first try + retries). */
const MAX_ATTEMPTS = 3;

/** Verbose diagnostics to stderr, enabled by `OLLAMA_CACHE_DEBUG=1`. */
function debug(message: string): void {
	if (process.env.OLLAMA_CACHE_DEBUG !== "1") return;
	console.error(`[ollama-cache] ${message}`);
}

function ollamaBaseUrl(): string {
	const raw = process.env.OLLAMA_BASE_URL?.trim() || process.env.OLLAMA_HOST?.trim();
	if (!raw) return "http://127.0.0.1:11434";
	let url = raw.replace(/^tcp:\/\//i, "http://");
	if (!/^https?:\/\//i.test(url)) url = `http://${url}`;
	const authority = url.replace(/^https?:\/\//i, "");
	if (!/:\d+(\/|$)/.test(authority)) url = url.replace(/\/+$/, "") + ":11434";
	return url.replace(/\/+$/, "").replace(/\/(v1|api)$/i, "");
}

/** Wire omp already uses for ollama; override only if the server speaks another. */
function wireApi(): string {
	const value = process.env.OLLAMA_WIRE_API?.trim();
	return value && value.length > 0 ? value : "openai-responses";
}

/** Wire-specific compat, mirroring the mistral-vibe plugin's compat block.
 * ollama's Responses endpoint uses max_output_tokens (omp maps maxTokens
 * itself) and must not receive a store/reasoning_effort override; the
 * chat-completions endpoints take max_tokens. */
export function wireCompat(wire: string): Record<string, unknown> {
	if (wire === "openai-responses") return { supportsStore: false };
	if (wire === "openai-chat" || wire === "openai-completions")
		return { supportsStore: false, supportsReasoningEffort: true, maxTokensField: "max_tokens" };
	return { supportsStore: false };
}

/**
 * Values that mean "no credential" rather than a real one.
 *
 * `no-auth` is the placeholder this plugin registers under `ollama-cloud` so the
 * host's validation passes for a keyless local server; the registry then hands
 * that same value back from `getApiKeyForProvider`, which would be sent to
 * ollama.com as an account key and come back 401 instead of "no key set".
 */
const PLACEHOLDER_KEYS = new Set(["no-auth", "local", "missing", "none", "null", "undefined"]);

/** A credential worth using, or undefined for an empty/placeholder value. */
export function usableKey(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (trimmed.length === 0 || PLACEHOLDER_KEYS.has(trimmed.toLowerCase())) return undefined;
	return trimmed;
}

/** Cloud credential override for scripted use; /login is the primary source. */
function envKey(): string | undefined {
	return usableKey(process.env.OLLAMA_CLOUD_KEY);
}

/**
 * The `/login` credential for `ollama-cloud`, read the way the host stores it.
 *
 * Registration happens in the extension factory, before any model context
 * exists, so `getApiKeyForProvider` is unavailable there. Registering a
 * placeholder instead would SHADOW the real credential (measured: HTTP 401
 * from `https://ollama.com/api/chat`), so the stored key is read directly and
 * `OLLAMA_CLOUD_KEY` stays the scripted override.
 */
export function storedCloudKey(): string | undefined {
	const fromEnv = usableKey(process.env.OLLAMA_CLOUD_KEY);
	if (fromEnv) return fromEnv;
	let db: { query(sql: string): { get(): unknown }; close(): void } | undefined;
	try {
		const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
		const configDir = process.env.OMP_CONFIG_DIR?.trim() || join(homedir(), ".omp", "agent");
		db = new Database(join(configDir, "agent.db"), { readonly: true });
		// The newest usable credential, not an arbitrary row: `/login` appends a
		// new row instead of replacing one, so `limit 1` returned whichever row
		// SQLite happened to visit first and could send a stale (revoked) key.
		// A disabled row is skipped for the same reason.
		const row = db
			.query(
				"select data from auth_credentials where provider = 'ollama-cloud' " +
					"and (disabled_cause is null or disabled_cause = '') " +
					"and credential_type = 'api_key' order by updated_at desc, id desc limit 1",
			)
			.get() as { data?: string } | null;
		if (!row?.data) return undefined;
		const parsed: unknown = JSON.parse(row.data);
		return usableKey(rec(parsed)?.key);
	} catch (error) {
		debug(`cloud credential unreadable: ${String(error)}`);
		return undefined;
	} finally {
		db?.close();
	}
}

/** Account API host; `OLLAMA_CLOUD_URL` points it at a mirror or a test double. */
function cloudBase(): string {
	return (process.env.OLLAMA_CLOUD_URL?.trim() || "https://ollama.com").replace(/\/+$/, "");
}

function modelsCachePath(): string {
	const root = process.env.XDG_CACHE_HOME?.trim() || join(homedir(), ".cache");
	return join(root, "ollama-cache-pi", "models.json");
}

//#endregion

//#region text sanitation

type Rec = Record<string, unknown>;

function rec(value: unknown): Rec | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Rec) : undefined;
}

const REMINDER_OPEN = "<system-reminder>";
const REMINDER_CLOSE = "</system-reminder>";
const FENCE_LINE = /^\s*(```|~~~)/;
const REMINDER_NEEDLE = /<system-reminder>|current working directory|Today: \d{4}-\d{2}-\d{2}/;

/** A reminder block is volatile when it carries a clock or working directory. */
function reminderIsVolatile(block: string): boolean {
	return (
		/current working directory/i.test(block) ||
		/Today:\s*\d{4}-\d{2}-\d{2}/.test(block) ||
		/\bcwd\s*[:=]/i.test(block)
	);
}

/**
 * Whole lines that are regenerated per render and carry no user intent.
 *
 * Applied to SYSTEM text only: user-authored content is never rewritten
 * outside a `<system-reminder>` block, so a pasted log line like
 * `cost: 5` survives untouched.
 */
const VOLATILE_LINE = [
	/^\s*Today:\s*\d{4}-\d{2}-\d{2}\b.*$/i,
	/^\s*(?:current )?(?:working )?directory\s*[:=]\s*.+$/i,
	/^\s*cwd\s*[:=]\s*.+$/i,
	/^\s*(?:current )?(?:date|time)\s*[:=]\s*.+$/i,
	/^\s*(?:session|request)[-_ ]?id\s*[:=]\s*.+$/i,
	/^\s*(?:context (?:left|window|used))\b.*$/i,
	// omp toggles this on resume: present for one request, gone for the next,
	// and it sits at the head of the prompt, so it kills the entire prefix.
	/^\s*This session may have run before\..*$/i,
];

/** One multiline test of every line rule, so unchanged text skips the loop. */
const VOLATILE_LINE_GATE = new RegExp(VOLATILE_LINE.map(re => re.source).join("|"), "im");

interface SanitizeResult {
	text: string;
	changed: boolean;
}

/**
 * Remove volatile reminder blocks from `text`, collecting their original bytes.
 *
 * Fenced code is copied verbatim: a pasted `<system-reminder>` sample inside a
 * ``` block is content, not an injection point. When `lineRules` is set,
 * standalone volatile lines outside fences are dropped outright.
 */
export function sanitizeText(text: string, collect: string[], lineRules: boolean): SanitizeResult {
	if (!REMINDER_NEEDLE.test(text) && !(lineRules && VOLATILE_LINE_GATE.test(text))) {
		return { text, changed: false };
	}
	const lines = text.split("\n");
	const out: string[] = [];
	let changed = false;
	let fenced = false;
	let inReminder = false;
	let block: string[] = [];
	const flushReminder = () => {
		const body = block.join("\n");
		if (reminderIsVolatile(body)) {
			collect.push(body);
			changed = true;
		} else {
			out.push(...block);
		}
		block = [];
	};
	for (const line of lines) {
		if (!inReminder && FENCE_LINE.test(line)) {
			fenced = !fenced;
			out.push(line);
			continue;
		}
		if (fenced) {
			out.push(line);
			continue;
		}
		if (inReminder) {
			block.push(line);
			if (line.includes(REMINDER_CLOSE)) {
				inReminder = false;
				flushReminder();
			}
			continue;
		}
		const open = line.indexOf(REMINDER_OPEN);
		if (open !== -1) {
			const before = line.slice(0, open);
			if (before.trim()) out.push(before);
			const close = line.indexOf(REMINDER_CLOSE, open);
			if (close !== -1) {
				const body = line.slice(open, close + REMINDER_CLOSE.length);
				if (reminderIsVolatile(body)) {
					collect.push(body);
					changed = true;
				} else out.push(body);
				const after = line.slice(close + REMINDER_CLOSE.length);
				if (after.trim()) out.push(after);
			} else {
				inReminder = true;
				block.push(line.slice(open));
			}
			continue;
		}
		if (lineRules) {
			let hit = false;
			for (const re of VOLATILE_LINE) {
				if (re.test(line)) {
					// Drop the line outright: a fixed-width marker would still appear
					// and disappear together with the line it replaced, which is the
					// very instability we are here to remove.
					collect.push(line.trim());
					changed = true;
					hit = true;
					break;
				}
			}
			if (hit) continue;
		}
		out.push(line);
	}
	if (inReminder) flushReminder();
	if (!changed) return { text, changed: false };
	return { text: out.join("\n"), changed: true };
}

/** Text of a wire content value (string or block array) and a writer for it. */
interface ContentView {
	text: string;
	set(text: string): void;
}

/**
 * A readable/writable view of a message's content.
 *
 * Array content is mutated in place. String content can only be written back
 * through `write`, so every caller that may rewrite must supply one: without
 * it a chat/completions message silently ignores every sanitation pass.
 */
function contentView(content: unknown, write?: (next: string) => void): ContentView | undefined {
	if (typeof content === "string") {
		return {
			text: content,
			set: next => {
				write?.(next);
			},
		};
	}
	if (!Array.isArray(content)) return undefined;
	const texts: string[] = [];
	for (const block of content) {
		const part = rec(block);
		if (typeof part?.text === "string" && (part.type === "text" || part.type === "input_text")) texts.push(part.text);
	}
	return {
		text: texts.join("\n"),
		set(next: string) {
			// Rewrite the first text block and drop the rest: a strip that leaves a
			// blank first block would re-add the very bytes it removed once a later
			// caller joins them.
			const blocks = content
				.map((block, index) => ({ part: rec(block), index }))
				.filter(
					entry =>
						typeof entry.part?.text === "string" &&
						(entry.part.type === "text" || entry.part.type === "input_text"),
				);
			if (blocks.length === 0) return;
			if (next.length === 0) {
				for (const { index } of [...blocks].reverse()) content.splice(index, 1);
				return;
			}
			const first = blocks[0].part;
			if (first) first.text = next;
			for (const { index } of [...blocks].slice(1).reverse()) content.splice(index, 1);
		},
	};
}

/**
 * ollama.com's chat wire decodes `messages[].content` as a Go `string`; the
 * host serializes turns that came from a messages-style client as
 * OpenAI-responses parts (`[{type:"input_text",text}]`) and ollama answers
 * 400 `cannot unmarshal array into Go struct field Alias.content`.
 * Flatten text parts to one string, keeping images well-framed as data URIs.
 *
 * Returns undefined for anything it must not rewrite: non-arrays, and any
 * part list carrying a type outside text/image (`tool_use`, `tool_result`,
 * `thinking`, …). Serializing those to a string silently deletes them from a
 * foreign wire, so an unknown part aborts the whole flatten.
 */
export function flattenParts(content: unknown): string | undefined {
	if (!Array.isArray(content)) return undefined;
	const texts: string[] = [];
	const images: string[] = [];
	for (const block of content) {
		const part = rec(block);
		if (!part) return undefined;
		if ((part.type === "text" || part.type === "input_text" || part.type === "output_text") && typeof part.text === "string")
			texts.push(part.text);
		else if (part.type === "image_url" || part.type === "input_image") {
			const url = typeof part.image_url === "string" ? part.image_url : rec(part.image_url)?.url;
			if (typeof url === "string") images.push(`[image: ${url}]`);
			else return undefined;
		} else return undefined;
	}
	if (texts.length === 0 && images.length === 0) return "";
	return [...texts, ...images].join("\n");
}

//#endregion

//#region deterministic serialization

export function firstDiffOffset(prev: string, cur: string): number {
	const n = Math.min(prev.length, cur.length);
	for (let i = 0; i < n; i++) if (prev[i] !== cur[i]) return i;
	return n;
}

function toolName(tool: unknown): string {
	const t = rec(tool);
	if (!t) return "";
	if (typeof t.name === "string") return t.name;
	const fn = rec(t.function);
	return typeof fn?.name === "string" ? fn.name : "";
}

/** Stable order without copying when the array is already sorted. */
function sortedTools(tools: unknown[]): unknown[] {
	let sorted = true;
	for (let i = 1; i < tools.length; i++) {
		if (toolName(tools[i - 1]) > toolName(tools[i])) {
			sorted = false;
			break;
		}
	}
	return sorted ? tools : [...tools].sort((a, b) => (toolName(a) < toolName(b) ? -1 : toolName(a) > toolName(b) ? 1 : 0));
}

//#endregion

//#region ollama models

interface OllamaModel {
	id: string;
	name: string;
	reasoning: boolean;
	input: ("text" | "image")[];
	contextWindow: number;
	maxTokens: number;
	/** Per-model wire routing: hosted rows and local rows share one provider. */
	api?: string;
	baseUrl?: string;
	/** Hosted rows carry the host's own extras (omitMaxOutputTokens, compat, …). */
	extra?: Rec;
}

const BRAND: Record<string, string> = {
	gpt: "GPT",
	oss: "OSS",
	glm: "GLM",
	qwen: "Qwen",
	llama: "Llama",
	gemma: "Gemma",
	phi: "Phi",
	mistral: "Mistral",
	ministral: "Ministral",
	magistral: "Magistral",
	devstral: "Devstral",
	codestral: "Codestral",
	deepseek: "DeepSeek",
	qwq: "QwQ",
	qwen2: "Qwen",
	nomic: "Nomic",
	snowflake: "Snowflake",
	command: "Command",
	cogito: "Cogito",
	yi: "Yi",
	kimi: "Kimi",
	minimax: "MiniMax",
	nemotron: "Nemotron",
	lfm: "LFM",
	smollm: "SmolLM",
	smol: "Smol",
	tinyllama: "TinyLlama",
	starcoder: "StarCoder",
	codegemma: "CodeGemma",
	granite: "Granite",
	olmo: "OLMo",
	falcon: "Falcon",
	vicuna: "Vicuna",
	openchat: "OpenChat",
	aya: "Aya",
	exaone: "EXAONE",
	glm4: "GLM",
};

/**
 * Human name for an ollama model id, in the style of omp's bundled providers:
 * `deepseek-v4.1-flash-1017` → `DeepSeek V4.1 Flash (Ollama)`.
 *
 * A `:tag` is folded in unless it is a serving detail (`latest`, quantisation);
 * a trailing bare build number (`1017`, `2507`) is dropped; underscores split
 * like hyphens.
 */
export function displayName(id: string): string {
	const suffix = " (Ollama)";
	const base = id.includes("/") ? id.slice(id.lastIndexOf("/") + 1) : id;
	const colon = base.indexOf(":");
	const name = colon === -1 ? base : base.slice(0, colon);
	const tag = colon === -1 ? "" : base.slice(colon + 1);
	const TOKEN = /[a-z]+[0-9]*(?:\.[0-9]+)*|[0-9]+(?:\.[0-9]+)*[a-z]*/gi;
	const parts: string[] = [];
	for (const chunk of name.split(/[-_\s]+/)) if (chunk) parts.push(...(chunk.match(TOKEN) ?? []));
	if (tag && !/^(latest|f16|f32|fp16|fp32|bf16)$/i.test(tag)) parts.push(...(tag.match(TOKEN) ?? []));
	while (parts.length > 1 && /^\d{3,}$/.test(parts[parts.length - 1])) parts.pop();
	// `…-4-0` is a version: consecutive bare numbers read better as `4.0`.
	const tokens: string[] = [];
	for (const part of parts) {
		const previous = tokens[tokens.length - 1];
		if (previous && /^\d+(?:\.\d+)*$/.test(previous) && /^\d+$/.test(part)) tokens[tokens.length - 1] = `${previous}.${part}`;
		else tokens.push(part);
	}
	const words: string[] = [];
	for (const token of tokens) {
		const lower = token.toLowerCase();
		const brand = BRAND[lower];
		if (brand) words.push(brand);
		else if (/^\d/.test(token)) words.push(token.toUpperCase());
		else if (/^[a-z]/.test(token)) words.push(token[0].toUpperCase() + token.slice(1));
		else words.push(token);
	}
	const joined = words
		.join(" ")
		.replace(/\bGPT OSS\b/g, "GPT-OSS");
	return joined ? `${joined}${suffix}` : id;
}

function modelRecord(
	id: string,
	meta: { reasoning?: boolean; vision?: boolean; context?: number; maxTokens?: number } = {},
): OllamaModel {
	const contextWindow = meta.context && meta.context > 0 ? meta.context : 32_768;
	return {
		id,
		name: displayName(id),
		reasoning: meta.reasoning ?? false,
		input: meta.vision ? ["text", "image"] : ["text"],
		contextWindow,
		maxTokens: Math.min(meta.maxTokens ?? 32_768, 32_768, contextWindow),
	};
}

export function toProviderModel(model: OllamaModel) {
	return {
		id: model.id,
		name: model.name,
		reasoning: model.reasoning,
		// Effort ladder for omp's selector; omitted entirely for non-reasoning
		// models (mirrors the omp doc pattern and vibe's effortLadder).
		...(model.reasoning ? { thinking: { mode: "effort", efforts: ["low", "medium", "high"] } } : {}),
		input: model.input,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: model.contextWindow,
		maxTokens: model.maxTokens,
		...(model.api ? { api: model.api } : {}),
		...(model.baseUrl ? { baseUrl: model.baseUrl } : {}),
		...model.extra,
	};
}

/**
 * Wire the hosted catalog is served on — and it is NOT this plugin's choice.
 *
 * omp's `ollamaCloudModelManagerOptions2` hard-codes `api: "ollama-chat"` for
 * every hosted row, and a registered `api` does not override it: a live request
 * for a row registered as `openai-responses` still went to
 * `https://ollama.com/api/chat` (measured via the active model in
 * `before_provider_request`). Declaring the truth keeps the rows and the
 * request in agreement; `docs/wire-choice.md` records the consequence.
 */
const HOSTED_WIRE = "ollama-chat";

/** Host catalog location: omp's own model cache, read-only. */
function hostCachePath(): string {
	const configDir = process.env.OMP_CONFIG_DIR?.trim() || join(homedir(), ".omp", "agent");
	return join(configDir, "models.db");
}

/**
 * The host's own `ollama-cloud` catalog, in the order it would render.
 *
 * omp expands `/api/tags` through a bundled reference map (25 wire names → 62
 * catalog rows), so probing the API ourselves would REGRESS the catalog: the
 * rows the host knows but the API omits would vanish. The host persists its
 * answer in `models.db`; reading that keeps the exact set the user already has
 * and makes the override a pure rename + wire fix instead of a replacement.
 *
 * Returns [] when the cache is absent/unreadable — the caller then leaves the
 * provider alone rather than registering an empty catalog, which would delete
 * every hosted row.
 */
export function readHostCatalog(): OllamaModel[] {
	let db: { query(sql: string): { get(): unknown }; close(): void } | undefined;
	try {
		const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
		db = new Database(hostCachePath(), { readonly: true });
		const row = db
			.query(
				"select models from model_cache where provider_id = 'ollama-cloud' " +
					"order by authoritative desc, updated_at desc limit 1",
			)
			.get() as { models?: string } | null;
		if (!row?.models) return [];
		const parsed: unknown = JSON.parse(row.models);
		if (!Array.isArray(parsed)) return [];
		const models: OllamaModel[] = [];
		for (const entry of parsed) {
			const record = rec(entry);
			const id = typeof record?.id === "string" ? record.id : undefined;
			if (!record || !id) continue;
			const input = Array.isArray(record.input) && record.input.includes("image") ? ["text", "image"] : ["text"];
			models.push({
				id,
				// Names are re-derived below: the host stores the raw id for most
				// rows, which is the complaint this override exists to fix.
				name: displayName(id),
				reasoning: Boolean(record.reasoning),
				input: input as ("text" | "image")[],
				contextWindow: typeof record.contextWindow === "number" ? record.contextWindow : 32_768,
				maxTokens: typeof record.maxTokens === "number" ? record.maxTokens : 8_192,
				// The host pins `ollama-chat` for every hosted row. That wire is the
				// one that 400s on parts arrays and reports no cached tokens, so the
				// override routes them to `openai-responses` (docs/wire-choice.md).
				api: HOSTED_WIRE,
				baseUrl: typeof record.baseUrl === "string" ? record.baseUrl : undefined,
				extra: catalogExtras(record),
			});
		}
		return models;
	} catch (error) {
		debug(`host catalog unreadable: ${String(error)}`);
		return [];
	} finally {
		db?.close();
	}
}

/** Host fields worth carrying through the override (capabilities, compat). */
function catalogExtras(record: Rec): Rec {
	const extras: Rec = {};
	for (const key of ["thinking", "omitMaxOutputTokens", "compat", "identity", "requiresGlyphTokenization", "supportsAssistantPrefill", "supportsComputerUse"]) {
		if (key in record) extras[key] = record[key];
	}
	return extras;
}

function readModelMirror(): { models: OllamaModel[]; at: number } {
	try {
		const raw: unknown = JSON.parse(readFileSync(modelsCachePath(), "utf8"));
		const list = rec(raw)?.models;
		const at = typeof rec(raw)?.at === "number" ? Number(rec(raw)?.at) : 0;
		if (!Array.isArray(list)) return { models: [], at };
		const models = list.flatMap(entry => {
			const m = rec(entry);
			if (typeof m?.id !== "string" || !m.id) return [];
			return [
				{
					id: m.id,
					name: typeof m.name === "string" && m.name ? m.name : displayName(m.id),
					reasoning: m.reasoning === true,
					input: Array.isArray(m.input) && m.input.includes("image") ? (["text", "image"] as ("text" | "image")[]) : (["text"] as ("text" | "image")[]),
					contextWindow: typeof m.contextWindow === "number" && m.contextWindow > 0 ? m.contextWindow : 32_768,
					maxTokens: typeof m.maxTokens === "number" && m.maxTokens > 0 ? m.maxTokens : 32_768,
				},
			];
		});
		return { models, at };
	} catch (error) {
		debug(`model mirror unreadable: ${String(error)}`);
		return { models: [], at: 0 };
	}
}

function writeModelMirror(models: OllamaModel[]): void {
	try {
		const path = modelsCachePath();
		mkdirSync(dirname(path), { recursive: true });
		const body = JSON.stringify({ version: 1, at: Date.now(), models });
		let previous = "";
		try {
			previous = readFileSync(path, "utf8");
		} catch {
			/* first write */
		}
		if (previous === body) return;
		const tmp = `${path}.${process.pid}.tmp`;
		writeFileSync(tmp, body, "utf8");
		renameSync(tmp, path);
	} catch (error) {
		// A cache failure must never break a session; it is only worth a line
		// when someone asked for diagnostics.
		debug(`model mirror not written: ${String(error)}`);
	}
}

//#endregion

//#region ollama probing

interface ProbeState {
	models: OllamaModel[] | null;
	at: number;
	inFlight: Promise<OllamaModel[]> | null;
}

const probe: ProbeState = { models: null, at: 0, inFlight: null };
const controllers = new Set<AbortController>();

/** Test hook: signals of probes still in flight (empty when nothing is probing). */
export function probeSignalsForTests(): AbortSignal[] {
	return [...controllers].map(controller => controller.signal);
}

/** Abortable fetch with a hard deadline; the controller is tracked so shutdown can cancel it. */
async function fetchJson(path: string, init?: { method?: string; body?: unknown }): Promise<unknown> {
	const controller = new AbortController();
	controllers.add(controller);
	const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
	try {
		const response = await fetch(`${ollamaBaseUrl()}${path}`, {
			method: init?.method ?? "GET",
			headers: init?.body === undefined ? undefined : { "Content-Type": "application/json" },
			body: init?.body === undefined ? undefined : JSON.stringify(init.body),
			signal: controller.signal,
		});
		return response.ok ? await response.json() : undefined;
	} catch (error) {
		// A server that is down or slow is the normal case at startup; only an
		// explicit debug run records why the probe gave nothing back.
		debug(`probe ${path} failed: ${String(error)}`);
		return undefined;
	} finally {
		clearTimeout(timer);
		controllers.delete(controller);
	}
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
	const out = new Array<R>(items.length);
	let next = 0;
	await Promise.all(
		Array.from({ length: Math.min(limit, items.length) }, async () => {
			while (true) {
				const index = next++;
				if (index >= items.length) return;
				out[index] = await fn(items[index]);
			}
		}),
	);
	return out;
}

function contextFromShow(show: Rec | undefined): number | undefined {
	if (typeof show?.parameters === "string") {
		const match = show.parameters.match(/(?:^|\n)\s*num_ctx\s+(\d+)/);
		if (match) return Number(match[1]);
	}
	const info = rec(show?.model_info);
	if (!info) return undefined;
	for (const [key, value] of Object.entries(info)) {
		if ((key === "context_length" || key.endsWith(".context_length")) && typeof value === "number" && value > 0) {
			return value;
		}
	}
	return undefined;
}

/** Embedding/rerank models cannot chat; a tag entry for one is not a chat model. */
const NOT_CHAT = /(?:^|[^a-z])(?:embed|rerank)(?:$|[^a-z])/i;

/** `/api/tags` ids, in server order. */
function tagIds(tags: unknown): string[] {
	const entries = (rec(tags)?.models as unknown[] | undefined) ?? [];
	const ids: string[] = [];
	for (const entry of entries) {
		const item = rec(entry);
		const id = typeof item?.model === "string" ? item.model : typeof item?.name === "string" ? item.name : "";
		if (id) ids.push(id);
	}
	return ids;
}

/** Ids plus per-model capabilities from `/api/show`. One round trip per model, six at a time. */
async function fetchModels(): Promise<OllamaModel[]> {
	const ids = tagIds(await fetchJson("/api/tags"));
	const chat = ids.filter(id => !NOT_CHAT.test(id)).slice(0, 64);
	if (chat.length === 0) return [];
	const shows = await mapLimit(chat, PROBE_CONCURRENCY, async id => rec(await fetchJson("/api/show", { method: "POST", body: { model: id } })));
	return chat.map((id, index) => {
		const capabilities = Array.isArray(shows[index]?.capabilities)
			? (shows[index]?.capabilities as unknown[]).flatMap(cap => (typeof cap === "string" ? [cap.toLowerCase()] : []))
			: [];
		return modelRecord(id, {
			reasoning: capabilities.includes("thinking"),
			vision: capabilities.includes("vision"),
			context: contextFromShow(shows[index]),
		});
	});
}

/** Cached model list; one in-flight probe at a time so parallel callers cost one round trip. */
async function probeModels(): Promise<OllamaModel[]> {
	if (probe.models && Date.now() - probe.at < PROBE_CACHE_MS) return probe.models;
	if (probe.inFlight) return probe.inFlight;
	const run = fetchModels()
		.then(models => {
			if (models.length > 0 && models.length !== probe.models?.length) {
				probe.models = models;
				probe.at = Date.now();
				writeModelMirror(models);
			} else if (models.length > 0) {
				probe.at = Date.now();
			}
			return probe.models ?? [];
		})
		.catch(() => probe.models ?? []);
	probe.inFlight = run;
	try {
		return await run;
	} finally {
		if (probe.inFlight === run) probe.inFlight = null;
	}
}

//#region stats

interface Stats {
	requests: number;
	errors: number;
	turns: number;
	promptTokens: number;
	cachedTokens: number;
	outputTokens: number;
	cost: number;
	drift: number;
	lastDurationMs: number;
	lastTtftMs: number;
	lastOutputTokens: number;
	lastTurnAt: number;
}

function emptyStats(): Stats {
	return {
		requests: 0,
		errors: 0,
		turns: 0,
		promptTokens: 0,
		cachedTokens: 0,
		outputTokens: 0,
		cost: 0,
		drift: 0,
		lastDurationMs: 0,
		lastTtftMs: 0,
		lastOutputTokens: 0,
		lastTurnAt: 0,
	};
}

let stats = emptyStats();

function fmtCount(n: number): string {
	if (!Number.isFinite(n) || n <= 0) return "0";
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
	if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}k`;
	return String(Math.round(n));
}

function fmtBytes(n: number): string {
	if (!Number.isFinite(n) || n <= 0) return "0 B";
	const units = ["B", "KB", "MB", "GB", "TB"];
	let value = n;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit++;
	}
	return `${value.toFixed(unit >= 3 ? 1 : 0)} ${units[unit]}`;
}

interface ServerInfo {
	version?: string;
	loaded: Array<{ name: string; size?: number; expires?: string }>;
	base: string;
}

/** Account state from ollama.com, when an API key is configured. */
interface CloudInfo {
	/** Included-plan credit left and the allowance it belongs to. */
	plan?: { balance?: number; allowance?: number; until?: string };
	/** Purchased (unexpired) credits. */
	purchased?: number;
	/** Everything spendable now: plan remainder + purchased credits. */
	total?: number;
	/** Legacy session/weekly limits, when the plan reports them. */
	session?: { remainingPercent?: number; resetsAt?: string };
	weekly?: { remainingPercent?: number; resetsAt?: string };
	/** Rolling usage for the last 24 h. */
	usage?: { requests?: number; usd?: number; input?: number; cached?: number; output?: number };
	/** Top spenders in the window, costliest first. */
	models?: Array<{ id: string; requests: number; usd: number }>;
	/** Set when the account endpoint failed, so the report can say why. */
	error?: string;
}

function num(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Parse `/api/balance` + `/api/usage` into the report shape. Exported for tests. */
export function readCloudInfo(balance: unknown, usage: unknown): CloudInfo {
	const root = rec(balance);
	const included = rec(root?.included);
	const out: CloudInfo = {};
	if (included) {
		const plan = {
			balance: num(included.balance_usd),
			allowance: num(included.allowance_usd),
			until: typeof rec(included.period)?.until === "string" ? String(rec(included.period)?.until) : undefined,
		};
		if (plan.balance !== undefined || plan.allowance !== undefined) out.plan = plan;
		const session = rec(included.session);
		if (session) {
			out.session = {
				remainingPercent: num(session.remaining_percent),
				resetsAt: typeof session.resets_at === "string" ? session.resets_at : undefined,
			};
		}
		const weekly = rec(included.weekly);
		if (weekly) {
			out.weekly = {
				remainingPercent: num(weekly.remaining_percent),
				resetsAt: typeof weekly.resets_at === "string" ? weekly.resets_at : undefined,
			};
		}
	}
	const purchased = num(rec(root?.purchased)?.balance_usd);
	if (purchased !== undefined) out.purchased = purchased;
	// The balance endpoint reports the buckets separately; a user cares about
	// what they can spend right now, which is their sum.
	const spendable = (out.plan?.balance ?? 0) + (purchased ?? 0);
	if (out.plan?.balance !== undefined || purchased !== undefined) out.total = spendable;
	// `group_by=model` splits every bucket into `groups`, each naming a model and
	// its cost. Without it the report can only say "you spent $X" — the useful
	// question is which model spent it, and one expensive reasoning model can
	// dominate the bill while a cheap one serves most requests.
	const buckets = Array.isArray(rec(usage)?.buckets) ? (rec(usage)?.buckets as unknown[]) : [];
	const spend = new Map<string, { requests: number; usd: number }>();
	for (const bucket of buckets) {
		const groups = rec(bucket)?.groups;
		if (!Array.isArray(groups)) continue;
		for (const group of groups) {
			const row = rec(group);
			const id = typeof row?.model === "string" ? row.model : undefined;
			if (!id) continue;
			const previous = spend.get(id) ?? { requests: 0, usd: 0 };
			spend.set(id, {
				requests: previous.requests + (num(row?.request_count) ?? 0),
				usd: previous.usd + (num(row?.usage_usd) ?? 0),
			});
		}
	}
	if (spend.size > 0) {
		out.models = [...spend.entries()]
			.map(([id, value]) => ({ id, requests: value.requests, usd: value.usd }))
			.sort((a, b) => b.usd - a.usd);
	}
	const totals = rec(rec(usage)?.totals);
	if (totals) {
		out.usage = {
			requests: num(totals.request_count),
			usd: num(totals.usage_usd),
			input: num(totals.input_tokens),
			cached: num(totals.cached_input_tokens),
			output: num(totals.output_tokens),
		};
	}
	return out;
}

/** Cached account state; a key is required and the endpoints are rate limited. */
let cloudCache: { at: number; info: CloudInfo } | null = null;

/** Test hook: clear the account cache so a test starts with a cold read. */
export function resetCloudCacheForTests(): void {
	cloudCache = null;
}

export async function cloudInfo(key: string | undefined): Promise<CloudInfo> {
	// A placeholder is not a credential: asking ollama.com with one only earns a
	// 401 that reads like a rejected key.
	if (!usableKey(key)) return {};
	if (cloudCache && Date.now() - cloudCache.at < 60_000) return cloudCache.info;
	// Bounded retry with Retry-After (mirrors vibe's RETRY_STATUS/MAX_ATTEMPTS).
	// Returns the last HTTP status on a tagged failure so the error line can
	// name it; undefined only on network failure.
	const read = async (path: string): Promise<{ ok: unknown; status?: number }> => {
		for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), 4_000);
			try {
				const response = await fetch(`${cloudBase()}${path}`, {
					headers: { Authorization: `Bearer ${key}` },
					signal: controller.signal,
				});
				if (response.ok) return { ok: await response.json() };
				if (!RETRY_STATUS.has(response.status) || attempt === MAX_ATTEMPTS)
					return { ok: undefined, status: response.status };
				const retryAfter = Math.min((Number(response.headers.get("retry-after")) || 1) * 1000, 5_000);
				const { promise, resolve } = Promise.withResolvers<void>();
				setTimeout(resolve, retryAfter);
				await promise;
			} catch (error) {
				debug(`account ${path} unreachable: ${String(error)}`);
				return { ok: undefined };
			} finally {
				clearTimeout(timer);
			}
		}
		return { ok: undefined };
	};
	const [balance, usage] = await Promise.all([read("/api/balance"), read("/api/usage?range=24h&group_by=model")]);
	const info = readCloudInfo(balance.ok, usage.ok);
	if (balance.ok === undefined && usage.ok === undefined) {
		if (balance.status === 429 || usage.status === 429) {
			info.error = "account rate limited (HTTP 429) — try again in a minute";
			// Do not cache a rate limit: the next /ollama-usage retries fresh.
			cloudCache = null;
			return info;
		}
		info.error =
			balance.status !== undefined || usage.status !== undefined
				? `account HTTP ${balance.status ?? usage.status} (key rejected or endpoint down)`
				: "account endpoint unreachable or key rejected";
	}
	cloudCache = { at: Date.now(), info };
	return info;
}

function timeLeft(iso: string | undefined, now: number): string | undefined {
	if (!iso) return undefined;
	const at = Date.parse(iso);
	if (!Number.isFinite(at)) return undefined;
	const ms = at - now;
	if (ms <= 0) return "expired";
	const minutes = Math.round(ms / 60_000);
	if (minutes < 60) return `${minutes}m`;
	return `${Math.floor(minutes / 60)}h${minutes % 60 ? `${minutes % 60}m` : ""}`;
}

function shortId(id: string): string {
	const base = id.includes("/") ? id.slice(id.lastIndexOf("/") + 1) : id;
	return base;
}

/** Live server summary for `/ollama-usage`; cached for a few seconds. */
let serverCache: { at: number; info: ServerInfo } | null = null;

async function serverInfo(): Promise<ServerInfo> {
	if (serverCache && Date.now() - serverCache.at < SERVER_CACHE_MS) return serverCache.info;
	const [version, ps] = await Promise.all([fetchJson("/api/version"), fetchJson("/api/ps")]);
	const loaded = ((rec(ps)?.models as unknown[] | undefined) ?? []).flatMap(entry => {
		const m = rec(entry);
		const id = typeof m?.name === "string" ? m.name : typeof m?.model === "string" ? m.model : "";
		if (!id) return [];
		const size = typeof m?.size === "number" ? m.size : typeof m?.size_vram === "number" ? m.size_vram : undefined;
		const expires = typeof m?.expires_at === "string" ? m.expires_at : undefined;
		return [{ name: id, size, expires }];
	});
	const info: ServerInfo = {
		version: typeof rec(version)?.version === "string" ? String(rec(version)?.version) : undefined,
		loaded,
		base: ollamaBaseUrl(),
	};
	serverCache = { at: Date.now(), info };
	return info;
}

/** Render the `/ollama-usage` report. Exported for tests. */
export function formatUsage(
	stats0: Stats,
	server: ServerInfo,
	models: OllamaModel[],
	extra: { session?: string; now?: number; cloud?: CloudInfo; hasKey?: boolean } = {},
): string {
	const now = extra.now ?? Date.now();
	const lines = ["Ollama usage"];
	const serverBits = [server.base];
	if (server.version) serverBits.push(`v${server.version}`);
	serverBits.push(
		server.loaded.length === 0
			? "no model loaded"
			: `${server.loaded.length} model${server.loaded.length === 1 ? "" : "s"} loaded`,
	);
	lines.push(`server ${serverBits.join(" · ")}`);
	for (const model of server.loaded) {
		const bits = [shortId(model.name)];
		if (model.size) bits.push(fmtBytes(model.size));
		const left = timeLeft(model.expires, now);
		if (left) bits.push(`keep-alive ${left}`);
		lines.push(`loaded ${bits.join(" · ")}`);
	}
	if (models.length > 0) {
		const names = models.slice(0, 4).map(model => model.name.replace(/ \(Ollama\)$/, ""));
		lines.push(`catalog ${models.length} model${models.length === 1 ? "" : "s"} (${names.join(", ")}${models.length > 4 ? ", …" : ""})`);
	}

	// Account balance from ollama.com: the one number a cloud key cannot get
	// anywhere else in omp.
	const cloud = extra.cloud;
	if (cloud) {
		if (cloud.plan) {
			const plan = cloud.plan;
			const bits: string[] = [];
			if (plan.balance !== undefined) bits.push(`$${plan.balance.toFixed(2)} left`);
			if (plan.balance !== undefined && plan.allowance) {
				bits.push(`${((100 * plan.balance) / plan.allowance).toFixed(1)}% of $${plan.allowance.toFixed(0)}`);
			}
			if (plan.until) bits.push(`resets ${plan.until.split("T")[0]}`);
			if (bits.length > 0) lines.push(`account: plan ${bits.join(" · ")}`);
		}
		if (cloud.purchased !== undefined) lines.push(`account: credits $${cloud.purchased.toFixed(2)} purchased`);
		// Derived here as well as in readCloudInfo, so any caller that supplies
		// the buckets gets the total without knowing about the field.
		const total = cloud.total ?? (cloud.plan?.balance ?? 0) + (cloud.purchased ?? 0);
		if (cloud.plan?.balance !== undefined || cloud.purchased !== undefined || cloud.total !== undefined) {
			lines.push(`account: total $${total.toFixed(2)} available`);
		}
		if (cloud.session?.remainingPercent !== undefined) {
			lines.push(
				`account: session ${cloud.session.remainingPercent}% left${cloud.session.resetsAt ? ` · resets ${cloud.session.resetsAt.split("T")[0]}` : ""}`,
			);
		}
		if (cloud.weekly?.remainingPercent !== undefined) {
			lines.push(
				`account: weekly ${cloud.weekly.remainingPercent}% left${cloud.weekly.resetsAt ? ` · resets ${cloud.weekly.resetsAt.split("T")[0]}` : ""}`,
			);
		}
		if (cloud.usage) {
			const u = cloud.usage;
			const bits = [`${u.requests ?? 0} req`];
			if (u.usd !== undefined) bits.push(`$${u.usd.toFixed(4)}`);
			if (u.input !== undefined) bits.push(`${fmtCount(u.input)} in`);
			if (u.output !== undefined) bits.push(`${fmtCount(u.output)} out`);
			if (u.cached !== undefined && u.input) bits.push(`${Math.round((100 * u.cached) / u.input)}% cached`);
			lines.push(`account: 24h ${bits.join(" · ")}`);
		}
		// Cost is usually concentrated, so name the spenders rather than the tail.
		for (const model of (cloud.models ?? []).slice(0, 3)) {
			if (model.usd <= 0) continue;
			const share = cloud.usage?.usd ? Math.round((100 * model.usd) / cloud.usage.usd) : undefined;
			lines.push(
				`account: spend ${model.id} · $${model.usd.toFixed(2)} · ${fmtCount(model.requests)} req` +
					(share !== undefined ? ` · ${share}%` : ""),
			);
		}
		if (cloud.error) lines.push(`account: ${cloud.error}`);
	} else if (!extra.hasKey) {
		lines.push("account: no OLLAMA_CLOUD_KEY set and no /login credential (cloud balance unavailable)");
	}

	const prompt = stats0.promptTokens + stats0.cachedTokens;
	const hit = prompt > 0 ? (100 * stats0.cachedTokens) / prompt : 0;
	if (stats0.requests > 0) {
		lines.push(
			`requests ${stats0.requests} · errors ${stats0.errors} · turns ${stats0.turns} · prefix drift ${stats0.drift}`,
		);
	}
	if (prompt > 0) {
		lines.push(
			`prompt ${fmtCount(prompt)} tok · cached ${fmtCount(stats0.cachedTokens)} (${hit.toFixed(1)}%) · output ${fmtCount(stats0.outputTokens)} tok`,
		);
	}
	if (stats0.lastDurationMs > 0 && stats0.turns > 0) {
		const speed =
			stats0.lastOutputTokens > 0 ? (1000 * stats0.lastOutputTokens) / stats0.lastDurationMs : 0;
		lines.push(
			`last turn ${(stats0.lastDurationMs / 1000).toFixed(2)}s · ${speed.toFixed(1)} tok/s · ` +
				`first token ${Math.round(stats0.lastTtftMs)} ms · ${stats0.lastOutputTokens} tok out`,
		);
	}
	if (stats0.cost > 0) lines.push(`cost $${stats0.cost.toFixed(4)}`);
	if (extra.session) lines.push(`session ${extra.session}`);
	// Both wires in one line: the hosted rows are pinned to `ollama-chat` by the
	// host, the local rows use wireApi(). Reporting only the latter implied the
	// hosted traffic went there too.
	lines.push(`plugin ollama-cache ${VERSION} · wire local ${wireApi()} · hosted ${HOSTED_WIRE}`);
	if (stats0.requests === 0 && prompt === 0) lines.push("no requests yet this session — chat once, then run this again");
	return lines.join("\n");
}

//#endregion

//#region request canonicalization

interface WireContext {
	/** The item list carrying the conversation. */
	items: unknown[];
	/** Top-level system text (`instructions`) for the responses wire. */
	instructions?: { get(): string; set(value: string): void };
	/** True for a chat/completions wire, where `content` is a plain string. */
	stringContent: boolean;
}

function wireContext(payload: Rec): WireContext | undefined {
	const input = payload.input;
	if (Array.isArray(input)) {
		return {
			items: input,
			instructions:
				typeof payload.instructions === "string"
					? {
							get: () => String(payload.instructions ?? ""),
							set: value => {
								payload.instructions = value;
							},
						}
					: undefined,
			stringContent: false,
		};
	}
	const messages = payload.messages;
	if (Array.isArray(messages)) {
		const system = messages
			.map(rec)
			.find(message => message?.role === "system" || message?.role === "developer");
		return {
			items: messages,
			instructions: system
				? (() => {
						const view = contentView(system.content, next => {
							system.content = next;
						});
						return view ? { get: () => view.text, set: (value: string) => view.set(value) } : undefined;
					})()
				: undefined,
			stringContent: true,
		};
	}
	return undefined;
}

/**
 * Whether this request is going to ollama at all.
 *
 * `before_provider_request` fires for EVERY provider, so without this gate the
 * canonicalization pass rewrites other providers' payloads: parts arrays are
 * flattened (destroying `tool_use`/`tool_result`/`thinking`), system text is
 * stripped of lines that are not ours, and an `<environment>` user turn is
 * appended to a conversation that never asked for one. The host hands the
 * active model to every handler context, so `ctx.model.provider` is the
 * discriminator; when the runtime gives no model at all (tests, future hosts)
 * the request is left alone rather than guessed at.
 */
export function targetsOllama(ctx: unknown): boolean {
	const model = rec(rec(ctx)?.model);
	const provider = model?.provider;
	if (typeof provider !== "string" || provider.length === 0) return false;
	return provider === "ollama" || provider === "ollama-cloud" || provider.startsWith("ollama-");
}

function itemRole(item: unknown): string | undefined {
	const role = rec(item)?.role;
	return typeof role === "string" ? role : undefined;
}

function isEnvItem(item: unknown): boolean {
	const view = contentView(rec(item)?.content);
	return Boolean(view?.text.includes(ENV_MARKER));
}

function hasReminder(text: string): boolean {
	return text.includes(REMINDER_OPEN) && REMINDER_NEEDLE.test(text);
}

interface DriftState {
	model: string;
	/** System prompt + tools + message prefix, in the order ollama hashes them. */
	head: string;
	prefix: string;
}

//#endregion

/** Drift baselines of every live extension instance, for the test hook below. */
const driftResets = new Set<() => void>();

/** Test hook: drop every live extension's append-only baseline. */
export function resetDriftForTests(): void {
	for (const reset of driftResets) reset();
}

export default async function ollamaCacheExtension(pi: ExtensionAPI): Promise<void> {
	let drift: DriftState | null = null;
	const resetDrift = () => {
		drift = null;
	};
	driftResets.add(resetDrift);
	pi.on("session_shutdown", () => {
		driftResets.delete(resetDrift);
	});

	// One provider, one list: the built-in `ollama-cloud` row set is REPLACED
	// with the host's own hosted catalog (renamed by `displayName`) plus the
	// local server's models. Registering under `ollama` instead leaves two
	// half-populated providers in the picker, which is what this replaces.
	// A `models` list replaces a provider's catalog (`applyExtension`), so the
	// hosted rows must come from the host's own cache — see readHostCatalog.
	let registered = "";
	const localModels = () => {
		const probed = readModelMirror().models;
		return probed.map(model => ({ ...model, api: wireApi(), baseUrl: `${ollamaBaseUrl()}/v1` }));
	};
	const registerAll = async () => {
		const hosted = readHostCatalog();
		const local = localModels();
		// Never register a partial catalog. Hosted rows are the bulk of the list
		// and the reason the override exists; if the host cache cannot be read
		// (first run, wiped profile), registering local rows alone REPLACES the
		// hosted catalog and looks like "ollama.com lost my models" — the exact
		// regression this provider choice already caused once. Wait for a
		// readable catalog instead; the host's own rows stay untouched.
		if (hosted.length === 0) return;
		// Two ids can reduce to the same words (`deepseek-v4-flash` vs
		// `deepseek-v4-flash:0731`): the picker would show duplicate labels, so a
		// colliding row keeps its id in the name.
		const seen = new Map<string, number>();
		for (const model of hosted) seen.set(model.name, (seen.get(model.name) ?? 0) + 1);
		for (const model of hosted) {
			if ((seen.get(model.name) ?? 0) > 1) model.name = `${model.name} · ${model.id}`;
		}
		const apiKey = storedCloudKey();
		// The credential is part of the signature: `/login` replaces it, and the
		// registered provider would otherwise keep sending the key captured at
		// startup (a revoked key then 401s until the process restarts).
		const signature = [
			apiKey ? apiKey.slice(-8) : "no-key",
			...[...hosted, ...local].map(m => `${m.id}|${m.name}|${m.api}|${m.contextWindow}|${m.reasoning}|${m.input.length}`),
		].join("\n");
		if (signature === registered) return;
		try {
			pi.registerProvider("ollama-cloud", {
				name: "Ollama Cloud",
				// Provider-level default for rows that carry no api of their own.
				// Local rows override both fields (their `api` and `<ollama>/v1`);
				// the hosted `api` is the host's, not ours — see HOSTED_WIRE.
				baseUrl: cloudBase(),
				api: HOSTED_WIRE as never,
				compat: { supportsStore: false } as never,
				...(apiKey ? { apiKey } : {}),
				models: [...hosted, ...local].map(toProviderModel),
			} as never);
			registered = signature;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			pi.logger.warn(`[ollama-cache] could not register ollama-cloud models: ${message}`);
		}
	};

	// Names must be in place before the host renders its model list.
	await registerAll();
	// A local probe upgrades the rows once it settles; the hosted half is
	// already complete, so nothing waits on the server being up.
	void probeModels()
		.then(async models => {
			if (models.length === 0) return;
			writeModelMirror(models);
			await registerAll();
		})
		.catch(() => undefined);

	const onReset = () => {
		resetDrift();
		stats = emptyStats();
	};
	pi.on("session_start", async () => {
		onReset();
		// Pick up a credential added or replaced by `/login` in this process.
		await registerAll();
	});
	pi.on("session_switch", onReset);
	pi.on("session_branch", resetDrift);
	pi.on("session_tree", resetDrift);
	pi.on("session_compact", resetDrift);

	pi.on("session_shutdown", () => {
		// Nothing outlives the session: no timer, socket, listener or cached
		// baseline survives it. The model mirror is a plain file written earlier.
		for (const controller of controllers) controller.abort();
		controllers.clear();
		probe.models = null;
		probe.at = 0;
		probe.inFlight = null;
		serverCache = null;
		cloudCache = null;
		resetDrift();
	});

	// --- prefix canonicalization + append-only assert ---
	// This hook fires for every provider, so it must first establish that the
	// request is ours: rewriting another provider's payload flattens tool parts
	// and injects an `<environment>` turn into its conversation.
	pi.on("before_provider_request", (event, ctx) => {
		if (!targetsOllama(ctx)) return undefined;
		const payload = rec(event.payload);
		if (!payload) return undefined;
		const wire = wireContext(payload);
		if (!wire || wire.items.length === 0) return undefined;
		stats.requests++;

		const collect: string[] = [];
		let touched = false;

		// Part arrays on a messages wire are a client artifact, not ollama's
		// schema: flatten before anything else reads the content so the stripping
		// pass below writes back into a plain string.
		if (Array.isArray(payload.messages)) {
			for (const item of wire.items) {
				const message = rec(item);
				if (!message) continue;
				const flat = flattenParts(message.content);
				if (flat !== undefined) {
					message.content = flat;
					touched = true;
				}
			}
		}

		// System text: reset clock/cwd bytes to fixed placeholders, and drop the
		// trailing whitespace so equal prompts really are equal byte for byte.
		const system = wire.instructions;
		if (system) {
			const text = system.get();
			const result = sanitizeText(text, collect, true);
			const next = (result.changed ? result.text : text).trimEnd();
			if (next !== text) {
				system.set(next);
				touched = true;
			}
		}

		// Leading user/developer turn: only the injected reminder block moves.
		// On a chat wire the head is the system message (sometimes several), so
		// the first turn is the first item after them — reading `items[0]` there
		// found a system row and skipped the pass entirely.
		const leadIndex = wire.stringContent
			? wire.items.findIndex(item => {
					const role = itemRole(item);
					return role !== undefined && role !== "system";
				})
			: 0;
		const first = leadIndex >= 0 ? wire.items[leadIndex] : undefined;
		const firstRole = itemRole(first);
		if (firstRole === "user" || firstRole === "developer") {
			const message = rec(first);
			const view = contentView(message?.content, next => {
				if (message) message.content = next;
			});
			if (view && hasReminder(view.text)) {
				const result = sanitizeText(view.text, collect, false);
				if (result.changed) {
					view.set(result.text);
					touched = true;
				}
			}
		}

		// Fixed tool order (stable prefix; ollama hashes tools in order).
		if (Array.isArray(payload.tools) && payload.tools.length > 1) {
			const ordered = sortedTools(payload.tools as unknown[]);
			if (ordered !== payload.tools) {
				payload.tools = ordered;
				touched = true;
			}
		}

		// Prefix = everything below the newest real user item.
		let lastUser = -1;
		for (let i = wire.items.length - 1; i >= 0; i--) {
			if (itemRole(wire.items[i]) === "user" && !isEnvItem(wire.items[i])) {
				lastUser = i;
				break;
			}
		}

		const model = typeof payload.model === "string" ? payload.model : "";
		// ollama hashes model + system prompt + tools + messages, so drift is
		// checked over all four: a shrunken prompt invalidates everything after
		// it even when the message list itself never changed.
		// Items are joined without an enclosing array: a closed `[…]` never has a
		// longer prefix as its own prefix, so the append-only check would false-
		// positive on the very growth it expects every turn.
		const serializePrefix = (end: number) => wire.items.slice(0, end).map(item => JSON.stringify(item)).join("\u0000");
		const serializeHead = () =>
			JSON.stringify([model, wire.instructions?.get() ?? "", payload.tools ?? []]);
		const report = (kind: string, previous: string, current: string) => {
			stats.drift++;
			const offset = firstDiffOffset(previous, current);
			pi.logger.warn(
				`[ollama-cache] prefix changed without an append (${kind}) at byte ${offset} ` +
					`(prev ${previous.length}B, cur ${current.length}B, model ${model || "?"}): ` +
					JSON.stringify(current.slice(Math.max(0, offset - 40), offset + 60)),
			);
		};
		if (!drift || drift.model !== model) {
			drift = { model, head: serializeHead(), prefix: lastUser >= 0 ? serializePrefix(lastUser) : "" };
		} else {
			const head = serializeHead();
			if (head !== drift.head) report("system+tools", drift.head, head);
			if (lastUser >= 0) {
				const prefix = serializePrefix(lastUser);
				if (head === drift.head && !prefix.startsWith(drift.prefix)) report("messages", drift.prefix, prefix);
				drift = { model, head, prefix };
			} else {
				drift = { model, head, prefix: drift.prefix };
			}
		}

		// Re-attach what was stripped, once, at the tail. Skip when the newest
		// user turn already carries a reminder (omp appended a fresh one).
		if (collect.length > 0) {
			const block = `${ENV_MARKER}\n${[...new Set(collect)].join("\n")}\n</environment>`;
			const newestText = contentView(rec(wire.items[wire.items.length - 1])?.content)?.text ?? "";
			const alreadyShipped = wire.items.some(item => {
				const text = contentView(rec(item)?.content)?.text;
				return text !== undefined && text.startsWith(ENV_MARKER) && text === block;
			});
			// Only a value that differs from the one already in history is worth a
			// new turn: repeating identical bytes every request grows the context
			// and burns a cached read on nothing.
			if (!hasReminder(newestText) && !alreadyShipped) {
				// The chat wire takes `content` as a Go string: an `input_text` parts
				// array here is exactly the shape ollama answers 400 on.
				wire.items.push(
					wire.stringContent
						? { role: "user", content: block }
						: { role: "user", content: [{ type: "input_text", text: block }] },
				);
				touched = true;
			}
		}

		return touched ? payload : undefined;
	});

	// --- usage meter (silent: no per-turn banner) ---
	pi.on("turn_end", event => {
		const message = rec(event.message);
		if (message?.stopReason === "error" || typeof message?.errorMessage === "string") stats.errors++;
		const usage = rec(message?.usage);
		if (!usage) return;
		const cacheRead = typeof usage.cacheRead === "number" ? usage.cacheRead : 0;
		const input = typeof usage.input === "number" ? usage.input : 0;
		const output = typeof usage.output === "number" ? usage.output : 0;
		if (input + cacheRead + output === 0) return;
		stats.turns++;
		stats.promptTokens += input;
		stats.cachedTokens += cacheRead;
		stats.outputTokens += output;
		const cost = rec(usage.cost);
		if (typeof cost?.total === "number" && cost.total > 0) stats.cost += cost.total;
		stats.lastOutputTokens = output;
		stats.lastDurationMs = typeof message?.duration === "number" ? message.duration : 0;
		stats.lastTtftMs = typeof message?.ttft === "number" ? message.ttft : 0;
		stats.lastTurnAt = Date.now();
	});

	pi.registerCommand("ollama-usage", {
		description: "Show ollama usage (server, loaded models, prompt-cache hits, speed)",
		handler: async (_args: string, ctx) => {
			let server: ServerInfo = { base: ollamaBaseUrl(), loaded: [] };
			try {
				server = await serverInfo();
			} catch (error) {
				// Server down: still print local counters.
				debug(`server info unavailable: ${String(error)}`);
			}
			let models: OllamaModel[] = [];
			try {
				models = await probeModels();
			} catch (error) {
				// Keep the mirror-only view.
				debug(`model probe unavailable: ${String(error)}`);
			}
			let session: string | undefined;
			// Session totals persisted in the transcript, so a resumed session shows
			// what it already spent instead of zeroes from process start.
			let totals = stats;
			try {
				session = ctx?.sessionManager?.getSessionId?.();
				const persisted = ctx?.sessionManager?.getUsageStatistics?.();
				if (persisted && persisted.input + persisted.cacheRead + persisted.output > 0) {
					totals = {
						...stats,
						promptTokens: Math.max(stats.promptTokens, persisted.input),
						cachedTokens: Math.max(stats.cachedTokens, persisted.cacheRead),
						outputTokens: Math.max(stats.outputTokens, persisted.output),
						cost: Math.max(stats.cost, persisted.cost ?? 0),
					};
				}
			} catch (error) {
				// Host without a session manager.
				debug(`session statistics unavailable: ${String(error)}`);
			}
			// The /login credential for the built-in `ollama-cloud` provider is the
			// account key; OLLAMA_CLOUD_KEY stays as an override for scripted use.
			let key = envKey();
			if (!key) {
				try {
					key = usableKey(await ctx?.modelRegistry?.getApiKeyForProvider?.("ollama-cloud"));
				} catch (error) {
					// No stored credential, or it could not be refreshed.
					debug(`command key lookup failed: ${String(error)}`);
				}
			}
			let cloud: CloudInfo | undefined;
			try {
				cloud = key ? await cloudInfo(key) : undefined;
			} catch (error) {
				// Offline: the report still shows local counters.
				debug(`account info unavailable: ${String(error)}`);
			}
			const text = formatUsage(totals, server, models.length > 0 ? models : readModelMirror().models, {
				session,
				cloud,
				hasKey: Boolean(key),
			});
			if (ctx?.hasUI && ctx.ui?.notify) ctx.ui.notify(text, "info");
			else console.log(text);
		},
	});
}
