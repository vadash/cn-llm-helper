import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { stripRawHttpRequestDiagnostics } from "@oh-my-pi/pi-ai/utils/http-inspector";

export const FIRST_OUTPUT_MS = 180_000;
export const WINDOWS = { main: 600_000, sub: 300_000 } as const;
export const DELAYS = [10_000, 20_000, 30_000, 60_000, 120_000] as const;
export const TURN_THRESHOLD = 95;
export const EMERGENCY_LIMIT = 1;

export function sanitizedReason(message?: string): string | undefined {
	if (!message) return undefined;
	// Provider diagnostics can quote the prompt, so logs use categories while the native result retains the diagnostic.
	if (/^Retry (?:requesting|recovered|cancelled)$/.test(message)) return message;
	if (/^Retry exhausted:/.test(message)) return "Retry exhausted";
	if (/empty/i.test(message)) return "Empty upstream completion";
	if (/timeout|timed out|no meaningful output/i.test(message)) return "Upstream output timeout";
	if (/connection|network|socket|reset/i.test(message)) return "Upstream connection failure";
	if (/abort|cancel/i.test(message)) return "Request cancelled";
	return "Upstream request failed";
}

export function hasCodexTag(model: Pick<Model, "name">): boolean {
	return /\[codex\]/i.test(model.name);
}

export function hasRetryTag(model: Pick<Model, "name">): boolean {
	return /\[retry\]/i.test(model.name);
}

export function isRetryModel(model: Pick<Model, "name" | "api"> | undefined): boolean {
	return model?.api === "openai-responses" && hasRetryTag(model);
}

export function hasBufferTag(model: Pick<Model, "name">): boolean {
	return /\[buffer\]/i.test(model.name);
}

export function isBufferModel(model: Pick<Model, "name" | "api"> | undefined): boolean {
	return model?.api === "openai-responses" && hasBufferTag(model);
}

export function hasTurnTag(model: Pick<Model, "name">): boolean {
	return /\[turn100\]/i.test(model.name);
}

export function isTurnModel(model: Pick<Model, "name" | "api"> | undefined): boolean {
	return model?.api === "openai-responses" && hasTurnTag(model);
}

export function internalFailure(result: AssistantMessage): AssistantMessage {
	result.errorInternal = true;
	result.errorId = undefined;
	result.errorStatus = undefined;
	result.errorClassificationMessage = "Local extension failure";
	return result;
}

export function emptyStop(result: AssistantMessage, acceptEmptyResponse?: boolean): boolean {
	return !acceptEmptyResponse && result.stopReason === "stop" && !result.stopDetails
		&& !result.content.some(block => block.type === "toolCall" || block.type === "image" || (block.type === "text" && /\S/.test(block.text)));
}

export function isTurnLimitError(error: AssistantMessage | string): boolean {
	let diagnostic: string;
	if (typeof error === "string") {
		diagnostic = stripRawHttpRequestDiagnostics(error);
	} else {
		if (error.stopReason !== "error" || error.errorInternal || error.errorFromAgentLoop) return false;
		diagnostic = error.errorClassificationMessage ?? stripRawHttpRequestDiagnostics(error.errorMessage ?? "");
	}
	return /(?<![\w])session_turn_limit_exceeded(?![\w])/.test(diagnostic);
}
