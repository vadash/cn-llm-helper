import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthStorage, type AssistantMessage, type Model, type StreamOptions } from "@oh-my-pi/pi-ai";
import { CompactionCancelledError } from "@oh-my-pi/pi-agent-core/compaction";
import { getProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type {
	ExtensionActions,
	CompactOptions,
	ExtensionAgentIdentity,
	ExtensionContextActions,
	ExtensionUIContext,
	ProviderModelConfig,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { PluginManager } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/manager";
import * as paths from "@oh-my-pi/pi-utils";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import cnLlmHelper from "../src/index.ts";
import { createRetryStream } from "../src/retry.ts";
import { PAYLOAD_ROUTE } from "../src/state.ts";
import { Clock } from "./clock.ts";

const actions: ExtensionActions = {
	sendMessage: () => {},
	sendUserMessage: async () => {},
	appendEntry: () => {},
	setLabel: () => {},
	getActiveTools: () => [],
	getAllTools: () => [],
	setActiveTools: async () => {},
	getCommands: () => [],
	setModel: async () => false,
	getThinkingLevel: () => undefined,
	setThinkingLevel: () => {},
	getSessionName: () => undefined,
	setSessionName: async () => {},
};

const mainAgent: ExtensionAgentIdentity = { kind: "main", id: "Main", name: "main", depth: 0 };
const childAgent = (id: string, depth = 1): ExtensionAgentIdentity => ({
	kind: "sub", id, name: "task", depth, parentId: depth > 1 ? "child-a" : "Main",
});

function success(text = "ok"): Response {
	const item = {
		type: "message", id: "msg_test", role: "assistant", status: "completed",
		content: [{ type: "output_text", text, annotations: [] }],
	};
	const events = [
		{ type: "response.created", response: { id: "resp_test" } },
		{ type: "response.output_item.added", output_index: 0, item: { ...item, content: [], status: "in_progress" } },
		{ type: "response.content_part.added", output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
		{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text },
		{ type: "response.output_item.done", output_index: 0, item },
		{ type: "response.completed", response: { id: "resp_test", status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
	];
	return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

let root: string;
let auth: AuthStorage;
let registry: ModelRegistry;
let serial = 0;
let restoreConfigPaths: () => void;
const providerNames: string[] = [];
const runners: ExtensionRunner[] = [];
const servers: Array<Bun.Server<undefined>> = [];
const requests: AbortController[] = [];

interface SessionFixture {
	compactions: CompactOptions[];
	continuations: unknown[];
	runner: ExtensionRunner;
	manager: SessionManager;
	statuses: Array<string | undefined>;
	diagnostics: string[];
	diagnosticFields: unknown[];
	readonly status: string | undefined;
	select(model: Model): void;
	start(): Promise<void>;
	focus(target: { manager: SessionManager }, agentId?: string): Promise<void>;
	waitStatus(predicate: (text: string | undefined) => boolean): Promise<void>;
}

beforeAll(async () => {
	root = mkdtempSync(join(tmpdir(), "cn-helper-extension-"));
	const configPath = spyOn(paths, "getPluginsLockfile").mockReturnValue(join(root, "plugins.lock.json"));
	restoreConfigPaths = () => configPath.mockRestore();
	auth = await AuthStorage.create(join(root, "auth.db"));
	registry = new ModelRegistry(auth, join(root, "models.yml"), { ignoreLocalModelConfig: true });
});
beforeEach(async () => {
	await new PluginManager(root).setPluginSetting("cn-llm-helper", "snapcompact", true);
});
afterEach(async () => {
	for (const controller of requests.splice(0)) controller.abort();
	for (const runner of runners.splice(0)) await runner.emit({ type: "session_shutdown" });
	for (const server of servers.splice(0)) await server.stop(true);
	for (const provider of providerNames.splice(0)) registry.unregisterProvider(provider);
	rmSync(join(root, "plugins.lock.json"), { force: true });
	rmSync(join(root, ".omp"), { recursive: true, force: true });
});
afterAll(() => {
	restoreConfigPaths();
	auth.close();
	rmSync(root, { recursive: true, force: true });
});

function models(
	definitions: Array<{ name: string; id?: string; api?: Model["api"] }>,
	baseUrl = "http://127.0.0.1:1/v1",
	provider = `cn-lifecycle-${++serial}`,
): Model[] {
	providerNames.push(provider);
	registry.registerProvider(provider, {
		baseUrl, api: "openai-responses", apiKey: "local-test-only",
		models: definitions.map((definition, index): ProviderModelConfig => ({
			id: definition.id ?? `model-${index}`, name: definition.name, api: definition.api,
			reasoning: false, input: ["text"], contextWindow: 8192, maxTokens: 256,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		})),
	});
	const catalog = registry.getAll();
	return definitions.map((definition, index) => {
		const model = catalog.find(candidate => candidate.provider === provider && candidate.id === (definition.id ?? `model-${index}`));
		if (!model) throw new Error("Expected registered fixture model");
		return model;
	});
}

interface SessionOptions {
	seed?: (manager: SessionManager) => void;
	compact?: (options: CompactOptions, manager: SessionManager, runner: ExtensionRunner) => Promise<void>;
}

async function recordCompaction(manager: SessionManager, runner: ExtensionRunner, method: "snapcompact" | "soft" | "remote", firstKeptEntryId = manager.getBranch()[0]!.id): Promise<void> {
	const id = manager.appendCompaction("local summary", undefined, firstKeptEntryId, 1000, { method });
	const compactionEntry = manager.getEntry(id);
	if (compactionEntry?.type !== "compaction") throw new Error("Expected recorded compaction");
	await runner.emit({ type: "session_compact", compactionEntry, fromExtension: false });
}

function assistant(stopReason: AssistantMessage["stopReason"] = "stop", tools = 0): AssistantMessage {
	return {
		role: "assistant", api: "openai-responses", provider: "local", model: "test", timestamp: ++serial,
		stopReason, content: tools ? Array.from({ length: tools }, (_, index) => ({ type: "toolCall", id: `tool-${serial}-${index}`, name: "local", arguments: {} })) : [{ type: "text", text: "ok" }],
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	};
}

function seedTurns(manager: SessionManager, count: number): void {
	for (let index = 0; index < count; index++) manager.appendMessage(assistant());
}

async function complete(owner: SessionFixture, message = assistant()): Promise<void> {
	owner.manager.appendMessage(message);
	await owner.runner.emit({ type: "message_end", message });
	await owner.runner.emit({ type: "turn_end", turnIndex: 0, message, toolResults: [] });
}

function limitFailure(): AssistantMessage {
	return { ...assistant("error"), content: [], errorStatus: 400, errorMessage: "session_turn_limit_exceeded" };
}

async function session(model: Model, agent = mainAgent, interactive = agent.kind === "main", options: SessionOptions = {}): Promise<SessionFixture> {
	let selected = model;
	const statuses: Array<string | undefined> = [];
	const diagnostics: string[] = [];
	const diagnosticFields: unknown[] = [];
	const statusWaiters: Array<{ predicate: (text: string | undefined) => boolean; resolve: () => void }> = [];
	const runtime = new ExtensionRuntime();
	const extension = await loadExtensionFromFactory(pi => {
		const logger: typeof pi.logger = {
			...pi.logger,
			debug: () => {},
			warn: (message, fields) => { diagnostics.push(message); diagnosticFields.push(fields); },
			error: (message, fields) => { diagnostics.push(message); diagnosticFields.push(fields); },
		};
		Object.defineProperty(pi, "logger", { value: logger });
		cnLlmHelper(pi);
	}, root, new EventBus(), runtime, "cn-lifecycle-plugin");
	const manager = SessionManager.inMemory(root);
	options.seed?.(manager);
	const compactions: CompactOptions[] = [];
	const continuations: unknown[] = [];
	const runner = new ExtensionRunner([extension], runtime, root, manager, registry, undefined, undefined, undefined, undefined, agent);
	const context: ExtensionContextActions = {
		getModel: () => selected, isIdle: () => true, abort: () => {}, hasPendingMessages: () => false,
		shutdown: () => {}, getContextUsage: () => undefined, compact: async raw => {
			if (!raw || typeof raw === "string") throw new Error("Expected compaction options");
			compactions.push(raw);
			if (options.compact) await options.compact(raw, manager, runner);
			else await recordCompaction(manager, runner, raw.mode === "soft" ? "soft" : "snapcompact");
		},
		getSystemPrompt: () => [], getSkills: () => [], setSkillHidden: async () => {},
	};
	const ui: ExtensionUIContext = Object.create(runner.getUIContext());
	ui.setStatus = (key, text) => {
		if (key !== "cn-llm-helper") return;
		statuses.push(text);
		for (let index = statusWaiters.length - 1; index >= 0; index--) {
			if (statusWaiters[index]!.predicate(text)) statusWaiters.splice(index, 1)[0]!.resolve();
		}
	};
	runner.initialize({ ...actions, sendMessage: message => { continuations.push(message); } }, context, undefined, interactive ? ui : undefined, interactive ? "tui" : "print");
	runners.push(runner);
	await runner.emit({ type: "session_start" });
	return {
		runner, manager, statuses, diagnostics, diagnosticFields, compactions, continuations,
		get status() { return statuses.at(-1); },
		select(next: Model) { selected = next; },
		async start() { await runner.emitBeforeAgentStart("test", undefined, []); },
		async focus(target: { manager: SessionManager }, agentId?: string) {
			await runner.emit({ type: "agent_view_changed", sessionId: target.manager.getSessionId(), agentId, previousAgentId: undefined });
		},
		waitStatus(predicate: (text: string | undefined) => boolean) {
			if (predicate(statuses.at(-1))) return Promise.resolve();
			const { promise, resolve } = Promise.withResolvers<void>();
			statusWaiters.push({ predicate, resolve });
			return promise;
		},
	};
}

function upstream(handler: (payload: Record<string, unknown>, index: number) => Response | Promise<Response>) {
	const payloads: Array<Record<string, unknown>> = [];
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
		const payload = await request.json() as Record<string, unknown>;
		payloads.push(payload);
		return handler(payload, payloads.length);
	} });
	servers.push(server);
	return { url: `http://127.0.0.1:${server.port}/v1`, payloads };
}

function request(owner: SessionFixture, model: Model, options: StreamOptions = {}) {
	const stream = getProviderHooks(model.provider)?.stream;
	if (!stream) throw new Error("Expected lifecycle-registered provider stream");
	const cleanup = new AbortController();
	requests.push(cleanup);
	return stream(model, { messages: [{ role: "user", content: "local lifecycle test", timestamp: 1 }] }, {
		apiKey: "local-test-only", sessionId: `provider-${++serial}`, ...options,
		signal: options.signal ? AbortSignal.any([options.signal, cleanup.signal]) : cleanup.signal,
		onPayload: (payload, actualModel, signal) => owner.runner.emitBeforeProviderRequest(payload, actualModel, signal),
	});
}

it("registers Codex-only providers through the extension lifecycle without affecting an untagged model", async () => {
	const [tagged, plain] = models([{ name: "Direct [Codex]" }, { name: "Native" }]);
	const owner = await session(tagged!);
	const headers: Headers[] = [];
	for (const selected of [tagged!, plain!]) {
		const response = request(owner, selected, { fetch: (async (_input, init) => {
			headers.push(new Headers(init?.headers));
			return success("direct lifecycle");
		}) as NonNullable<StreamOptions["fetch"]> });
		expect((await response.result()).content).toContainEqual(expect.objectContaining({ text: "direct lifecycle" }));
	}
	expect(headers[0]!.get("user-agent")).toMatch(/^codex-tui\/\d+\.\d+\.\d+/);
	expect(headers[0]!.get("originator")).toBe("codex-tui");
	expect(headers[0]!.get("x-codex-turn-metadata")).not.toBeNull();
	expect(headers[1]!.has("x-codex-turn-metadata")).toBe(false);
	expect(headers[1]!.has("originator")).toBe(false);
	expect(owner.status).toBeUndefined();
});

function useClock(model: Model, clock: Clock): void {
	registry.registerProvider(model.provider, { stream: createRetryStream({ debug() {}, warn() {}, error() {} }, clock) });
}

describe("extension activation through native lifecycle", () => {
	for (const name of ["Sol [Retry]", "Sol [rEtRy]"]) {
		it(`enables literal display-name tag ${name} on arbitrary providers`, async () => {
			const [model] = models([{ name }]);
			const owner = await session(model!);
			expect(owner.status).toBe("Retries enabled · 10 min limit");
			const payload = await owner.runner.emitBeforeProviderRequest({ input: [] }, model);
			expect(payload).toMatchObject({ input: [], [PAYLOAD_ROUTE]: { sessionId: owner.manager.getSessionId(), agentId: "Main", kind: "main" } });
		});
	}
	for (const name of ["xingchi anyrouter", "Sol [INF]", "Sol [ Retry ]", "Sol Retry", "Sol [ Turn100 ]", "Sol Turn100"]) {
		it(`keeps ${name} native without a literal retry display tag`, async () => {
			const [model] = models([{ name, id: "[Retry]-identifier" }]);
			const owner = await session(model!);
			expect(owner.status).toBeUndefined();
			expect(getProviderHooks(model!.provider)?.stream).toBeUndefined();
			expect(await owner.runner.emitBeforeProviderRequest({ input: [] }, model)).toEqual({ input: [] });
		});
	}
	for (const provider of ["xingchi", "anyrouter"]) {
		it(`does not activate from provider ${provider} alone`, async () => {
			const [model] = models([{ name: "Untagged Sol" }], undefined, provider);
			const owner = await session(model!);
			expect(owner.status).toBeUndefined();
			expect(getProviderHooks(provider)?.stream).toBeUndefined();
			expect(await owner.runner.emitBeforeProviderRequest({ input: [] }, model)).toEqual({ input: [] });
		});
	}
	it("leaves unsupported tagged transport native and explains why", async () => {
		const [model] = models([{ name: "Astra [Retry]", api: "openai-completions" }]);
		const owner = await session(model!);
		expect(owner.status).toBeUndefined();
		expect(getProviderHooks(model!.provider)?.stream).toBeUndefined();
		expect(await owner.runner.emitBeforeProviderRequest({ messages: [] }, model)).toEqual({ messages: [] });
		expect(owner.diagnostics.join("\n")).toContain("openai-responses");
		expect(owner.diagnostics.join("\n")).toContain("unsupported transport");
	});
	it("does not stamp unsupported transport even when its provider has protected models", async () => {
		const [tagged, unsupported] = models([
			{ name: "Protected [Retry]" },
			{ name: "Unsupported [Retry]", api: "openai-completions" },
		]);
		const owner = await session(tagged!);
		expect(await owner.runner.emitBeforeProviderRequest({ messages: [] }, unsupported)).toEqual({ messages: [] });
		expect(owner.diagnostics.join("\n")).toContain("unsupported transport");
	});
	it("preserves configured models and strips composed route metadata before the wire", async () => {
		const wire = upstream(() => success());
		const [tagged, native] = models([{ name: "Sol [Retry]" }, { name: "Summarizer" }], wire.url);
		const owner = await session(tagged!);
		const selected = registry.getAll().filter(model => model.provider === tagged!.provider);
		expect(selected.map(model => model.name).sort()).toEqual(["Sol [Retry]", "Summarizer"].sort());
		const result = await request(owner, native!).result();
		expect(result.stopReason).toBe("stop");
		expect(wire.payloads[0]).not.toHaveProperty(PAYLOAD_ROUTE);
		expect(owner.status).toBeUndefined();
		await request(owner, tagged!).result();
		expect(owner.status).toBe("Retries enabled · 10 min limit");
		expect(wire.payloads.every(payload => !(PAYLOAD_ROUTE in payload))).toBe(true);
	});
	it("does not let untagged side requests hide the owning conversation", async () => {
		const wire = upstream(() => success());
		const [tagged, summary] = models([{ name: "Sol [Retry]" }, { name: "Summary" }], wire.url);
		const owner = await session(tagged!);
		for (const side of [{ parentSessionId: "parent-provider" }, { forkEffortControls: true }]) {
			await request(owner, summary!, side).result();
			expect(owner.status).toBe("Retries enabled · 10 min limit");
		}
	});
	it("uses actual sub identity even at depth zero and preserves the persisted route", async () => {
		const [model] = models([{ name: "Child [Retry]" }]);
		const owner = await session(model!, childAgent("clone", 0), true);
		expect(owner.statuses).toEqual([]);
		const payload = await owner.runner.emitBeforeProviderRequest({}, model);
		expect(payload).toEqual({ [PAYLOAD_ROUTE]: { sessionId: owner.manager.getSessionId(), agentId: "clone", kind: "sub" } });
	});
});

describe("main-owned focused status", () => {
	it("follows main-child-child-main and clears an unknown focused session", async () => {
		const [tagged, native] = models([{ name: "Sol [Retry]" }, { name: "Native" }]);
		const main = await session(tagged!);
		const first = await session(tagged!, childAgent("child-a"));
		const nested = await session(native!, childAgent("nested", 2));
		await main.focus(first, "child-a");
		expect(main.status).toBe("Retries enabled · 5 min limit");
		await main.focus(nested, "nested");
		expect(main.status).toBeUndefined();
		await main.focus(main);
		expect(main.status).toBe("Retries enabled · 10 min limit");
		await main.runner.emit({ type: "agent_view_changed", agentId: "unknown", previousAgentId: undefined, sessionId: "unknown-persisted-session" });
		expect(main.status).toBeUndefined();
		await first.start();
		expect(main.status).toBeUndefined();
		expect(first.statuses).toEqual([]);
		expect(nested.statuses).toEqual([]);
	});
	it("forgets the previous persisted identity when the same runner starts a new session", async () => {
		const [tagged] = models([{ name: "Sol [Retry]" }]);
		const main = await session(tagged!);
		const child = await session(tagged!, childAgent("child-a"));
		const previous = main.manager.getSessionId();
		await main.manager.newSession();
		await main.runner.emit({ type: "session_start" });
		expect(main.status).toBe("Retries enabled · 10 min limit");
		await main.runner.emit({ type: "agent_view_changed", sessionId: previous, agentId: "Main", previousAgentId: undefined });
		expect(main.status).toBeUndefined();
		await main.focus(child, "child-a");
		expect(main.status).toBe("Retries enabled · 5 min limit");
		await main.focus(main);
		expect(main.status).toBe("Retries enabled · 10 min limit");
	});
	it("uses the newly selected model on the next conversation start, without stealing child focus", async () => {
		const [tagged, native] = models([{ name: "Sol [Retry]" }, { name: "Native" }]);
		const main = await session(tagged!);
		const child = await session(tagged!, childAgent("child-a"));
		await main.focus(child, "child-a");
		main.select(native!);
		await main.start();
		expect(main.status).toBe("Retries enabled · 5 min limit");
		await main.focus(main);
		expect(main.status).toBeUndefined();
		main.select(tagged!);
		await main.start();
		expect(main.status).toBe("Retries enabled · 10 min limit");
	});
	it("clears status when native fallback selects an unintercepted or unsupported model", async () => {
		const [tagged] = models([{ name: "Sol [Retry]" }]);
		const [native] = models([{ name: "Native fallback" }]);
		const [unsupported] = models([{ name: "Tagged fallback [Retry]", api: "openai-completions" }]);
		const main = await session(tagged!);
		main.select(native!);
		await main.runner.emit({ type: "retry_fallback_applied", from: "primary", to: "native", role: "main" });
		expect(main.status).toBeUndefined();
		main.select(tagged!);
		await main.start();
		expect(main.status).toBe("Retries enabled · 10 min limit");
		main.select(unsupported!);
		await main.runner.emit({ type: "retry_fallback_applied", from: "primary", to: "unsupported", role: "main" });
		expect(main.status).toBeUndefined();
		expect(main.diagnostics.join("\n")).toContain("unsupported transport");
	});
	it("renders wait, requesting, and recovery from real provider activity for the focused child", async () => {
		const gate = Promise.withResolvers<Response>();
		const wire = upstream((_payload, index) => index === 1
			? new Response(JSON.stringify({ error: { message: "temporarily unavailable" } }), { status: 503 })
			: gate.promise);
		const [tagged] = models([{ name: "Sol [Retry]" }], wire.url);
		const main = await session(tagged!);
		const child = await session(tagged!, childAgent("child-a"));
		await main.focus(child, "child-a");
		const clock = new Clock(new Date(2026, 0, 1, 14, 31, 50).getTime());
		useClock(tagged!, clock);
		const result = request(child, tagged!).result();
		await main.waitStatus(text => text?.includes(" at ") === true);
		expect(main.status).toBe("Retry 1 at 14:32 · Retry window ends 14:36");
		await clock.advance(10_000);
		await main.waitStatus(text => text?.includes(" requesting ") === true);
		expect(main.status).toBe("Retry 1 requesting · Retry window ends 14:36");
		await main.focus(main);
		expect(main.status).toBe("Retries enabled · 10 min limit");
		await main.focus(child, "child-a");
		expect(main.status).toBe("Retry 1 requesting · Retry window ends 14:36");
		gate.resolve(success());
		expect((await result).stopReason).toBe("stop");
		expect(main.status).toBe("Retries enabled · 5 min limit");
		expect(child.statuses).toEqual([]);
	});
	it("keeps sibling requests and hooks alive when a child cancels and shuts down", async () => {
		const wire = upstream((_payload, index) => index >= 3 ? success() : new Response("{\"error\":{\"message\":\"busy\"}}", { status: 503 }));
		const [tagged, native] = models([{ name: "Sol [Retry]" }, { name: "Native", id: "native" }], wire.url);
		const main = await session(tagged!);
		const first = await session(tagged!, childAgent("child-a"));
		await main.focus(first, "child-a");
		const clock = new Clock(new Date(2026, 0, 1, 14, 31, 50).getTime());
		useClock(tagged!, clock);
		const cancellation = new AbortController();
		const firstResult = request(first, tagged!, { signal: cancellation.signal }).result();
		await main.waitStatus(text => text?.includes(" at ") === true);
		const sibling = await session(tagged!, childAgent("child-b"));
		useClock(tagged!, clock);
		await main.focus(sibling, "child-b");
		const siblingResult = request(sibling, tagged!).result();
		await main.waitStatus(text => text?.includes(" at ") === true);
		await first.runner.emit({ type: "session_shutdown" });
		cancellation.abort();
		expect((await firstResult).stopReason).toBe("aborted");
		expect(main.status).toBe("Retry 1 at 14:32 · Retry window ends 14:36");
		await main.focus(first, "child-a");
		expect(main.status).toBeUndefined();
		await main.focus(sibling, "child-b");
		expect(main.status).toBe("Retry 1 at 14:32 · Retry window ends 14:36");
		await clock.advance(10_000);
		expect((await siblingResult).stopReason).toBe("stop");
		expect(main.status).toBe("Retries enabled · 5 min limit");
		expect((await request(sibling, native!).result()).stopReason).toBe("stop");
		expect(main.status).toBeUndefined();
	});
});

describe("retained assistant turns through native lifecycle", () => {
	for (const content of [[], [{ type: "text" as const, text: " \n " }], [{ type: "thinking" as const, thinking: "unsigned reasoning" }]]) {
		it("does not count or compact empty stops that native recovery will discard", async () => {
			const [model] = models([{ name: "Sol [Turn100]" }]);
			const owner = await session(model!, mainAgent, true, { seed: manager => seedTurns(manager, 94) });
			await complete(owner, { ...assistant(), content });
			expect(owner.status).toBe("Turns 94/100 · Auto-compact at 95");
			expect(owner.compactions).toEqual([]);
			await recordCompaction(owner.manager, owner.runner, "remote", owner.manager.getBranch()[90]!.id);
			await complete(owner, { ...assistant(), content });
			expect(owner.status).toBe("Context compacted · waiting for next response");
			await complete(owner);
			expect(owner.status).toBe("Turns 5/100 · Auto-compact at 95");
		});
	}
	for (const [name, expected] of [
		["Sol [Turn100]", "Turns 4/100 · Auto-compact at 95"],
		["Astra [tUrN100] [rEtRy]", "Turns 4/100 · Auto-compact at 95 · Retries enabled (10 min)"],
		["Sol [Retry]", "Retries enabled · 10 min limit"],
		["Sol", undefined],
	] as const) {
		it(`restores history with independent tags on ${name}`, async () => {
			const [model] = models([{ name }]);
			const owner = await session(model!, mainAgent, true, { seed: manager => seedTurns(manager, 4) });
			expect(owner.status).toBe(expected);
			expect(owner.compactions).toEqual([]);
			expect(owner.continuations).toEqual([]);
		});
	}
	for (const name of ["Sol [Turn100]", "Astra [Retry] [Turn100]"]) {
		it(`leaves unsupported transport native for ${name}`, async () => {
			const [model] = models([{ name, api: "openai-completions" }]);
			const owner = await session(model!);
			expect(owner.status).toBeUndefined();
			expect(getProviderHooks(model!.provider)?.stream).toBeUndefined();
			expect(owner.diagnostics.join("\n")).toContain("unsupported transport");
		});
	}
	it("counts text and each parallel-tool response once, excluding failed and aborted attempts", async () => {
		const [model] = models([{ name: "Sol [Turn100]" }]);
		const owner = await session(model!);
		await complete(owner);
		await complete(owner, assistant("toolUse", 1));
		await complete(owner, assistant("toolUse", 10));
		await complete(owner, assistant("error"));
		await complete(owner, assistant("aborted"));
		expect(owner.status).toBe("Turns 3/100 · Auto-compact at 95");
	});
	it("uses the active branch, not abandoned responses or total transcript length", async () => {
		const [model] = models([{ name: "Sol [Turn100]" }]);
		const owner = await session(model!, mainAgent, true, { seed(manager) {
			seedTurns(manager, 5);
			const fork = manager.getLeafId()!;
			seedTurns(manager, 20);
			manager.branch(fork);
			seedTurns(manager, 3);
		} });
		expect(owner.status).toBe("Turns 8/100 · Auto-compact at 95");
		const early = owner.manager.getBranch()[1]!.id;
		owner.manager.branch(early);
		await owner.runner.emit({ type: "session_tree", newLeafId: early, oldLeafId: null });
		expect(owner.status).toBe("Turns 2/100 · Auto-compact at 95");
	});
	it("includes retained entries preceding a compaction record and ignores older reset history", async () => {
		const [model] = models([{ name: "Sol [Turn100]" }]);
		const owner = await session(model!, mainAgent, true, { seed(manager) {
			seedTurns(manager, 12);
			const retained = manager.getBranch()[8]!.id;
			manager.appendCompaction("summary", undefined, retained, 1000, { method: "snapcompact" });
			seedTurns(manager, 2);
		} });
		expect(owner.status).toBe("Turns 6/100 · Auto-compact at 95");
		owner.manager.appendResetBoundary();
		seedTurns(owner.manager, 3);
		await owner.runner.emit({ type: "session_clear" });
		expect(owner.status).toBe("Turns 3/100 · Auto-compact at 95");
		const retained = owner.manager.getBranch().at(-2)!.id;
		await recordCompaction(owner.manager, owner.runner, "soft", retained);
		await owner.runner.emit({ type: "session_start" });
		expect(owner.status).toBe("Turns 2/100 · Auto-compact at 95");
	});
	it("retains history across model switches and actual differently-tagged provider requests", async () => {
		const wire = upstream(() => success());
		const [both, turn, retry, native] = models([
			{ name: "Sol [Retry] [Turn100]" }, { name: "Sol [Turn100]" }, { name: "Sol [Retry]" }, { name: "Native" },
		], wire.url);
		const owner = await session(both!, mainAgent, true, { seed: manager => seedTurns(manager, 7) });
		await request(owner, retry!).result();
		expect(owner.status).toBe("Retries enabled · 10 min limit");
		await request(owner, turn!).result();
		expect(owner.status).toBe("Turns 7/100 · Auto-compact at 95");
		await request(owner, native!).result();
		expect(owner.status).toBeUndefined();
		owner.select(native!);
		await complete(owner);
		owner.select(both!);
		await owner.start();
		expect(owner.status).toBe("Turns 8/100 · Auto-compact at 95 · Retries enabled (10 min)");
	});
	it("does not compact a resumed threshold history merely by opening or starting it", async () => {
		const [model] = models([{ name: "Sol [Turn100]" }]);
		const owner = await session(model!, mainAgent, true, { seed: manager => seedTurns(manager, 97) });
		expect(owner.status).toBe("Turns 97/100 · Auto-compact at 95");
		await owner.start();
		expect(owner.compactions).toEqual([]);
		await complete(owner);
		await owner.waitStatus(text => text === "Context compacted · waiting for next response");
		expect(owner.compactions.map(options => options.mode)).toEqual(["snapcompact"]);
		expect(owner.continuations).toEqual([]);
	});
});

describe("provider identity after recorded compaction", () => {
	for (const name of ["Sol [Turn100]", "Sol [Turn100] [Codex]", "Sol [Turn100] [Codex] [Retry]"]) {
		for (const method of ["snapcompact", "soft"] as const) {
			it(`${name} rotates after ${method} while preserving local ownership and resume identity`, async () => {
				const [model] = models([{ name }]);
				const owner = await session(model!, mainAgent, true, { seed: manager => seedTurns(manager, 12) });
				const persisted = owner.manager.getSessionId();
				const native = "11111111-1111-4111-8111-111111111111";
				const cache = "22222222-2222-4222-8222-222222222222";
				const installation = "33333333-3333-4333-8333-333333333333";
				const turn = "44444444-4444-4444-8444-444444444444";
				const wire: Array<{ headers: Headers; body: Record<string, unknown> }> = [];
				const options: StreamOptions = { sessionId: native, promptCacheKey: cache,
					headers: { "Session-Id": native, "THREAD-ID": native, "X-Client-Request-Id": native,
						"X-Codex-Window-Id": `${native}:7`, "X-Keep": "unchanged",
						"X-Codex-Turn-Metadata": JSON.stringify({ session_id: native, thread_id: native,
							window_id: `${native}:7`, installation_id: installation, turn_id: turn, extra: "keep" }) },
					fetch: (async (_input, init) => {
						wire.push({ headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
						return success();
					}) as NonNullable<StreamOptions["fetch"]>,
				};
				const send = async (overrides: StreamOptions = {}) => {
					expect((await request(owner, model!, { ...options, ...overrides }).result()).stopReason).toBe("stop");
					return wire.at(-1)!;
				};
				expect((await send()).headers.get("session-id")).toBe(native);
				await recordCompaction(owner.manager, owner.runner, "remote");
				expect((await send()).headers.get("session-id")).toBe(native);
				await recordCompaction(owner.manager, owner.runner, method);
				const first = await send();
				const rotated = first.headers.get("session-id");
				expect(rotated).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
				expect(rotated).not.toBe(native);
				expect(rotated).not.toBe(persisted);
				for (const header of ["thread-id", "x-client-request-id"]) expect(first.headers.get(header)).toBe(rotated);
				expect(first.headers.get("x-codex-window-id")).toBe(`${rotated}:0`);
				expect(first.headers.get("x-keep")).toBe("unchanged");
				expect(JSON.parse(first.headers.get("x-codex-turn-metadata")!)).toMatchObject({
					session_id: rotated, thread_id: rotated, window_id: `${rotated}:0`,
					installation_id: installation, turn_id: turn, extra: "keep",
				});
				expect(first.body.prompt_cache_key).toBe(rotated);
				expect((await send()).headers.get("session-id")).toBe(rotated);
				await owner.runner.emit({ type: "session_start" });
				expect((await send()).headers.get("session-id")).toBe(rotated);
				const fresh = await send({ sessionId: cache });
				expect(fresh.headers.get("session-id")).not.toBe(rotated);
				await recordCompaction(owner.manager, owner.runner, method === "soft" ? "snapcompact" : "soft");
				expect((await send()).headers.get("session-id")).not.toBe(rotated);
				expect(owner.manager.getSessionId()).toBe(persisted);
				expect(wire.every(request => !(PAYLOAD_ROUTE in request.body))).toBe(true);
				expect(options.headers!["Session-Id"]).toBe(native);
			});
		}
	}
	for (const cancelled of [false, true]) {
		it(`does not rotate after ${cancelled ? "cancelled" : "failed"} compaction`, async () => {
			const [model] = models([{ name: "Sol [Turn100] [Codex]" }]);
			const owner = await session(model!, mainAgent, true, {
				seed: manager => seedTurns(manager, 94), compact: async () => {
					throw cancelled ? new CompactionCancelledError() : new Error("summary failed");
				},
			});
			const identities: string[] = [];
			const options: StreamOptions = { sessionId: "11111111-1111-4111-8111-111111111111", fetch: (async (_input, init) => {
				identities.push(new Headers(init?.headers).get("session-id")!);
				return success();
			}) as NonNullable<StreamOptions["fetch"]> };
			await request(owner, model!, options).result();
			await complete(owner);
			await owner.waitStatus(text => text === "Turns 95/100 · Auto-compact at 95");
			await request(owner, model!, options).result();
			expect(identities).toEqual([options.sessionId!, options.sessionId!]);
		});
	}
	it("keeps untagged summaries and side requests native after compaction", async () => {
		const [tagged, plain] = models([{ name: "Sol [Turn100] [Codex]" }, { name: "Summary" }]);
		const owner = await session(tagged!, mainAgent, true, { seed: manager => seedTurns(manager, 12) });
		await recordCompaction(owner.manager, owner.runner, "soft");
		const native = "11111111-1111-4111-8111-111111111111";
		const cache = "22222222-2222-4222-8222-222222222222";
		const wire: Array<{ headers: Headers; body: Record<string, unknown> }> = [];
		const options: StreamOptions = { sessionId: native, promptCacheKey: cache, fetch: (async (_input, init) => {
			wire.push({ headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
			return success();
		}) as NonNullable<StreamOptions["fetch"]> };
		for (const side of [{ parentSessionId: cache }, { forkEffortControls: true }]) {
			expect((await request(owner, tagged!, { ...options, ...side }).result()).stopReason).toBe("stop");
			expect(wire.at(-1)!.headers.get("thread-id")).toBe(native);
			expect(wire.at(-1)!.body.prompt_cache_key).toBe(cache);
		}
		owner.select(plain!);
		expect((await request(owner, plain!, options).result()).stopReason).toBe("stop");
		expect(wire.at(-1)!.body.prompt_cache_key).toBe(cache);
		expect(wire.at(-1)!.headers.has("x-codex-turn-metadata")).toBe(false);
	});
});

describe("foreground compaction and lazy retained refresh", () => {
	it("waits for the tool batch, compacts 94 plus ten parallel tools as 95, and lazily refreshes to 24", async () => {
		const [model] = models([{ name: "Sol [Turn100] [Retry]" }]);
		const gate = Promise.withResolvers<void>();
		const owner = await session(model!, mainAgent, true, {
			seed: manager => seedTurns(manager, 94),
			async compact(_options, manager, runner) {
				await gate.promise;
				await recordCompaction(manager, runner, "snapcompact", manager.getBranch()[72]!.id);
			},
		});
		const batch = assistant("toolUse", 10);
		owner.manager.appendMessage(batch);
		await owner.runner.emit({ type: "message_end", message: batch });
		expect(owner.status).toBe("Turns 94/100 · Auto-compact at 95 · Retries enabled (10 min)");
		expect(owner.compactions).toEqual([]);
		await owner.runner.emit({ type: "turn_end", turnIndex: 0, message: batch, toolResults: [] });
		expect(owner.status).toBe("Turns 95/100 · Compacting with Snapcompact");
		await owner.runner.emit({ type: "turn_end", turnIndex: 0, message: batch, toolResults: [] });
		expect(owner.compactions.map(options => options.mode)).toEqual(["snapcompact"]);
		gate.resolve();
		await owner.waitStatus(text => text?.startsWith("Context compacted") === true);
		expect(owner.status).toBe("Context compacted · waiting for next response · Retries enabled (10 min)");
		expect(owner.continuations).toEqual([{ customType: "cn-llm-helper:continue", content: "Continue the conversation after compaction.", display: false }]);
		expect(owner.compactions[0]!.suppressContinuation).toBe(true);
		await owner.runner.emit({ type: "turn_end", turnIndex: 0, message: batch, toolResults: [] });
		expect(owner.status).toContain("waiting for next response");
		expect(owner.compactions).toHaveLength(1);
		await complete(owner, assistant("toolUse", 3));
		expect(owner.status).toBe("Turns 24/100 · Auto-compact at 95 · Retries enabled (10 min)");
		expect(owner.compactions).toHaveLength(1);
	});
	it("uses the next successful automatic response, not stale 95, to schedule the next Soft pass", async () => {
		const [model] = models([{ name: "Sol [Turn100]" }]);
		const owner = await session(model!, mainAgent, true, { seed: manager => seedTurns(manager, 94) });
		await complete(owner, assistant("toolUse", 1));
		await owner.waitStatus(text => text === "Context compacted · waiting for next response");
		await owner.runner.emit({ type: "agent_end", messages: [] });
		expect(owner.compactions).toHaveLength(1);
		await complete(owner, assistant("toolUse", 1));
		await owner.waitStatus(text => text === "Context compacted · waiting for next response");
		expect(owner.compactions.map(options => options.mode)).toEqual(["snapcompact", "soft"]);
	});
	it("marks manual/native compaction pending and recounts after automatic output; resume recounts normally", async () => {
		const [model] = models([{ name: "Sol [Turn100] [Retry]" }]);
		const owner = await session(model!, mainAgent, true, { seed: manager => seedTurns(manager, 12) });
		const beforeCompaction = owner.statuses.length;
		await recordCompaction(owner.manager, owner.runner, "remote", owner.manager.getBranch()[8]!.id);
		expect(owner.statuses.slice(beforeCompaction)).toEqual(["Context compacted · waiting for next response · Retries enabled (10 min)"]);
		await complete(owner, assistant("error"));
		expect(owner.status).toContain("waiting for next response");
		await complete(owner, assistant("toolUse", 3));
		expect(owner.status).toBe("Turns 5/100 · Auto-compact at 95 · Retries enabled (10 min)");
		await recordCompaction(owner.manager, owner.runner, "soft", owner.manager.getBranch()[10]!.id);
		expect(owner.status).toContain("waiting for next response");
		await owner.runner.emit({ type: "session_start" });
		expect(owner.status).toBe("Turns 3/100 · Auto-compact at 95 · Retries enabled (10 min)");
	});
});

describe("native plugin compaction settings", () => {
	for (const trigger of ["threshold", "emergency"] as const) {
		it(`defaults to Soft-only ${trigger} compaction without a saved setting`, async () => {
			await new PluginManager(root).deletePluginSetting("cn-llm-helper", "snapcompact");
			const [model] = models([{ name: "Sol [Turn100]" }]);
			const owner = await session(model!, mainAgent, true, {
				seed: manager => seedTurns(manager, trigger === "threshold" ? 94 : 12),
			});
			for (let index = 0; index < 2; index++) {
				if (trigger === "threshold") await complete(owner);
				else {
					if (index) await complete(owner);
					await owner.runner.emit({ type: "agent_end", messages: [limitFailure()] });
				}
				await owner.waitStatus(text => text === "Context compacted · waiting for next response");
			}
			expect(owner.compactions.map(options => options.mode)).toEqual(["soft", "soft"]);
		});
		it(`uses only Soft for ${trigger} recovery until Snapcompact is re-enabled`, async () => {
			const config = new PluginManager(root);
			await config.setPluginSetting("cn-llm-helper", "snapcompact", false);
			const [model] = models([{ name: "Sol [Turn100]" }]);
			const owner = await session(model!, mainAgent, true, {
				seed: manager => seedTurns(manager, trigger === "threshold" ? 94 : 12),
			});
			const compact = async () => {
				if (trigger === "threshold") await complete(owner);
				else await owner.runner.emit({ type: "agent_end", messages: [limitFailure()] });
				await owner.waitStatus(text => text === "Context compacted · waiting for next response");
			};
			await compact();
			if (trigger === "emergency") await complete(owner);
			await compact();
			expect(owner.compactions.map(options => options.mode)).toEqual(["soft", "soft"]);
			await config.setPluginSetting("cn-llm-helper", "snapcompact", true);
			await owner.start();
			if (trigger === "emergency") await complete(owner);
			await compact();
			expect(owner.compactions.map(options => options.mode)).toEqual(["soft", "soft", "snapcompact"]);
		});
		it(`does not retry failed Soft-only ${trigger} compaction on unchanged history`, async () => {
			await new PluginManager(root).setPluginSetting("cn-llm-helper", "snapcompact", false);
			const [model] = models([{ name: "Sol [Turn100]" }]);
			const owner = await session(model!, mainAgent, true, {
				seed: manager => seedTurns(manager, trigger === "threshold" ? 94 : 12),
				compact: async () => { throw new Error("local summary failure"); },
			});
			const message = trigger === "threshold" ? assistant("toolUse", 1) : limitFailure();
			if (trigger === "threshold") await complete(owner, message);
			else await owner.runner.emit({ type: "agent_end", messages: [message] });
			await owner.waitStatus(text => text === `Turns ${trigger === "threshold" ? 95 : 12}/100 · Auto-compact at 95`);
			await owner.runner.emit({ type: "turn_end", turnIndex: 0, message, toolResults: [] });
			await owner.runner.emit({ type: "agent_end", messages: [message] });
			expect(owner.compactions.map(options => options.mode)).toEqual(["soft"]);
			expect(owner.continuations).toEqual([]);
			expect(owner.diagnostics.join("\n")).toContain("Soft compaction failed");
		});
	}
	for (const enabled of [true, false]) {
		it(`honors a project snapcompact=${enabled} override over the global setting`, async () => {
			await new PluginManager(root).setPluginSetting("cn-llm-helper", "snapcompact", !enabled);
			mkdirSync(join(root, ".omp"));
			writeFileSync(join(root, ".omp", "plugin-overrides.json"), JSON.stringify({
				settings: { "cn-llm-helper": { snapcompact: enabled } },
			}));
			const [model] = models([{ name: "Sol [Turn100]" }]);
			const owner = await session(model!, mainAgent, true, { seed: manager => seedTurns(manager, 94) });
			await complete(owner);
			await owner.waitStatus(text => text === "Context compacted · waiting for next response");
			expect(owner.compactions.map(options => options.mode)).toEqual([enabled ? "snapcompact" : "soft"]);
		});
	}
});

describe("recorded compaction methods and failure isolation", () => {
	it("restores Soft after a recorded Snapcompact even when another method was recorded later", async () => {
		const [model] = models([{ name: "Sol [Turn100]" }]);
		const owner = await session(model!, mainAgent, true, { seed(manager) {
			seedTurns(manager, 94);
			const first = manager.getBranch()[0]!.id;
			manager.appendCompaction("manual snap", undefined, first, 1000, { method: "snapcompact" });
			manager.appendCompaction("native remote", undefined, first, 1000, { method: "remote" });
		} });
		await complete(owner);
		await owner.waitStatus(text => text === "Context compacted · waiting for next response");
		expect(owner.compactions.map(options => options.mode)).toEqual(["soft"]);
		await recordCompaction(owner.manager, owner.runner, "soft");
		await complete(owner);
		await owner.waitStatus(text => text === "Context compacted · waiting for next response");
		expect(owner.compactions.map(options => options.mode)).toEqual(["soft", "snapcompact"]);
	});
	it("tries Soft once after Snapcompact failure and advances only from the successful record", async () => {
		const [model] = models([{ name: "Sol [Turn100]" }]);
		const owner = await session(model!, mainAgent, true, {
			seed: manager => seedTurns(manager, 94),
			async compact(options, manager, runner) {
				if (options.mode === "snapcompact") throw new Error("private payload https://secret.invalid?key=secret");
				await recordCompaction(manager, runner, "soft");
			},
		});
		await complete(owner);
		await owner.waitStatus(text => text === "Context compacted · waiting for next response");
		expect(owner.compactions.map(options => options.mode)).toEqual(["snapcompact", "soft"]);
		expect(owner.diagnostics.join("\n")).toContain("Snapcompact failed; trying Soft once");
		expect(owner.diagnostics.join("\n")).not.toContain("secret");
		await complete(owner);
		await owner.waitStatus(text => text === "Context compacted · waiting for next response");
		expect(owner.compactions.map(options => options.mode)).toEqual(["snapcompact", "soft", "snapcompact", "soft"]);
	});
	it("reports sanitized compaction failure status and category without private diagnostics", async () => {
		const [model] = models([{ name: "Sol [Turn100]" }]);
		const owner = await session(model!, mainAgent, true, {
			seed: manager => seedTurns(manager, 94),
			compact: async () => { throw Object.assign(new Error("private payload https://secret.invalid?key=secret"), { status: 503 }); },
		});
		await complete(owner);
		await owner.waitStatus(text => text === "Turns 95/100 · Auto-compact at 95");
		expect(owner.diagnosticFields).toContainEqual(expect.objectContaining({
			sessionId: owner.manager.getSessionId(), agentId: "Main", method: "soft", status: 503, reason: "Upstream request failed",
		}));
		expect(JSON.stringify(owner.diagnosticFields)).not.toContain("secret");
		expect(owner.continuations).toEqual([]);
	});
	it("does not churn unchanged history after Soft fails, and failed attempts do not advance the method", async () => {
		const [model] = models([{ name: "Sol [Turn100]" }]);
		const owner = await session(model!, mainAgent, true, {
			seed: manager => seedTurns(manager, 94), compact: async () => { throw new Error("local summary failure"); },
		});
		const batch = assistant("toolUse", 1);
		await complete(owner, batch);
		await owner.waitStatus(text => text === "Turns 95/100 · Auto-compact at 95");
		expect(owner.compactions.map(options => options.mode)).toEqual(["snapcompact", "soft"]);
		expect(owner.diagnostics.join("\n")).toContain("Soft compaction failed");
		for (let index = 0; index < 3; index++) {
			await owner.runner.emit({ type: "turn_end", turnIndex: index, message: batch, toolResults: [] });
			await owner.runner.emit({ type: "agent_end", messages: [batch] });
		}
		expect(owner.compactions.map(options => options.mode)).toEqual(["snapcompact", "soft"]);
		await complete(owner);
		await owner.waitStatus(text => text === "Turns 96/100 · Auto-compact at 95");
		expect(owner.compactions.map(options => options.mode)).toEqual(["snapcompact", "soft", "snapcompact", "soft"]);
		await recordCompaction(owner.manager, owner.runner, "soft", owner.manager.getBranch()[90]!.id);
		expect(owner.status).toBe("Context compacted · waiting for next response");
		await complete(owner);
		expect(owner.status).toBe("Turns 7/100 · Auto-compact at 95");
	});
	it("does not fall back or continue a natively cancelled compaction", async () => {
		const [model] = models([{ name: "Sol [Turn100]" }]);
		const owner = await session(model!, mainAgent, true, {
			seed: manager => seedTurns(manager, 94), compact: async () => { throw new CompactionCancelledError(); },
		});
		await complete(owner, assistant("toolUse", 1));
		await owner.waitStatus(text => text === "Turns 95/100 · Auto-compact at 95");
		expect(owner.compactions.map(options => options.mode)).toEqual(["snapcompact"]);
		expect(owner.continuations).toEqual([]);
	});
});

describe("session-local one-shot emergency recovery", () => {
	it("recovers once across provider re-entry, ignores native-owned continuation, and renews after later success", async () => {
		const [model] = models([{ name: "Astra [Turn100] [Retry]" }]);
		const owner = await session(model!, mainAgent, true, { seed: manager => seedTurns(manager, 12) });
		const failure = limitFailure();
		await owner.runner.emit({ type: "message_end", message: failure });
		expect(owner.compactions).toEqual([]);
		await owner.runner.emit({ type: "agent_end", messages: [failure], willContinue: true });
		expect(owner.compactions).toEqual([]);
		await owner.runner.emit({ type: "agent_end", messages: [failure] });
		await owner.waitStatus(text => text?.startsWith("Context compacted") === true);
		expect(owner.compactions.map(options => options.mode)).toEqual(["snapcompact"]);
		expect(owner.continuations).toHaveLength(1);
		await owner.start();
		await owner.runner.emitBeforeProviderRequest({}, model);
		await owner.runner.emit({ type: "agent_end", messages: [limitFailure()] });
		expect(owner.compactions).toHaveLength(1);
		expect(owner.continuations).toHaveLength(1);
		expect(owner.diagnostics.join("\n")).toContain("Turn-limit recovery exhausted");
		await complete(owner, assistant("toolUse", 2));
		expect(owner.status).toBe("Turns 13/100 · Auto-compact at 95 · Retries enabled (10 min)");
		await owner.runner.emit({ type: "agent_end", messages: [limitFailure()] });
		await owner.waitStatus(text => text?.startsWith("Context compacted") === true);
		expect(owner.compactions.map(options => options.mode)).toEqual(["snapcompact", "soft"]);
		expect(owner.continuations).toHaveLength(2);
	});
	it("tries emergency Snapcompact then Soft once, but failure never reopens the episode", async () => {
		const [model] = models([{ name: "Astra [Turn100]" }]);
		const owner = await session(model!, mainAgent, true, {
			seed: manager => seedTurns(manager, 12), compact: async () => { throw new Error("private summary failure"); },
		});
		await owner.runner.emit({ type: "agent_end", messages: [limitFailure()] });
		await owner.waitStatus(text => text === "Turns 12/100 · Auto-compact at 95");
		expect(owner.compactions.map(options => options.mode)).toEqual(["snapcompact", "soft"]);
		await owner.runner.emit({ type: "agent_end", messages: [limitFailure()] });
		expect(owner.compactions.map(options => options.mode)).toEqual(["snapcompact", "soft"]);
		expect(owner.continuations).toEqual([]);
		expect(owner.diagnostics.join("\n")).toContain("Soft compaction failed");
	});
	for (const [label, build] of [
		["cancelled response", () => ({ ...limitFailure(), stopReason: "aborted" as const })],
		["committed text", () => ({ ...limitFailure(), content: assistant().content })],
		["committed parallel tools", () => ({ ...limitFailure(), content: assistant("toolUse", 3).content })],
		["committed thinking", () => ({ ...limitFailure(), content: [{ type: "thinking" as const, thinking: "already streamed" }] })],
		["unrecognized diagnostic", () => ({ ...limitFailure(), errorMessage: "conversation has reached 100 turns" })],
	] as const) {
		it(`leaves ${label} to native policy without replay`, async () => {
			const [model] = models([{ name: "Astra [Turn100] [Retry]" }]);
			const owner = await session(model!, mainAgent, true, { seed: manager => seedTurns(manager, 12) });
			await owner.runner.emit({ type: "agent_end", messages: [build()] });
			expect(owner.compactions).toEqual([]);
			expect(owner.continuations).toEqual([]);
		});
	}
	it("does not recover after native fallback selects an untagged model", async () => {
		const [both, native] = models([{ name: "Astra [Turn100] [Retry]" }, { name: "Native" }]);
		const owner = await session(both!);
		owner.select(native!);
		await owner.runner.emit({ type: "retry_fallback_applied", from: "primary", to: "native", role: "main" });
		await owner.runner.emit({ type: "agent_end", messages: [limitFailure()] });
		expect(owner.compactions).toEqual([]);
		expect(owner.status).toBeUndefined();
	});
	it("keeps known-limit lifecycle errors native without the independent turn tag", async () => {
		const [retry] = models([{ name: "Astra [Retry]" }]);
		const owner = await session(retry!);
		await owner.runner.emit({ type: "agent_end", messages: [limitFailure()] });
		expect(owner.compactions).toEqual([]);
		expect(owner.status).toBe("Retries enabled · 10 min limit");
	});
});

describe("combined focused turn and retry activity", () => {
	it("follows each known agent's independent tags and count, then clears unknown focus", async () => {
		const [both, turn, retry, native] = models([
			{ name: "Both [Turn100] [Retry]" }, { name: "Turn [Turn100]" }, { name: "Retry [Retry]" }, { name: "Native" },
		]);
		const main = await session(both!, mainAgent, true, { seed: manager => seedTurns(manager, 24) });
		const first = await session(both!, childAgent("child-a"), false, { seed: manager => seedTurns(manager, 8) });
		const nested = await session(turn!, childAgent("nested", 2), false, { seed: manager => seedTurns(manager, 3) });
		const retryChild = await session(retry!, childAgent("retry"));
		const nativeChild = await session(native!, childAgent("native"));
		await main.focus(first, "child-a");
		expect(main.status).toBe("Turns 8/100 · Auto-compact at 95 · Retries enabled (5 min)");
		await main.focus(nested, "nested");
		expect(main.status).toBe("Turns 3/100 · Auto-compact at 95");
		await main.focus(retryChild, "retry");
		expect(main.status).toBe("Retries enabled · 5 min limit");
		await main.focus(nativeChild, "native");
		expect(main.status).toBeUndefined();
		await main.focus(main);
		expect(main.status).toBe("Turns 24/100 · Auto-compact at 95 · Retries enabled (10 min)");
		await main.runner.emit({ type: "agent_view_changed", sessionId: "unknown-turn-session", agentId: "unknown", previousAgentId: undefined });
		expect(main.status).toBeUndefined();
		await complete(first);
		expect(main.status).toBeUndefined();
		await main.focus(first, "child-a");
		expect(main.status).toBe("Turns 9/100 · Auto-compact at 95 · Retries enabled (5 min)");
		expect(first.statuses).toEqual([]);
		expect(nested.statuses).toEqual([]);
	});
	it("reconstructs a fresh session without retaining the previous identity's turns or child role", async () => {
		const [model] = models([{ name: "Both [Turn100] [Retry]" }]);
		const main = await session(model!, mainAgent, true, { seed: manager => seedTurns(manager, 24) });
		const child = await session(model!, childAgent("nested", 2), false, { seed: manager => seedTurns(manager, 7) });
		const previous = main.manager.getSessionId();
		await main.manager.newSession();
		await main.runner.emit({ type: "session_start" });
		expect(main.status).toBe("Turns 0/100 · Auto-compact at 95 · Retries enabled (10 min)");
		await main.runner.emit({ type: "agent_view_changed", sessionId: previous, agentId: "Main", previousAgentId: undefined });
		expect(main.status).toBeUndefined();
		await main.focus(child, "nested");
		expect(main.status).toBe("Turns 7/100 · Auto-compact at 95 · Retries enabled (5 min)");
		const payload = await main.runner.emitBeforeProviderRequest({}, model);
		expect(payload).toMatchObject({ [PAYLOAD_ROUTE]: { sessionId: main.manager.getSessionId(), agentId: "Main", kind: "main" } });
		await main.focus(main);
		expect(main.status).toBe("Turns 0/100 · Auto-compact at 95 · Retries enabled (10 min)");
	});
	it("retains focused child turns through actual provider retry wait, request, and recovery updates", async () => {
		const gate = Promise.withResolvers<Response>();
		const wire = upstream((_payload, index) => index === 1
			? new Response(JSON.stringify({ error: { message: "busy" } }), { status: 503 }) : gate.promise);
		const [model] = models([{ name: "Sol [Turn100] [Retry]" }], wire.url);
		const main = await session(model!, mainAgent, true, { seed: manager => seedTurns(manager, 24) });
		const child = await session(model!, childAgent("child-a"), false, { seed: manager => seedTurns(manager, 8) });
		await main.focus(child, "child-a");
		const clock = new Clock(new Date(2026, 0, 1, 14, 31, 50).getTime());
		useClock(model!, clock);
		const result = request(child, model!).result();
		await main.waitStatus(text => text?.includes(" · Retry 1 at ") === true);
		expect(main.status).toBe("Turns 8/100 · Retry 1 at 14:32 · Retry window ends 14:36");
		await clock.advance(10_000);
		await main.waitStatus(text => text?.includes(" requesting ") === true);
		expect(main.status).toBe("Turns 8/100 · Retry 1 requesting · Retry window ends 14:36");
		await main.focus(main);
		expect(main.status).toBe("Turns 24/100 · Auto-compact at 95 · Retries enabled (10 min)");
		await main.focus(child, "child-a");
		expect(main.status).toBe("Turns 8/100 · Retry 1 requesting · Retry window ends 14:36");
		gate.resolve(success());
		await result;
		expect(main.status).toBe("Turns 8/100 · Auto-compact at 95 · Retries enabled (5 min)");
	});
	it("renders focused child compaction and pending refresh without overwriting main or sibling history", async () => {
		const [model] = models([{ name: "Both [Turn100] [Retry]" }]);
		const gate = Promise.withResolvers<void>();
		const main = await session(model!, mainAgent, true, { seed: manager => seedTurns(manager, 24) });
		const child = await session(model!, childAgent("child-a"), false, {
			seed: manager => seedTurns(manager, 94),
			async compact(_options, manager, runner) { await gate.promise; await recordCompaction(manager, runner, "snapcompact", manager.getBranch()[90]!.id); },
		});
		const sibling = await session(model!, childAgent("child-b"), false, { seed: manager => seedTurns(manager, 11) });
		await main.focus(child, "child-a");
		await complete(child, assistant("toolUse", 10));
		expect(main.status).toBe("Turns 95/100 · Compacting with Snapcompact");
		await main.focus(main);
		expect(main.status).toBe("Turns 24/100 · Auto-compact at 95 · Retries enabled (10 min)");
		await main.focus(sibling, "child-b");
		expect(main.status).toBe("Turns 11/100 · Auto-compact at 95 · Retries enabled (5 min)");
		await main.focus(child, "child-a");
		expect(main.status).toBe("Turns 95/100 · Compacting with Snapcompact");
		gate.resolve();
		await main.waitStatus(text => text?.startsWith("Context compacted") === true);
		expect(main.status).toBe("Context compacted · waiting for next response · Retries enabled (5 min)");
		await complete(child, assistant("toolUse", 1));
		expect(main.status).toBe("Turns 6/100 · Auto-compact at 95 · Retries enabled (5 min)");
		await main.focus(main);
		expect(main.status).toBe("Turns 24/100 · Auto-compact at 95 · Retries enabled (10 min)");
	});
	it("does not continue maintenance after a session is cancelled, without touching a sibling", async () => {
		const [model] = models([{ name: "Both [Turn100] [Retry]" }]);
		const gate = Promise.withResolvers<void>();
		const finished = Promise.withResolvers<void>();
		const main = await session(model!);
		const child = await session(model!, childAgent("child-a"), false, {
			seed: manager => seedTurns(manager, 94),
			async compact(options) {
				try { await gate.promise; if (options.signal?.aborted) throw new CompactionCancelledError(); }
				finally { finished.resolve(); }
			},
		});
		const sibling = await session(model!, childAgent("child-b"), false, { seed: manager => seedTurns(manager, 11) });
		await complete(child, assistant("toolUse", 1));
		await child.runner.emit({ type: "session_shutdown" });
		gate.resolve();
		await finished.promise;
		await main.focus(child, "child-a");
		expect(main.status).toBeUndefined();
		expect(child.continuations).toEqual([]);
		await main.focus(sibling, "child-b");
		expect(main.status).toBe("Turns 11/100 · Auto-compact at 95 · Retries enabled (5 min)");
		await complete(sibling);
		expect(main.status).toBe("Turns 12/100 · Auto-compact at 95 · Retries enabled (5 min)");
	});
});
