import type { Context, FetchImpl, Model, StreamOptions } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { PAYLOAD_ROUTE, type RequestRoute } from "../src/state";
import type { Clock } from "./clock";

export const model: Model<"openai-responses"> = {
	...getBundledModel("openai", "gpt-5-mini") as Model<"openai-responses">,
	provider: "local-script",
	baseUrl: "http://localhost:1/v1",
	name: "Local [Retry]",
	preferWebsockets: false,
};

export const context: Context = {
	messages: [{ role: "user", content: "hello", timestamp: 0 }],
};

export interface UpstreamRequest {
	at: number;
	body: Record<string, unknown>;
	headers: Headers;
	signal: AbortSignal;
}

export type UpstreamStep = (request: UpstreamRequest) => Response | Promise<Response>;

export class Upstream {
	readonly requests: UpstreamRequest[] = [];
	readonly fetch: FetchImpl;

	constructor(clock: Clock, steps: UpstreamStep[], repeat?: UpstreamStep) {
		this.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
			const request: UpstreamRequest = {
				at: clock.now(),
				body: JSON.parse(String(init?.body)),
				headers: new Headers(init?.headers),
				signal: init?.signal as AbortSignal,
			};
			this.requests.push(request);
			const step = steps.shift() ?? repeat;
			if (!step) throw new Error("Unexpected upstream request");
			return step(request);
		}) as FetchImpl;
	}
}

export function routeOptions(route: RequestRoute, fetch: FetchImpl, extra: StreamOptions = {}): StreamOptions {
	return {
		apiKey: "local-test-only",
		sessionId: `provider-${route.sessionId}`,
		fetch,
		streamFirstEventTimeoutMs: 0,
		streamIdleTimeoutMs: 0,
		...extra,
		onPayload: async (payload, requestModel, signal) => {
			const replacement = await extra.onPayload?.(payload, requestModel, signal);
			const body = (replacement ?? payload) as Record<string, unknown>;
			body[PAYLOAD_ROUTE] = route;
			return body;
		},
	};
}

export function http(status: number, headers?: HeadersInit, message = `upstream diagnostic ${status}`): UpstreamStep {
	return () => Response.json({ error: { message } }, { status, headers });
}

export function reset(): UpstreamStep {
	return () => { throw Object.assign(new Error("Connection reset by peer"), { code: "ECONNRESET" }); };
}

export function frame(event: unknown): string {
	return `data: ${JSON.stringify(event)}\n\n`;
}

export function textEvents(text = "answer"): unknown[] {
	return [
		{ type: "response.created", response: { id: "resp_local" } },
		{ type: "response.output_item.added", item: { type: "message", id: "msg_local", role: "assistant", status: "in_progress", content: [] } },
		{ type: "response.content_part.added", part: { type: "output_text", text: "" } },
		{ type: "response.output_text.delta", delta: text },
		{ type: "response.output_item.done", item: { type: "message", id: "msg_local", role: "assistant", status: "completed", content: [{ type: "output_text", text }] } },
		completed(),
	];
}

export function completed(): unknown {
	return {
		type: "response.completed",
		response: { id: "resp_local", status: "completed", usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 } },
	};
}

export function success(text = "answer"): UpstreamStep {
	return () => new Response(textEvents(text).map(frame).join(""), { headers: { "content-type": "text/event-stream" } });
}

export interface StreamChunk {
	after: number;
	data?: string;
	error?: Error;
	end?: boolean;
}

export function streaming(clock: Clock, chunks: StreamChunk[]) {
	const observation = { aborted: 0, active: 0, emitted: 0 };
	const step: UpstreamStep = request => {
		observation.active++;
		const timers: Array<ReturnType<typeof setTimeout>> = [];
		let closed = false;
		const finish = () => {
			if (closed) return;
			closed = true;
			observation.active--;
			for (const timer of timers) clock.clearTimeout(timer);
			request.signal.removeEventListener("abort", abort);
		};
		let controller: ReadableStreamDefaultController<Uint8Array>;
		const abort = () => {
			if (closed) return;
			observation.aborted++;
			finish();
			controller.error(request.signal.reason);
		};
		const body = new ReadableStream<Uint8Array>({
			start(value) {
				controller = value;
				request.signal.addEventListener("abort", abort, { once: true });
				let delay = 0;
				for (const chunk of chunks) {
					delay += chunk.after;
					timers.push(clock.setTimeout(() => {
						if (closed) return;
						if (chunk.error) { finish(); controller.error(chunk.error); }
						else {
							if (chunk.data) { observation.emitted++; controller.enqueue(new TextEncoder().encode(chunk.data)); }
							if (chunk.end) { finish(); controller.close(); }
						}
					}, delay));
				}
			},
			cancel() { finish(); },
		});
		return new Response(body, { headers: { "content-type": "text/event-stream" } });
	};
	return { step, observation };
}

export function silent(_clock: Clock) {
	const observation = { aborted: 0, active: 0 };
	const step: UpstreamStep = request => {
		observation.active++;
		const { promise, reject } = Promise.withResolvers<Response>();
		request.signal.addEventListener("abort", () => {
			observation.active--;
			observation.aborted++;
			reject(request.signal.reason);
		}, { once: true });
		return promise;
	};
	return { step, observation };
}
