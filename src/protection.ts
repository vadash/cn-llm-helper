import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { stripRawHttpRequestDiagnostics } from "@oh-my-pi/pi-ai/utils/http-inspector";

export const FIRST_OUTPUT_MS = 180_000;
export const WINDOWS = { main: 600_000, sub: 300_000 } as const;
export const DELAYS = [10_000, 20_000, 30_000, 60_000, 120_000] as const;
export const TURN_THRESHOLD = 95;
export const EMERGENCY_LIMIT = 1;

export function hasRetryTag(model: Pick<Model, "name">): boolean {
	return /\[retry\]/i.test(model.name);
}

export function isRetryModel(model: Pick<Model, "name" | "api"> | undefined): boolean {
	return model?.api === "openai-responses" && hasRetryTag(model);
}

export function hasTurnTag(model: Pick<Model, "name">): boolean {
	return /\[turn100\]/i.test(model.name);
}

export function isTurnModel(model: Pick<Model, "name" | "api"> | undefined): boolean {
	return model?.api === "openai-responses" && hasTurnTag(model);
}

export function isTurnLimitError(message: AssistantMessage): boolean {
	if (message.stopReason !== "error" || message.errorInternal || message.errorFromAgentLoop) return false;
	const diagnostic = message.errorClassificationMessage ?? stripRawHttpRequestDiagnostics(message.errorMessage ?? "");
	return /(?<![\w])session_turn_limit_exceeded(?![\w])/.test(diagnostic);
}
