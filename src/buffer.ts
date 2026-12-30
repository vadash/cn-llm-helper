import type { AssistantMessage, AssistantMessageEvent, AssistantMessageEventStream, RawSseEvent } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { emptyStop, internalFailure } from "./protection";

type Output = Exclude<AssistantMessageEvent, { type: "done" | "error" }>;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_EVENTS = 131_072;

function validArguments(value: string): boolean {
	try {
		const args: unknown = JSON.parse(value);
		return args !== null && typeof args === "object" && !Array.isArray(args);
	} catch { return false; }
}

export class ResponseBuffer {
	private readonly events: Output[] = [];
	private readonly deltaBytes = new Map<number, number>();
	private readonly completedCalls = new Set<string>();
	private invalid?: string;
	private lastUpdate = -Infinity;
	bytes = 0;
	private unsafe = false;
	private truncated = false;

	private readonly hostedTools: boolean;

	constructor(readonly started: number, payload: unknown) {
		const tools = payload && typeof payload === "object" && "tools" in payload ? payload.tools : undefined;
		this.hostedTools = Array.isArray(tools) && tools.some(tool => tool.type !== "function" && tool.type !== "custom");
	}

	// Hosted actions can be absent from normalized output. The native decoder also
	// repairs partial JSON, which is not proof that the provider finished a call.
	observe({ event, data }: RawSseEvent): void {
		// A stream can drop before a hosted action reports its result. HTTP rejections never enter this path.
		if (this.hostedTools && event?.startsWith("response.")) this.unsafe = true;
		if (event !== "response.output_item.added" && event !== "response.output_item.done" && event !== "response.function_call_arguments.done"
			&& event !== "response.completed" && event !== "response.done" && event !== "response.incomplete") return;
		try {
			const { item, response, arguments: args } = JSON.parse(data);
			if (event === "response.function_call_arguments.done" && typeof args === "string" && args.trim() && !validArguments(args)) {
				this.invalid = "Invalid buffered function arguments";
			}
			if (event === "response.incomplete" || response?.status === "incomplete") this.truncated = true;
			if (response?.status && response.status !== "completed") this.invalid = "Invalid terminal response status";
			if (!item) return;
			if (!["message", "reasoning", "thinking", "function_call", "custom_tool_call"].includes(item.type)) this.unsafe = true;
			if (event !== "response.output_item.done") return;
			if (item.status && item.status !== "completed") this.invalid = "Unfinished response item";
			if (item.type === "function_call" && typeof item.arguments === "string" && item.arguments.trim() && !validArguments(item.arguments)) {
				this.invalid = "Invalid buffered function arguments";
			}
		} catch {
			this.invalid = "Malformed response event";
		}
	}

	add(event: Output, now: number): boolean {
		let bytes = 0;
		if ("delta" in event) {
			bytes = Buffer.byteLength(event.delta);
			this.deltaBytes.set(event.contentIndex, (this.deltaBytes.get(event.contentIndex) ?? 0) + bytes);
		} else if (event.type === "image_end") {
			this.unsafe = true;
			bytes = Buffer.byteLength(event.content.data);
		} else if (event.type === "text_end" || event.type === "thinking_end" || event.type === "toolcall_end") {
			const received = this.deltaBytes.get(event.contentIndex) ?? 0;
			this.deltaBytes.delete(event.contentIndex);
			if (event.type === "toolcall_end") {
				const call = event.toolCall;
				if (call.providerMetadata) this.unsafe = true;
				if (!call.id || !call.name || this.completedCalls.has(call.id)) this.invalid = "Invalid or duplicate buffered tool call";
				this.completedCalls.add(call.id);
				bytes = Buffer.byteLength(JSON.stringify(call.arguments));
			} else bytes = Buffer.byteLength(event.content);
			bytes = Math.max(0, bytes - received);
		}
		this.bytes += bytes;
		if (this.bytes > MAX_OUTPUT_BYTES || this.events.length >= MAX_EVENTS) throw new Error("Response buffer limit exceeded (8 MiB or 131072 events)");
		this.events.push(event);
		if (!bytes || now - this.lastUpdate < 500) return false;
		this.lastUpdate = now;
		return true;
	}

	private validate(result: AssistantMessage): string | undefined {
		if (this.truncated || result.stopReason === "length") {
			this.truncated = true;
			return "Buffered response was truncated before completion";
		}
		if (this.invalid) return this.invalid;
		let calls = 0;
		for (const block of result.content) {
			if (block.type !== "toolCall") continue;
			if (!this.completedCalls.has(block.id)) return "Unfinished buffered tool call";
			calls++;
		}
		if (calls !== this.completedCalls.size || (calls > 0) !== (result.stopReason === "toolUse")) return "Inconsistent buffered tool calls";
	}

	settle(result: AssistantMessage, stream: AssistantMessageEventStream, acceptEmptyResponse: boolean | undefined,
		diagnostic: (level: "warn", action: string, failure: AssistantMessage) => void): { result: AssistantMessage; retryable: boolean } {
		const failed = result.stopReason === "error" || result.stopReason === "aborted";
		const reason = failed ? undefined : this.validate(result);
		if (!failed && !reason && !emptyStop(result, acceptEmptyResponse)) {
			for (const event of this.events) stream.push(event);
			return { result, retryable: false };
		}

		const error: AssistantMessage = { ...result, content: [], providerPayload: undefined };
		if (!failed) {
			error.stopReason = "error";
			error.errorMessage = reason ?? "Empty upstream completion";
			if (!reason) error.errorId = AIError.create(AIError.Flag.EmptyResponse);
		}
		if (this.unsafe && error.stopReason === "error" && !error.errorInternal) {
			diagnostic("warn", "replay blocked after possible provider-side effects", error);
			// An empty transient error would let OMP replay the hidden operation.
			error.errorMessage = "Buffered response failed after possible provider-side effects; replay blocked";
			internalFailure(error);
		}
		return { result: error, retryable: error.stopReason === "error" && !error.errorInternal && !this.truncated };
	}
}
