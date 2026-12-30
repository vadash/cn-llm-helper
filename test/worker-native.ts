import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { type as schema } from "@oh-my-pi/omptype";
import type { Model, StreamOptions } from "@oh-my-pi/pi-ai";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import cnLlmHelper from "../src/index";
import { seedHistory } from "./history";

export interface NativeSnapshot {
	sessionId: string;
	compactions: Array<string | undefined>;
	retainedTurns: number;
	answers: string[];
	failures: string[];
	continuations: number;
}

export interface NativeWorker {
	session: AgentSession;
	run(): Promise<void>;
	snapshot(): NativeSnapshot;
}

export async function openNativeWorker(registry: ModelRegistry, bus: EventBus, cwd: string, agentId: string, depth: number, selected: Model): Promise<NativeWorker> {
	const model = { ...selected, compactionModel: `${selected.provider}/summary`, preferWebsockets: false } as Model;
	const manager = SessionManager.inMemory(cwd);
	seedHistory(manager, model, model.id === "turn-tools" ? 94 : 12);
	const runtime = new ExtensionRuntime();
	const extension = await loadExtensionFromFactory(cnLlmHelper, cwd, bus, runtime, `native-${agentId}`);
	const runner = new ExtensionRunner([extension], runtime, cwd, manager, registry, undefined, undefined, undefined, undefined,
		{ kind: "sub", id: agentId, name: "task", depth, parentId: depth > 1 ? "worker-a" : "Main" });
	const onPayload: NonNullable<StreamOptions["onPayload"]> = (payload, actual, signal) => runner.emitBeforeProviderRequest(payload, actual, signal);
	const tools: AgentTool[] = model.id === "turn-tools" ? [{
		name: "wait", label: "Wait", description: "Wait for local cancellation", parameters: schema({}),
		async execute(_id, _params, signal) {
			bus.emit("cn-test:tool-started", agentId);
			const gate = Promise.withResolvers<never>();
			const abort = () => gate.reject(signal?.reason);
			if (signal?.aborted) abort();
			else signal?.addEventListener("abort", abort, { once: true });
			return gate.promise;
		},
	}] : [];
	const session = new AgentSession({
		agent: new Agent({ initialState: { model, systemPrompt: ["Local worker turn protection"], tools, messages: manager.buildSessionContext().messages },
			getApiKey: actual => registry.getApiKey(actual), onPayload }),
		sessionManager: manager, modelRegistry: registry, extensionRunner: runner, onPayload,
		settings: Settings.isolated({ "retry.enabled": false, "compaction.enabled": false, "compaction.keepRecentTokens": 1 }),
		agentId, agentKind: "sub",
	});
	const answers: string[] = [];
	const failures: string[] = [];
	session.subscribe(event => {
		if (event.type !== "message_end" || event.message.role !== "assistant") return;
		if (event.message.stopReason === "error" || event.message.stopReason === "aborted") failures.push(event.message.errorMessage ?? event.message.stopReason);
		else answers.push(event.message.content.filter(part => part.type === "text").map(part => part.text).join(""));
	});
	await initializeExtensions(session, {
		reportSendError: (_action, error) => { throw error; },
		reportRuntimeError: error => { throw new Error(error.error); },
	});
	return {
		session,
		async run() { await session.prompt("Continue the local worker task"); await session.waitForIdle(); },
		snapshot(): NativeSnapshot {
			return {
				sessionId: manager.getSessionId(),
				compactions: manager.getBranch().filter(entry => entry.type === "compaction").map(entry => entry.method),
				retainedTurns: manager.buildSessionContext().messages.filter(message => message.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted").length,
				answers: [...answers], failures: [...failures],
				continuations: manager.getBranch().filter(entry => entry.type === "custom_message" && entry.customType === "cn-llm-helper:continue").length,
			};
		},
	};
}
