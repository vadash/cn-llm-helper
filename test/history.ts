import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

export function retainedResponse(model: Model, index: number, text = `Retained answer ${index}.`): AssistantMessage {
	return {
		role: "assistant", api: model.api, provider: model.provider, model: model.id,
		content: [{ type: "text", text }], stopReason: "stop", timestamp: index * 2 + 2,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	};
}

export function seedHistory(manager: SessionManager, model: Model, turns: number, substantial = false): void {
	for (let index = 0; index < turns; index++) {
		manager.appendMessage({ role: "user", content: `Retained question ${index}.`, timestamp: index * 2 + 1 });
		manager.appendMessage(retainedResponse(model, index, substantial
			? `Retained answer ${index}. ${"The implementation preserves session ownership, cancellation boundaries, retained conversation history, native adapter behavior, and independent model selection. ".repeat(32)}`
			: undefined));
	}
}
