import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { stream } from "@oh-my-pi/pi-ai";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionActions, ExtensionAgentIdentity, ExtensionContextActions, ExtensionUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import cnLlmHelper from "../src/index.ts";

const actions: ExtensionActions = {
	sendMessage() {}, sendUserMessage: async () => {}, appendEntry() {}, setLabel() {},
	getActiveTools: () => [], getAllTools: () => [], setActiveTools: async () => {},
	getCommands: () => [], setModel: async () => false, getThinkingLevel: () => undefined,
	setThinkingLevel() {}, getSessionName: () => undefined, setSessionName: async () => {},
};

export interface WorkerResult {
	stopReason: AssistantMessage["stopReason"];
	errorMessage?: string;
	errorStatus?: number;
	text: string;
}

export interface WorkerRequest {
	providerSessionId: string;
	signal?: AbortSignal;
	parentSessionId?: string;
	forkEffortControls?: boolean;
}

export interface WorkerSession {
	runner: ExtensionRunner;
	manager: SessionManager;
	statuses: Array<string | undefined>;
	readonly status: string | undefined;
	focus(sessionId: string, agentId?: string): Promise<void>;
	waitStatus(predicate: (text: string | undefined) => boolean): Promise<void>;
	fallback(model: Model): Promise<void>;
	request(model: Model, options: WorkerRequest): Promise<WorkerResult>;
	close(): Promise<void>;
}

export async function openSession(
	registry: ModelRegistry,
	bus: EventBus,
	cwd: string,
	agent: ExtensionAgentIdentity,
	initial: Model,
	interactive = false,
): Promise<WorkerSession> {
	let selected = initial;
	const statuses: Array<string | undefined> = [];
	const waiters: Array<{ predicate: (text: string | undefined) => boolean; resolve(): void }> = [];
	const runtime = new ExtensionRuntime();
	const extension = await loadExtensionFromFactory(cnLlmHelper, cwd, bus, runtime, "cn-worker-plugin");
	const manager = SessionManager.inMemory(cwd);
	const runner = new ExtensionRunner([extension], runtime, cwd, manager, registry, undefined, undefined, undefined, undefined, agent);
	const context: ExtensionContextActions = {
		getModel: () => selected, isIdle: () => true, abort() {}, hasPendingMessages: () => false,
		shutdown() {}, getContextUsage: () => undefined, compact: async () => {},
		getSystemPrompt: () => [], getSkills: () => [], setSkillHidden: async () => {},
	};
	const ui: ExtensionUIContext = {
		...runner.getUIContext(),
		setStatus(key, text) {
			if (key !== "cn-llm-helper") return;
			statuses.push(text);
			for (let index = waiters.length - 1; index >= 0; index--) {
				if (waiters[index]!.predicate(text)) waiters.splice(index, 1)[0]!.resolve();
			}
		},
	};
	runner.initialize(actions, context, undefined, interactive ? ui : undefined, interactive ? "tui" : "print");
	await runner.emit({ type: "session_start" });
	return {
		runner, manager, statuses,
		get status() { return statuses.at(-1); },
		async focus(sessionId: string, agentId?: string) {
			await runner.emit({ type: "agent_view_changed", sessionId, agentId, previousAgentId: undefined });
		},
		waitStatus(predicate: (text: string | undefined) => boolean): Promise<void> {
			if (predicate(statuses.at(-1))) return Promise.resolve();
			const { promise, resolve } = Promise.withResolvers<void>();
			waiters.push({ predicate, resolve });
			return promise;
		},
		async fallback(model: Model) {
			const from = selected.id;
			selected = model;
			await runner.emit({ type: "retry_fallback_applied", from, to: model.id, role: agent.kind });
		},
		async request(model: Model, options: WorkerRequest): Promise<WorkerResult> {
			const response = stream(model, { messages: [{ role: "user", content: "local worker integration", timestamp: 1 }] }, {
				apiKey: await registry.getApiKey(model),
				sessionId: options.providerSessionId,
				signal: options.signal,
				parentSessionId: options.parentSessionId,
				forkEffortControls: options.forkEffortControls,
				streamFirstEventTimeoutMs: 0,
				streamIdleTimeoutMs: 0,
				onPayload: (payload, actualModel, signal) => runner.emitBeforeProviderRequest(payload, actualModel, signal),
			});
			const result = await response.result();
			return {
				stopReason: result.stopReason, errorMessage: result.errorMessage, errorStatus: result.errorStatus,
				text: result.content.filter(part => part.type === "text").map(part => part.text).join(""),
			};
		},
		async close() { await runner.emit({ type: "session_shutdown" }); },
	};
}
