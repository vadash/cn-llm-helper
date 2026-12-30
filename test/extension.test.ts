import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthStorage, type Model, type StreamOptions } from "@oh-my-pi/pi-ai";
import { getProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type {
	ExtensionActions,
	ExtensionAgentIdentity,
	ExtensionContextActions,
	ExtensionUIContext,
	ProviderModelConfig,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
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
const providerNames: string[] = [];
const runners: ExtensionRunner[] = [];
const servers: Array<Bun.Server<undefined>> = [];
const requests: AbortController[] = [];

interface SessionFixture {
	runner: ExtensionRunner;
	manager: SessionManager;
	statuses: Array<string | undefined>;
	diagnostics: string[];
	readonly status: string | undefined;
	select(model: Model): void;
	start(): Promise<void>;
	focus(target: { manager: SessionManager }, agentId?: string): Promise<void>;
	waitStatus(predicate: (text: string | undefined) => boolean): Promise<void>;
}

beforeAll(async () => {
	root = mkdtempSync(join(tmpdir(), "cn-helper-extension-"));
	auth = await AuthStorage.create(join(root, "auth.db"));
	registry = new ModelRegistry(auth, join(root, "models.yml"), { ignoreLocalModelConfig: true });
});
afterEach(async () => {
	for (const controller of requests.splice(0)) controller.abort();
	for (const runner of runners.splice(0)) await runner.emit({ type: "session_shutdown" });
	for (const server of servers.splice(0)) await server.stop(true);
	for (const provider of providerNames.splice(0)) registry.unregisterProvider(provider);
});
afterAll(() => {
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

async function session(model: Model, agent = mainAgent, interactive = agent.kind === "main"): Promise<SessionFixture> {
	let selected = model;
	const statuses: Array<string | undefined> = [];
	const diagnostics: string[] = [];
	const statusWaiters: Array<{ predicate: (text: string | undefined) => boolean; resolve: () => void }> = [];
	const runtime = new ExtensionRuntime();
	const extension = await loadExtensionFromFactory(pi => {
		const logger: typeof pi.logger = {
			...pi.logger,
			debug: () => {},
			warn: message => { diagnostics.push(message); },
			error: message => { diagnostics.push(message); },
		};
		Object.defineProperty(pi, "logger", { value: logger });
		cnLlmHelper(pi);
	}, root, new EventBus(), runtime, "cn-lifecycle-plugin");
	const manager = SessionManager.inMemory(root);
	const runner = new ExtensionRunner([extension], runtime, root, manager, registry, undefined, undefined, undefined, undefined, agent);
	const context: ExtensionContextActions = {
		getModel: () => selected, isIdle: () => true, abort: () => {}, hasPendingMessages: () => false,
		shutdown: () => {}, getContextUsage: () => undefined, compact: async () => {},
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
	runner.initialize(actions, context, undefined, interactive ? ui : undefined, interactive ? "tui" : "print");
	runners.push(runner);
	await runner.emit({ type: "session_start" });
	return {
		runner, manager, statuses, diagnostics,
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

function useClock(model: Model, clock: Clock): void {
	registry.registerProvider(model.provider, { stream: createRetryStream({ debug() {}, warn() {}, error() {} }, clock) });
}

describe("extension activation through native lifecycle", () => {
	for (const name of ["Sol [Retry]", "Sol [rEtRy]", "Sol [Turn100] [Retry]"]) {
		it(`enables literal display-name tag ${name} on arbitrary providers`, async () => {
			const [model] = models([{ name }]);
			const owner = await session(model!);
			expect(owner.status).toBe("Retries enabled · 10 min limit");
			const payload = await owner.runner.emitBeforeProviderRequest({ input: [] }, model);
			expect(payload).toEqual({ input: [], [PAYLOAD_ROUTE]: { sessionId: owner.manager.getSessionId(), agentId: "Main", kind: "main" } });
		});
	}
	for (const name of ["xingchi anyrouter", "Sol [INF]", "Sol [Turn100]", "Sol [ Retry ]", "Sol Retry"]) {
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
		cancellation.abort();
		expect((await firstResult).stopReason).toBe("aborted");
		await first.runner.emit({ type: "session_shutdown" });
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
