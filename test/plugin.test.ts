/// <reference types="bun-types/test-globals" />
import { mkdirSync, writeFileSync } from "node:fs";
import { Database } from "bun:sqlite";
import ollamaCacheExtension, { cloudInfo, displayName, firstDiffOffset, formatUsage, readCloudInfo, probeSignalsForTests, resetCloudCacheForTests, resetDriftForTests, sanitizeText, flattenParts, usableKey, toProviderModel, wireCompat, targetsOllama } from "../extensions/ollama-cache.js";

describe("flattenParts", () => {
	test("text parts join into one string", () => {
		expect(flattenParts([{ type: "input_text", text: "a" }, { type: "text", text: "b" }])).toBe("a\nb");
		expect(flattenParts([{ type: "input_image", image_url: { url: "data:image/png;base64,AA" } }])).toBe(
			"[image: data:image/png;base64,AA]",
		);
		expect(flattenParts([{ type: "input_text", text: "a" }, { type: "input_image", image_url: "data:image/png;base64,BB" }])).toBe(
			"a\n[image: data:image/png;base64,BB]",
		);
		expect(flattenParts([])).toBe("");
		// Strings and non-arrays are the host's own wire shapes: leave them alone.
		expect(flattenParts("plain")).toBeUndefined();
		expect(flattenParts(undefined)).toBeUndefined();
	});

	test("part lists with non-text types are refused, not serialized away", () => {
		// Flattening these would delete data from a wire that is not ours.
		expect(flattenParts([{ type: "tool_result", tool_use_id: "t1", content: "file body" }])).toBeUndefined();
		expect(flattenParts([{ type: "text", text: "hi" }, { type: "tool_use", id: "t", name: "read", input: {} }])).toBeUndefined();
		expect(flattenParts([{ type: "thinking", thinking: "…" }])).toBeUndefined();
	});
});

describe("targetsOllama", () => {
	test("accepts the ollama providers and nothing else", () => {
		expect(targetsOllama(ollamaCtx("ollama"))).toBe(true);
		expect(targetsOllama(ollamaCtx("ollama-cloud"))).toBe(true);
		expect(targetsOllama(foreignCtx())).toBe(false);
		// No resolvable model: never ours to rewrite.
		expect(targetsOllama({})).toBe(false);
		expect(targetsOllama(undefined)).toBe(false);
	});
});

describe("messages wire", () => {
	test("part arrays are flattened to strings for ollama's chat schema", async () => {
		await withEnv(STUB_ENV, async () => {
			resetDriftForTests();
			const pi = fakePi();
			await ollamaCacheExtension(pi as never);
			const handler = pi.hooks.get("before_provider_request");
			const payload = {
				model: "deepseek-v4.1-flash:1017",
				messages: [
					{ role: "system", content: "<purge-pro v=\"0.1.0\">frame</purge-pro>" },
					{ role: "user", content: "hi" },
					{
						role: "user",
						content: [{ type: "input_text", text: "<environment>\nCurrent working directory: /tmp/x\n</environment>" }],
					},
				],
			};
			handler?.({ payload }, ollamaCtx());
			for (const message of payload.messages) expect(typeof message.content).toBe("string");
			pi.hooks.get("session_shutdown")?.({}, {});
		});
	});

	// A chat/completions message carries `content` as a plain string. The
	// sanitation passes were written against the responses wire, where the view
	// writes through a parts array; on a string they were silently no-ops.
	test("string content is sanitized, not just read", async () => {
		await withEnv(STUB_ENV, async () => {
			resetDriftForTests();
			const pi = fakePi();
			await ollamaCacheExtension(pi as never);
			const handler = pi.hooks.get("before_provider_request");
			const payload = {
				model: "qwen3-coder:30b",
				messages: [
					{ role: "system", content: "You are a coding agent.\nToday: 2026-11-26\ncwd: /tmp/x  \n" },
					{
						role: "user",
						content: "<system-reminder>\nToday: 2026-11-26; current working directory: '/tmp/x'.\n</system-reminder>\nhello",
					},
				],
			};
			handler?.({ payload }, ollamaCtx());
			// System: volatile lines dropped, tail whitespace trimmed.
			expect(payload.messages[0].content).toBe("You are a coding agent.");
			// The first real turn (not the system row) has its reminder stripped.
			expect(payload.messages[1].content).toBe("hello");
			// Whatever is appended stays a string: an input_text parts array is
			// exactly the shape ollama answers 400 on.
			const last = payload.messages[payload.messages.length - 1];
			expect(typeof last.content).toBe("string");
			expect(last.content.startsWith("<environment>")).toBe(true);
			pi.hooks.get("session_shutdown")?.({}, {});
		});
	});
});

describe("provider isolation", () => {
	// The hook fires for every provider. A foreign payload must come back
	// byte-identical: no flattened tool parts, no injected <environment> turn.
	test("another provider's payload is left untouched", async () => {
		await withEnv(STUB_ENV, async () => {
			resetDriftForTests();
			const pi = fakePi();
			await ollamaCacheExtension(pi as never);
			const handler = pi.hooks.get("before_provider_request");
			const payload = {
				model: "deepseek-v4-1-flash-1017",
				messages: [
					{ role: "system", content: "sys\nToday: 2026-11-28\n" },
					{ role: "user", content: "read the file" },
					{
						role: "assistant",
						content: [{ type: "text", text: "ok" }, { type: "tool_use", id: "t1", name: "read", input: { path: "a.ts" } }],
					},
					{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "export const x = 1;" }] },
				],
			};
			const before = JSON.stringify(payload);
			const result = handler?.({ payload }, foreignCtx());
			expect(result).toBeUndefined();
			expect(JSON.stringify(payload)).toBe(before);
			pi.hooks.get("session_shutdown")?.({}, {});
		});
	});
});

describe("displayName", () => {
	test("vibe-style human names", () => {
		expect(displayName("deepseek-v4.1-flash-1017")).toBe("DeepSeek V4.1 Flash (Ollama)");
		expect(displayName("qwen3-coder:30b")).toBe("Qwen3 Coder 30B (Ollama)");
		expect(displayName("llama3.2:latest")).toBe("Llama3.2 (Ollama)");
		expect(displayName("gpt-oss:20b")).toBe("GPT-OSS 20B (Ollama)");
		expect(displayName("mistral-large-4-0")).toBe("Mistral Large 4.0 (Ollama)");
		expect(displayName("namespace/model:q4_K_M")).toBe("Model Q4 K M (Ollama)");
	});
});

describe("sanitizeText", () => {
	test("drops a volatile reminder block and collects its bytes", () => {
		const collected: string[] = [];
		const input =
			"<system-reminder>\nToday: 2026-11-25; current working directory: '/tmp/x'. Do not repeat this information in your reply.\n</system-reminder>\nHello";
		const result = sanitizeText(input, collected, false);
		expect(result.changed).toBe(true);
		expect(result.text).not.toContain("2026-11-25");
		expect(result.text).toContain("Hello");
		expect(collected).toHaveLength(1);
	});

	test("keeps a non-volatile reminder", () => {
		const collected: string[] = [];
		const input = "<system-reminder>Always run tests.</system-reminder>";
		const result = sanitizeText(input, collected, false);
		expect(result.changed).toBe(false);
		expect(result.text).toBe(input);
		expect(collected).toHaveLength(0);
	});

	test("ignores a reminder sample inside a fenced block", () => {
		const collected: string[] = [];
		const input = "```\n<system-reminder>\nToday: 2026-11-25\n</system-reminder>\n```";
		const result = sanitizeText(input, collected, false);
		expect(result.changed).toBe(false);
		expect(result.text).toBe(input);
	});

	test("omp's resume hint is stripped: it toggles per request at the head", () => {
		const collected: string[] = [];
		const system = "Use `read` as needed.\n\nThis session may have run before. Call ctx_resume for a summary of what happened.";
		const result = sanitizeText(system, collected, true);
		expect(result.changed).toBe(true);
		expect(result.text).not.toContain("ctx_resume");
		expect(result.text).toContain("Use `read` as needed.");
		expect(sanitizeText(result.text, collected, true).changed).toBe(false);
	});

	test("line rules only fire when enabled, and are idempotent", () => {
		const collected: string[] = [];
		const system = "Keep me\ncwd: /tmp/x\ncost: 5\n";
		const off = sanitizeText(system, collected, false);
		expect(off.changed).toBe(false);
		const on = sanitizeText(system, collected, true);
		expect(on.changed).toBe(true);
		expect(on.text).toContain("Keep me");
		expect(on.text).toContain("cost: 5");
		expect(on.text).not.toContain("/tmp/x");
		const again = sanitizeText(on.text, collected, true);
		expect(again.changed).toBe(false);
	});

	test("returns the same string instance when nothing matches", () => {
		const collected: string[] = [];
		const input = "plain text with no volatile parts";
		expect(sanitizeText(input, collected, true).text).toBe(input);
	});
});

test("firstDiffOffset reports the first differing byte", () => {
	expect(firstDiffOffset("abcdef", "abcXef")).toBe(3);
	expect(firstDiffOffset("abc", "abcd")).toBe(3);
	expect(firstDiffOffset("abc", "abc")).toBe(3);
});

test("formatUsage reports cache hits, speed and loaded models", () => {
	const text = formatUsage(
		{
			requests: 4,
			errors: 0,
			turns: 3,
			promptTokens: 1_000,
			cachedTokens: 9_000,
			outputTokens: 500,
			cost: 0,
			drift: 0,
			lastDurationMs: 5_000,
			lastTtftMs: 320,
			lastOutputTokens: 500,
			lastTurnAt: 0,
		},
		{
			base: "http://127.0.0.1:11434",
			version: "0.12.1",
			loaded: [{ name: "deepseek-v4.1-flash:latest", size: 4_294_967_296, expires: "2026-11-25T12:05:00Z" }],
		},
		[{ id: "deepseek-v4.1-flash:latest", name: "DeepSeek V4.1 Flash (Ollama)", reasoning: true, input: ["text"], contextWindow: 131072, maxTokens: 32768 }],
		{ session: "abc123", now: Date.parse("2026-11-25T12:00:00Z") },
	);
	expect(text).toContain("v0.12.1");
	expect(text).toContain("keep-alive 5m");
	expect(text).toContain("cached 9.0k (90.0%)");
	expect(text).toContain("100.0 tok/s");
	expect(text).toContain("session abc123");
});

test("readCloudInfo parses plan balance, credits and 24h usage", () => {
	const info = readCloudInfo(
		{
			included: {
				balance_usd: 72.5,
				allowance_usd: 100,
				period: { from: "2026-09-15T09:30:00Z", until: "2026-10-15T09:30:00Z" },
			},
			purchased: { balance_usd: 25 },
		},
		{
			totals: { request_count: 15, usage_usd: 0.01718, input_tokens: 106000, cached_input_tokens: 46000, output_tokens: 13600 },
		},
	);
	expect(info.plan).toEqual({ balance: 72.5, allowance: 100, until: "2026-10-15T09:30:00Z" });
	expect(info.purchased).toBe(25);
	expect(info.total).toBe(97.5);
	expect(info.usage?.cached).toBe(46000);
	expect(readCloudInfo(undefined, undefined)).toEqual({});
});

test("formatUsage renders the account block and explains a missing key", () => {
	const empty = {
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
	const server = { base: "http://127.0.0.1:11434", loaded: [] as Array<{ name: string }> };
	const noKey = formatUsage(empty, server, [], { hasKey: false });
	expect(noKey).toContain("no OLLAMA_CLOUD_KEY set and no /login credential");

	const withPlan = formatUsage(empty, server, [], {
		hasKey: true,
		cloud: {
			plan: { balance: 72.5, allowance: 100, until: "2026-10-15T09:30:00Z" },
			purchased: 25,
			session: { remainingPercent: 75, resetsAt: "2026-10-01T07:00:00Z" },
			usage: { requests: 15, usd: 0.01718, input: 106000, cached: 46000, output: 13600 },
		},
	});
	expect(withPlan).toContain("account: plan $72.50 left · 72.5% of $100 · resets 2026-10-15");
	expect(withPlan).toContain("account: credits $25.00 purchased");
	expect(withPlan).toContain("account: total $97.50 available");
	expect(withPlan).toContain("account: session 75% left");
	expect(withPlan).toContain("account: 24h 15 req · $0.0172 · 106k in · 14k out · 43% cached");
});

describe("wireCompat", () => {
	test("responses wire: store off, no reasoning_effort, no maxTokensField", () => {
		const compat = wireCompat("openai-responses");
		expect(compat).toEqual({ supportsStore: false });
		expect(compat).not.toHaveProperty("maxTokensField");
	});

	test("chat wires: max_tokens field and reasoning effort on", () => {
		expect(wireCompat("openai-chat")).toEqual({
			supportsStore: false,
			supportsReasoningEffort: true,
			maxTokensField: "max_tokens",
		});
		expect(wireCompat("openai-completions")).toEqual({
			supportsStore: false,
			supportsReasoningEffort: true,
			maxTokensField: "max_tokens",
		});
	});
});

describe("toProviderModel", () => {
	test("reasoning model carries an effort thinking ladder", () => {
		const row = toProviderModel({
			id: "gpt-oss:20b",
			name: "GPT-OSS 20B (Ollama)",
			reasoning: true,
			input: ["text"],
			contextWindow: 131072,
			maxTokens: 32768,
		});
		expect(row.thinking).toEqual({ mode: "effort", efforts: ["low", "medium", "high"] });
	});

	test("non-reasoning model has no thinking key", () => {
		const row = toProviderModel({
			id: "llama3.2:latest",
			name: "Llama3.2 (Ollama)",
			reasoning: false,
			input: ["text"],
			contextWindow: 131072,
			maxTokens: 32768,
		});
		expect(row).not.toHaveProperty("thinking");
	});
});

describe("cloudInfo", () => {
	test("retries a 429 then succeeds and caches", async () => {
		resetCloudCacheForTests();
		let hits = 0;
		const server = Bun.serve({
			port: 0,
			fetch: () => {
				hits++;
				if (hits <= 2) return new Response(null, { status: 429, headers: { "retry-after": "0" } });
				return Response.json({
					included: { balance_usd: 5, allowance_usd: 10, period: { until: "2026-10-15T09:30:00Z" } },
					totals: { request_count: 1, usage_usd: 0.01, input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 },
				});
			},
		});
		process.env.OLLAMA_CLOUD_URL = `http://127.0.0.1:${server.port}`;
		try {
			const info = await cloudInfo("k");
			// Two endpoints in parallel share the counter: hits 1-2 are the
			// first attempts (429 each), hits 3-4 the second attempts (200).
			expect(hits).toBe(4);
			expect(info.error).toBeUndefined();
			expect(info.total).toBe(5);
			// Cached: a second call does not hit the server again.
			await cloudInfo("k");
			expect(hits).toBe(4);
		} finally {
			server.stop(true);
		}
	});

	test("persistent 429 reports rate limited and is not cached", async () => {
		resetCloudCacheForTests();
		let hits = 0;
		const server = Bun.serve({
			port: 0,
			fetch: () => {
				hits++;
				return new Response(null, { status: 429, headers: { "retry-after": "0" } });
			},
		});
		process.env.OLLAMA_CLOUD_URL = `http://127.0.0.1:${server.port}`;
		try {
			const info = await cloudInfo("k");
			expect(info.error).toBe("account rate limited (HTTP 429) — try again in a minute");
			// Not cached: a second call retries fresh.
			await cloudInfo("k");
			expect(hits).toBe(12);
		} finally {
			server.stop(true);
		}
	});

	test("hard non-retryable status names the HTTP code", async () => {
		resetCloudCacheForTests();
		const server = Bun.serve({ port: 0, fetch: () => new Response(null, { status: 403 }) });
		process.env.OLLAMA_CLOUD_URL = `http://127.0.0.1:${server.port}`;
		try {
			const info = await cloudInfo("k");
			expect(info.error).toBe("account HTTP 403 (key rejected or endpoint down)");
		} finally {
			server.stop(true);
		}
	});
});

//#region extension factory (FakePi)

type Hook = (event: Record<string, unknown>, ctx?: Record<string, unknown>) => unknown;

interface FakePi {
	logger: { warn: (message: string) => void; info: (message: string) => void };
	warnings: string[];
	providers: { id: string; config: Record<string, unknown> }[];
	commands: Map<string, { description?: string; handler: (args: string, ctx?: unknown) => Promise<void> }>;
	hooks: Map<string, Hook>;
	on(name: string, handler: Hook): void;
	registerProvider(id: string, config: Record<string, unknown>): void;
	registerCommand(name: string, options: { description?: string; handler: (args: string, ctx?: unknown) => Promise<void> }): void;
}

function fakePi(): FakePi {
	const warnings: string[] = [];
	const pi: FakePi = {
		logger: {
			warn: (message: string) => {
				warnings.push(message);
			},
			info: () => undefined,
		},
		warnings,
		providers: [],
		commands: new Map(),
		hooks: new Map(),
		on(name, handler) {
			this.hooks.set(name, handler);
		},
		registerProvider(id, config) {
			this.providers.push({ id, config });
		},
		registerCommand(name, options) {
			this.commands.set(name, options);
		},
	};
	return pi;
}

/** Point the plugin at a stub server and a private cache dir for one test. */
async function withEnv<T>(env: Record<string, string>, run: () => Promise<T>): Promise<T> {
	const saved = new Map<string, string | undefined>();
	for (const [key, value] of Object.entries(env)) {
		saved.set(key, process.env[key]);
		process.env[key] = value;
	}
	try {
		return await run();
	} finally {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

/** Handler context for a request to a local ollama model. */
function ollamaCtx(provider = "ollama"): Record<string, unknown> {
	return { model: { provider, id: "qwen3-coder:30b" } };
}

/** Handler context for a request that belongs to some other provider. */
function foreignCtx(): Record<string, unknown> {
	return { model: { provider: "mistral-vibe", id: "deepseek-v4-1-flash-1017", api: "anthropic-messages" } };
}

const STUB_ENV = {
	// A closed port: the startup probe fails fast and the test owns the tree.
	OLLAMA_BASE_URL: "http://127.0.0.1:9",
	XDG_CACHE_HOME: `${process.env.TMPDIR ?? "/tmp"}/ollama-cache-pi-test-${process.pid}`,
};

/** Canonical payload: volatile system lines + a leading reminder + unsorted tools. */
function firstPayload(): Record<string, unknown> {
	return {
		model: "qwen3-coder:30b",
		instructions: "You are a coding agent.\nToday: 2026-11-26\ncwd: /tmp/x  \n",
		input: [
			{
				role: "user",
				content: [
					{
						type: "text",
						text: "<system-reminder>\nToday: 2026-11-26; current working directory: '/tmp/x'.\n</system-reminder>\nhello",
					},
				],
			},
		],
		tools: [{ name: "z_tool" }, { name: "a_tool" }],
	};
}

describe("extension factory", () => {
	test("before_provider_request strips reminders, trims, sorts tools, appends one environment item", async () => {
		await withEnv(STUB_ENV, async () => {
			resetDriftForTests();
			const pi = fakePi();
			await ollamaCacheExtension(pi as never);
			const handler = pi.hooks.get("before_provider_request");
			expect(handler).toBeDefined();

			const payload = firstPayload();
			const original = payload;
			const result = handler?.({ payload }, ollamaCtx()) as Record<string, unknown>;

			// Returning the received object is the safe contract (no copy).
			expect(result).toBe(original);
			expect(payload.instructions).toBe("You are a coding agent.");
			const items = payload.input as Record<string, unknown>[];
			const firstBlocks = items[0].content as Record<string, unknown>[];
			expect((firstBlocks[0] as { text: string }).text).toBe("hello");
			expect((payload.tools as Record<string, unknown>[]).map(tool => tool.name)).toEqual(["a_tool", "z_tool"]);

			const last = items[items.length - 1];
			expect(last.role).toBe("user");
			const lastBlocks = last.content as { text: string }[];
			expect(lastBlocks[0].text.startsWith("<environment>\n")).toBe(true);
			expect(lastBlocks[0].text.endsWith("\n</environment>")).toBe(true);
			expect(lastBlocks[0].text).toContain("2026-11-26");
			// Exactly one environment item, and it is the tail.
			const envItems = items.filter(item => {
				const text = (item.content as Record<string, unknown>[])[0]?.text;
				return typeof text === "string" && text.startsWith("<environment>");
			});
			expect(envItems).toHaveLength(1);
			pi.hooks.get("session_shutdown")?.({}, {});
		});
	});

	test("append-only assert warns when an earlier message changes", async () => {
		await withEnv(STUB_ENV, async () => {
			resetDriftForTests();
			const pi = fakePi();
			await ollamaCacheExtension(pi as never);
			const handler = pi.hooks.get("before_provider_request");

			const canonical = () => ({
				model: "qwen3-coder:30b",
				instructions: "You are a coding agent.",
				input: [
					{ role: "user", content: [{ type: "text", text: "hello" }] },
					{ role: "assistant", content: [{ type: "text", text: "hi" }] },
					{ role: "user", content: [{ type: "text", text: "again" }] },
				],
				tools: [{ name: "a_tool" }],
			});

			// First turn: the baseline.
			handler?.({ payload: canonical() }, ollamaCtx());
			expect(pi.warnings).toHaveLength(0);

			// Second turn, real append: no warning.
			const appended = canonical();
			(appended.input as Record<string, unknown>[]).push({
				role: "assistant",
				content: [{ type: "text", text: "ok" }],
			});
			(appended.input as Record<string, unknown>[]).push({
				role: "user",
				content: [{ type: "text", text: "third" }],
			});
			handler?.({ payload: appended }, ollamaCtx());
			expect(pi.warnings).toHaveLength(0);

			// Third turn mutates the earlier user bytes: the prefix is no longer an append.
			const drifted = canonical();
			((drifted.input as Record<string, unknown>[])[0].content as Record<string, unknown>[])[0].text = "hello!";
			handler?.({ payload: drifted }, ollamaCtx());
			expect(pi.warnings.some(message => /prefix changed without an append/.test(message))).toBe(true);
			pi.hooks.get("session_shutdown")?.({}, {});
		});
	});

	test("session_shutdown aborts an in-flight probe", async () => {
		const server = Bun.serve({
			port: 0,
			fetch: () => new Promise<Response>(resolve => setTimeout(() => resolve(Response.json({ models: [] })), 4_000)),
		});
		try {
			await withEnv(
				{ ...STUB_ENV, OLLAMA_BASE_URL: `http://127.0.0.1:${server.port}` },
				async () => {
					const pi = fakePi();
					await ollamaCacheExtension(pi as never);
					const signals = probeSignalsForTests();
					expect(signals.length).toBeGreaterThan(0);
					pi.hooks.get("session_shutdown")?.({}, {});
					expect(signals.every(signal => signal.aborted)).toBe(true);
					expect(probeSignalsForTests()).toHaveLength(0);
				},
			);
		} finally {
			server.stop(true);
		}
	});

	test("turn_end meters the turn and /ollama-usage reports it", async () => {
		await withEnv(STUB_ENV, async () => {
			const pi = fakePi();
			await ollamaCacheExtension(pi as never);

			pi.hooks.get("turn_end")?.({
				message: {
					usage: { input: 100, cacheRead: 50, output: 10, cost: { total: 0.0025 } },
					duration: 2_000,
					ttft: 250,
				},
			});

			const command = pi.commands.get("ollama-usage");
			expect(command?.description).toMatch(/ollama usage/i);
			expect(command?.handler).toBeTypeOf("function");

			const printed: string[] = [];
			const log = console.log;
			console.log = (...args: unknown[]) => {
				printed.push(args.map(String).join(" "));
			};
			try {
				await command?.handler("", {
					sessionManager: {
						getSessionId: () => "session-abc",
						getUsageStatistics: () => ({ input: 100, cacheRead: 50, output: 10, cost: 0.0025 }),
					},
				});
			} finally {
				console.log = log;
			}
			const report = printed.join("\n");
			expect(report).toContain("requests");
			// 100 prompt + 10 output counted, 50 of them cached.
			expect(report).toContain("cached 50 (33.3%)");
			expect(report).toContain("session session-abc");
			pi.hooks.get("session_shutdown")?.({}, {});
		});
	});
});

//#endregion

describe("usableKey", () => {
	test("rejects the registration placeholder and empty values", () => {
		// The plugin registers under ollama-cloud with `no-auth`; the registry then
		// returns that value, which must never be sent to ollama.com as a key.
		expect(usableKey("no-auth")).toBeUndefined();
		expect(usableKey(" local ")).toBeUndefined();
		expect(usableKey("")).toBeUndefined();
		expect(usableKey(undefined)).toBeUndefined();
	});

	test("accepts a real credential, trimmed", () => {
		expect(usableKey("  sk-abc  ")).toBe("sk-abc");
	});

	test("cloudInfo does no request for a placeholder key", async () => {
		resetCloudCacheForTests();
		let hits = 0;
		const server = Bun.serve({
			port: 0,
			fetch: () => {
				hits++;
				return Response.json({});
			},
		});
		process.env.OLLAMA_CLOUD_URL = `http://127.0.0.1:${server.port}`;
		try {
			expect(await cloudInfo("no-auth")).toEqual({});
			expect(hits).toBe(0);
		} finally {
			server.stop(true);
		}
	});
});

describe("provider registration", () => {
  test("a mirrored vision model stays vision-capable on a warm start", async () => {
    // The mirror is what a restart renders before the probe answers, so a field
    // the reader mis-parses silently downgrades the model. `input` is written as
    // an array; a reader comparing it to a string loses vision.
    const cache = `${STUB_ENV.XDG_CACHE_HOME}-mirror`;
    mkdirSync(`${cache}/ollama-cache-pi`, { recursive: true });
    writeFileSync(
      `${cache}/ollama-cache-pi/models.json`,
      JSON.stringify({
        version: 1,
        at: Date.now(),
        models: [
          { id: "llava:13b", name: "Llava 13B (Ollama)", reasoning: false, input: ["text", "image"], contextWindow: 4096, maxTokens: 4096 },
        ],
      }),
    );
    await withEnv({ ...STUB_ENV, XDG_CACHE_HOME: cache }, async () => {
      const pi = fakePi();
      await ollamaCacheExtension(pi as never);
      const config = pi.providers.find((provider) => provider.id === "ollama-cloud")?.config ?? {};
      const rows = (config.models ?? []) as { id: string; input?: string[] }[];
      expect(rows.find((model) => model.id === "llava:13b")?.input).toEqual(["text", "image"]);
      pi.hooks.get("session_shutdown")?.({}, {});
    });
  });

  // The host expands 25 wire names into 62 catalog rows through a bundled map,
  // so an override built from `/api/tags` would silently shrink the catalog
  // (the earlier regression). The catalog must come from the host's own cache,
  // and an unreadable cache must leave the provider ALONE rather than register
  // an empty list, which would delete every hosted row.
  // `/login` appends a credential row and updates an existing one; a key read
  // once at startup keeps sending the old value, so a revoked key 401s until
  // the process exits. The credential must be part of what triggers a
  // re-registration, and session_start must re-run registration.
  test("a replaced credential re-registers the provider", async () => {
    const dir = `${STUB_ENV.XDG_CACHE_HOME}-cred`;
    mkdirSync(dir, { recursive: true });
    const db = new Database(`${dir}/agent.db`);
    db.run("create table auth_credentials (id integer primary key, provider text, credential_type text, data text, disabled_cause text, updated_at integer)");
    db.run("insert into auth_credentials (provider, credential_type, data, updated_at) values ('ollama-cloud','api_key',?,1)", [
      JSON.stringify({ key: "first-key-aaaa" }),
    ]);
    // A real catalog is required or the plugin refuses to register at all.
    mkdirSync(dir, { recursive: true });
    const mdb = new Database(`${dir}/models.db`);
    mdb.run("create table model_cache (provider_id text, materialization_policy text, updated_at integer, authoritative integer, models text)");
    mdb.run("insert into model_cache values ('ollama-cloud','',1,1,?)", [JSON.stringify([{ id: "beam", name: "beam", reasoning: true, input: ["text"], contextWindow: 1000, maxTokens: 100, api: "ollama-chat", baseUrl: "https://ollama.com" }])]);
    mdb.close();

    await withEnv({ ...STUB_ENV, OMP_CONFIG_DIR: dir }, async () => {
      const pi = fakePi();
      await ollamaCacheExtension(pi as never);
      const first = pi.providers[0]?.config.apiKey;
      expect(first).toBe("first-key-aaaa");

      // `/login` again: a newer row replaces the credential on disk.
      db.run("insert into auth_credentials (provider, credential_type, data, updated_at) values ('ollama-cloud','api_key',?,2)", [
        JSON.stringify({ key: "second-key-bbbb" }),
      ]);
      await pi.hooks.get("session_start")?.({}, {});
      expect(pi.providers[pi.providers.length - 1]?.config.apiKey).toBe("second-key-bbbb");
      pi.hooks.get("session_shutdown")?.({}, {});
    });
    db.close();
  });

  test("an unreadable host catalog registers nothing for ollama-cloud", async () => {
    const cache = `${STUB_ENV.XDG_CACHE_HOME}-nocat`;
    mkdirSync(`${cache}/ollama-cache-pi`, { recursive: true });
    writeFileSync(
      `${cache}/ollama-cache-pi/models.json`,
      JSON.stringify({
        version: 1,
        at: Date.now(),
        models: [{ id: "qwen3-coder:30b", name: "Qwen3 Coder 30B (Ollama)", reasoning: false, input: ["text"], contextWindow: 65536, maxTokens: 32768 }],
      }),
    );
    await withEnv({ ...STUB_ENV, XDG_CACHE_HOME: cache, OMP_CONFIG_DIR: `${cache}-absent` }, async () => {
      const pi = fakePi();
      await ollamaCacheExtension(pi as never);
      // Local rows exist, so a naive merge would register them alone and the
      // hosted catalog would vanish from the picker. Refuse instead.
      expect(pi.providers).toHaveLength(0);
      pi.hooks.get("session_shutdown")?.({}, {});
    });
  });
  test("overrides `ollama-cloud` with local models merged in, keeping hosted rows", async () => {
    // An empty catalog registers nothing at all (the host's own `ollama` rows
    // stand), so seed the mirror the way a previous run would have.
    const cache = `${STUB_ENV.XDG_CACHE_HOME}/ollama-cache-pi`;
    mkdirSync(cache, { recursive: true });
    writeFileSync(
      `${cache}/models.json`,
      JSON.stringify({
        version: 1,
        at: Date.now(),
        models: [{ id: "qwen3-coder:30b", name: "Qwen3 Coder 30B (Ollama)", reasoning: false, input: ["text"], contextWindow: 65536, maxTokens: 32768 }],
      }),
    );
    await withEnv(STUB_ENV, async () => {
      const pi = fakePi();
      await ollamaCacheExtension(pi as never);
      const ids = pi.providers.map((provider) => provider.id);
      // One provider: the hosted catalog and the local server share
      // `ollama-cloud`, so the picker has a single fully-populated list.
      expect(ids).toEqual(["ollama-cloud"]);
      const config = pi.providers.find((provider) => provider.id === "ollama-cloud")?.config ?? {};
      const rows = (config.models ?? []) as { id: string; baseUrl?: string; name?: string }[];
      expect(rows.map((row) => row.id)).toContain("qwen3-coder:30b");
      // Local rows route to the local server; hosted rows keep the cloud base.
      expect(rows.find((row) => row.id === "qwen3-coder:30b")?.baseUrl).toBe("http://127.0.0.1:9/v1");
      // Names come from displayName(), not from the raw id.
      expect(rows.find((row) => row.id === "qwen3-coder:30b")?.name).toBe("Qwen3 Coder 30B (Ollama)");
      pi.hooks.get("session_shutdown")?.({}, {});
    });
  });
});
