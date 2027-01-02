import { afterAll, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { streamSimple, type AssistantMessage, type Model, type StreamOptions } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionAgentIdentity, ProviderModelConfig } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import cnLlmHelper from "../src/index";
import { createRetryStream } from "../src/retry";
import { Clock } from "./clock";
import { Upstream, type UpstreamStep } from "./upstream";
import { seedHistory } from "./history";

const tempDir = mkdtempSync(join(tmpdir(), "cn-helper-host-"));
const authStorage = await AuthStorage.create(join(tempDir, "testauth.db"));
export const registry = new ModelRegistry(authStorage, join(tempDir, "models.yml"));
const sessions: AgentSession[] = [];
const providers: string[] = [];
afterEach(async () => {
	for (const session of sessions.splice(0)) await session.dispose();
	for (const provider of providers.splice(0)) registry.unregisterProvider(provider);
});
afterAll(() => {
	authStorage.close();
	rmSync(tempDir, { recursive: true, force: true });
});

function retrySettings(overrides: Readonly<Record<string, unknown>> = {}, roles: Readonly<Record<string, string>> = {}): Settings {
	const settings = Settings.isolated({ "compaction.enabled": false, "retry.baseDelayMs": 5, ...overrides });
	for (const role in roles) settings.setModelRole(role, roles[role]);
	return settings;
}

function createSession(options: ConstructorParameters<typeof AgentSession>[0]): AgentSession {
	const session = new AgentSession(options);
	sessions.push(session);
	return session;
}
let serial = 0;

export async function hostFixture(config: {
	primary: { steps?: UpstreamStep[]; repeat?: UpstreamStep };
	fallback?: { tagged?: boolean; tags?: string; steps?: UpstreamStep[]; repeat?: UpstreamStep };
	tags?: string;
	retainedTurns?: number;
	vision?: boolean;
	tools?: AgentTool[];
	summary?: { steps?: UpstreamStep[]; repeat?: UpstreamStep };
	kind?: "main" | "sub";
	settings?: Record<string, unknown>;
	options?: Pick<StreamOptions, "onResponse" | "onPayload" | "onSseEvent">;
}) {
	const clock = new Clock();
	const provider = `cn-host-${++serial}`;
	providers.push(provider);
	const definitions = [{ id: "primary", name: `Primary ${config.tags ?? "[Retry]"}` }, ...(config.fallback ? [{ id: "fallback", name: `Fallback ${config.fallback.tags ?? (config.fallback.tagged ? "[Retry]" : "")}` }] : []),
		...(config.summary ? [{ id: "summary", name: "Untagged summary" }] : [])];
	registry.registerProvider(provider, {
		api: "openai-responses", baseUrl: "http://127.0.0.1:1/v1", apiKey: "local-test-only",
		models: definitions.map((definition): ProviderModelConfig => ({ ...definition, reasoning: false, input: config.vision ? ["text", "image"] : ["text"], contextWindow: 128_000, maxTokens: definition.id === "summary" ? 8192 : 256,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } })),
	});
	const models = definitions.map(definition => {
		const selected = registry.find(provider, definition.id);
		if (!selected) throw new Error("Missing registered host fixture model");
		return { ...selected, preferWebsockets: false, ...(config.summary && definition.id === "primary" ? { compactionModel: `${provider}/summary` } : {}) } as Model;
	});
	const primary = models[0]!;
	const fallback = config.fallback ? models.find(model => model.id === "fallback") : undefined;
	const selector = (selected: Model) => `${selected.provider}/${selected.id}`;
	const settings: Settings = retrySettings({
		"retry.modelFallback": true, "retry.fallbackChains": fallback ? { default: [selector(fallback)] } : {},
		...config.settings,
	}, { default: selector(primary) });
	const manager = SessionManager.inMemory(tempDir);
	seedHistory(manager, primary, config.retainedTurns ?? 0, config.vision);
	const identity: ExtensionAgentIdentity = config.kind === "sub"
		? { kind: "sub", id: `Child-${serial}`, name: "task", depth: 2, parentId: "Parent" }
		: { kind: "main", id: `Main-${serial}`, name: "main", depth: 0 };
	const runtime = new ExtensionRuntime();
	const extension = await loadExtensionFromFactory(cnLlmHelper, tempDir, new EventBus(), runtime, provider);
	const runner = new ExtensionRunner([extension], runtime, tempDir, manager, registry, undefined, undefined, undefined, undefined, identity);
	const sources = new Map<string, Upstream>([[primary.id, new Upstream(clock, config.primary.steps ?? [], config.primary.repeat)]]);
	if (fallback && config.fallback) sources.set(fallback.id, new Upstream(clock, config.fallback.steps ?? [], config.fallback.repeat));
	if (config.summary) sources.set("summary", new Upstream(clock, config.summary.steps ?? [], config.summary.repeat));
	const dispatched: Array<{ model: string; sessionId?: string }> = [];
	const terminals: AssistantMessage[] = [];
	const events: AgentSessionEvent[] = [];
	const started = new Map(models.map(selected => [selected.id, Promise.withResolvers<void>()]));
	const logs: Array<{ action: string; fields?: Record<string, unknown> }> = [];
	const logger = {
		debug: (action: string, fields?: Record<string, unknown>) => { logs.push({ action, fields }); },
		warn: (action: string, fields?: Record<string, unknown>) => { logs.push({ action, fields }); },
		error: (action: string, fields?: Record<string, unknown>) => { logs.push({ action, fields }); },
	};
	const onPayload: NonNullable<StreamOptions["onPayload"]> = async (payload, selected, signal) => {
		const replacement = await config.options?.onPayload?.(payload, selected, signal);
		return runner.emitBeforeProviderRequest(replacement === undefined ? payload : replacement, selected, signal);
	};
	const agent = new Agent({
		initialState: { model: primary, systemPrompt: ["Local host integration"], tools: config.tools ?? [], messages: manager.buildSessionContext().messages },
		getApiKey: () => "local-test-only", onPayload,
		streamFn: (selected, context, options) => {
			dispatched.push({ model: selected.id, sessionId: options?.sessionId });
			const source = sources.get(selected.id);
			if (!source) throw new Error("Unexpected native fallback candidate");
			return streamSimple(selected, context, {
				...options, preferWebsockets: false, streamFirstEventTimeoutMs: 0, streamIdleTimeoutMs: 0,
				onResponse: config.options?.onResponse,
				onSseEvent: config.options?.onSseEvent,
				fetch: (input, init) => {
					const response = source.fetch(input, init);
					started.get(selected.id)!.resolve();
					return response;
				},
			});
		},
	});
	const session = createSession({ agent, sessionManager: manager, settings, modelRegistry: registry,
		extensionRunner: runner, onPayload, agentId: identity.id, agentKind: identity.kind,
		...(config.summary ? { sideStreamFn: (selected, context, options) => {
			const source = sources.get(selected.id);
			if (!source) throw new Error(`Unexpected summary model ${selected.id}`);
			return streamSimple(selected, context, { ...options, parentSessionId: manager.getSessionId(), preferWebsockets: false, fetch: source.fetch });
		} } : {}),
	});
	session.subscribe(event => {
		events.push(event);
		if (event.type === "message_end" && event.message.role === "assistant") terminals.push(event.message);
	});
	await initializeExtensions(session, {
		reportSendError: (_action, error) => { throw error; },
		reportRuntimeError: error => { throw new Error(error.error); },
	});
	registry.registerProvider(provider, { stream: createRetryStream(logger, clock) });
	return {
		clock, session, manager, identity, primary, fallback, dispatched, terminals, events, logs, sources, runner,
		started: (id = primary.id) => started.get(id)!.promise,
		async run(text = "Continue locally") { await session.prompt(text); await session.waitForIdle(); },
		last() {
			const result = session.messages.at(-1);
			if (result?.role !== "assistant") throw new Error("Expected final assistant response");
			return result;
		},
	};
}
