import { describe, expect, test } from "bun:test";
import type { AssistantMessageEvent, FetchImpl, Model, ProviderRetry, ProviderSessionState, StreamOptions } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { createRetryStream } from "../src/retry";
import { PAYLOAD_ROUTE, type RequestRoute } from "../src/state";
import { Clock } from "./clock";
import { context, frame, routeOptions, textEvents } from "./upstream";

type WireRequest = { at: number; body: Record<string, unknown> };

function progress() {
	const waiters = new Set<() => void>();
	let finished = false;
	const notify = () => { for (const check of [...waiters]) check(); };
	return {
		notify,
		finish() { finished = true; notify(); },
		until(predicate: () => boolean, description: string): Promise<void> {
			const { promise, resolve, reject } = Promise.withResolvers<void>();
			const check = () => {
				if (!predicate() && !finished) return;
				waiters.delete(check);
				if (predicate()) resolve();
				else reject(new Error(`Native stream ended before ${description}`));
			};
			waiters.add(check);
			check();
			return promise;
		},
	};
}

let sequence = 0;
function nativeFixture(config: {
	kind?: RequestRoute["kind"];
	websocket?: boolean;
	name?: string;
	maxHttpAttempts?: number;
	onResponse?: StreamOptions["onResponse"];
	post?: (index: number) => Response;
	poll?: (index: number) => Response;
}) {
	const clock = new Clock();
	const io = progress();
	const scheduled: Array<{ at: number; delay: number }> = [];
	const schedule = clock.setTimeout;
	clock.setTimeout = (callback, delay) => {
		const timer = schedule(callback, delay);
		scheduled.push({ at: clock.now(), delay });
		io.notify();
		return timer;
	};
	const posts: WireRequest[] = [];
	const gets: Array<{ at: number; path: string }> = [];
	const sockets: WireRequest[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request, server) {
			if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
				if (server.upgrade(request)) return;
				return new Response("Upgrade failed", { status: 400 });
			}
			if (request.method === "GET") {
				gets.push({ at: clock.now(), path: new URL(request.url).pathname });
				const response = config.poll?.(gets.length) ?? new Response("Not ready", { status: 404 });
				io.notify();
				return response;
			}
			posts.push({ at: clock.now(), body: await request.json() as Record<string, unknown> });
			const response = config.post?.(posts.length) ?? new Response("Unexpected HTTP dispatch", { status: 500 });
			io.notify();
			return response;
		},
		websocket: {
			message(socket, message) {
				sockets.push({ at: clock.now(), body: JSON.parse(String(message)) as Record<string, unknown> });
				socket.send(JSON.stringify({
					type: "error", status: 503,
					error: { type: "server_error", code: "server_error", message: "WebSocket upstream diagnostic 503" },
				}));
				io.notify();
			},
		},
	});
	const base = config.websocket
		? getBundledModel("openai", "gpt-5-mini")
		: getBundledModel("muse-code", "muse-spark-1.3");
	const selected = {
		...base, name: config.name ?? "Native recovery [Retry]", baseUrl: `http://127.0.0.1:${server.port}/v1`,
		preferWebsockets: config.websocket === true,
	} as Model<"openai-responses">;
	const reports: ProviderRetry[] = [];
	const logs: Array<{ action: string; fields?: Record<string, unknown> }> = [];
	const log = (action: string, fields?: Record<string, unknown>) => { logs.push({ action, fields }); };
	const controller = new AbortController();
	const providerSessionState = new Map<string, ProviderSessionState>();
	const route: RequestRoute = { sessionId: `native-recovery-${++sequence}`, agentId: "local", kind: config.kind ?? "main" };
	let fetchCalls = 0;
	const localFetch: FetchImpl = (input, init) => {
		fetchCalls++;
		return fetch(input, init);
	};
	const options: StreamOptions = routeOptions(route, localFetch, {
		signal: controller.signal, providerSessionState, statefulResponses: false, storeResponses: true,
		maxHttpAttempts: config.maxHttpAttempts, onResponse: config.onResponse,
		onProviderRetry(retry) { reports.push(retry); io.notify(); },
	});
	const stream = createRetryStream({ debug: log, warn: log, error: log }, clock)(selected, context, options);
	const events: AssistantMessageEvent[] = [];
	const drained = (async () => { for await (const event of stream) events.push(event); })();
	let settled = false;
	const result = stream.result().finally(() => { settled = true; io.finish(); });
	return {
		clock, io, posts, gets, sockets, reports, logs, events, result,
		get fetchCalls() { return fetchCalls; },
		get settled() { return settled; },
		waitForPoll(count: number) {
			return io.until(() => {
				const request = gets[count - 1];
				return request !== undefined && scheduled.some(timer => timer.at === request.at && timer.delay > 0 && timer.delay < 180_000);
			}, `stored-result GET ${count} and its pending wait`);
		},
		async close() {
			controller.abort();
			for (const state of providerSessionState.values()) state.close();
			await server.stop(true);
			await Promise.allSettled([result, drained]);
		},
	};
}

const responseId = "resp_stored_recovery";
function droppedReasoning(): Response {
	const item = { type: "reasoning", id: "rs_recovery", summary: [] };
	return new Response([
		{ type: "response.created", response: { id: responseId, status: "in_progress", output: [] } },
		{ type: "response.output_item.added", output_index: 0, item },
		{ type: "response.reasoning_summary_text.delta", output_index: 0, item_id: item.id, delta: "partial plan" },
	].map(frame).join(""), { headers: { "content-type": "text/event-stream" } });
}

function storedAnswer(): Response {
	return Response.json({
		id: responseId, object: "response", status: "completed",
		output: [
			{ type: "reasoning", id: "rs_recovery", summary: [{ type: "summary_text", text: "full resumed plan" }] },
			{ type: "message", id: "msg_recovery", role: "assistant", status: "completed",
				content: [{ type: "output_text", text: "adopted answer", annotations: [] }] },
		],
		usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 },
	});
}

function emptyCompletion(): Response {
	return new Response(frame({ type: "response.completed", response: {
		id: "resp_empty_recovery", status: "completed", output: [],
		usage: { input_tokens: 5, output_tokens: 0, total_tokens: 5 },
	} }), { headers: { "content-type": "text/event-stream" } });
}

describe("turn-only native adapter ownership", () => {
	test("ordinary HTTP errors retain the configured native attempt budget and successful response hook", async () => {
		const responses: number[] = [];
		const f = nativeFixture({
			name: "Astra [turn100]", maxHttpAttempts: 2,
			onResponse(response) { responses.push(response.status); },
			post: index => index === 1
				? Response.json({ error: { message: "ordinary upstream unavailable" } }, { status: 503, headers: { "retry-after-ms": "0" } })
				: new Response(textEvents("native recovery").map(frame).join(""), { headers: { "content-type": "text/event-stream" } }),
		});
		try {
			await f.io.until(() => f.settled, "ordinary native retry succeeds without plugin patience");
			const result = await f.result;
			expect(result.stopReason).toBe("stop");
			expect(result.content).toContainEqual(expect.objectContaining({ type: "text", text: "native recovery" }));
			expect(f.posts.map(request => request.at)).toEqual([0, 0]);
			expect(f.reports).toHaveLength(1);
			expect(f.reports[0]).toMatchObject({ maxAttempts: 2, status: 503, delayMs: 0 });
			expect(responses).toEqual([200]);
			expect(f.logs.some(log => log.fields?.deadline !== undefined)).toBe(false);
			expect(f.clock.pending).toBe(0);
		} finally { await f.close(); }
	});

	test("ordinary HTTP rejection stops at its native budget without opening a plugin window", async () => {
		const f = nativeFixture({
			name: "Astra [Turn100]", maxHttpAttempts: 2,
			post: () => Response.json({ error: { message: "ordinary upstream unavailable" } }, { status: 503, headers: { "retry-after-ms": "0" } }),
		});
		try {
			await f.io.until(() => f.settled, "ordinary native retry budget is spent");
			expect(await f.result).toMatchObject({ stopReason: "error", errorStatus: 503, errorMessage: expect.stringContaining("ordinary upstream unavailable") });
			expect(f.posts.map(request => request.at)).toEqual([0, 0]);
			expect(f.reports).toHaveLength(1);
			expect(f.reports[0]).toMatchObject({ maxAttempts: 2, status: 503, delayMs: 0 });
			expect(f.logs.some(log => log.fields?.deadline !== undefined)).toBe(false);
			expect(f.clock.pending).toBe(0);
		} finally { await f.close(); }
	});

	test.each([429, 503])("known HTTP %i rejection reaches lifecycle before native transport replay", async status => {
		const f = nativeFixture({
			name: "Sol [TURN100]", maxHttpAttempts: 4,
			post: () => Response.json({ error: { message: "Provider conversation rejected", param: "session_turn_limit_exceeded" } }, { status }),
		});
		try {
			await f.io.until(() => f.settled, "known limit is returned immediately");
			const result = await f.result;
			expect(result).toMatchObject({ stopReason: "error", errorStatus: status, errorMessage: expect.stringContaining("session_turn_limit_exceeded") });
			expect(result.errorInternal).not.toBe(true);
			expect(f.posts.map(request => request.at)).toEqual([0]);
			expect(f.reports).toEqual([]);
			expect(f.logs.some(log => log.action.endsWith("turn limit rejected"))).toBe(true);
			expect(f.clock.pending).toBe(0);
		} finally { await f.close(); }
	});
});

describe("native WebSocket recovery", () => {
	test.each([
		["main", 600_000, [0, 10_000, 30_000, 60_000, 120_000, 240_000, 360_000, 480_000]],
		["sub", 300_000, [0, 10_000, 30_000, 60_000, 120_000, 240_000]],
	] as const)("bounds actual response.create failures for %s without HTTP fetch", async (kind, window, expected) => {
		const f = nativeFixture({ kind, websocket: true });
		try {
			for (let index = 0; index < expected.length; index++) {
				await f.io.until(() => f.sockets.length > index && f.reports.filter(report => report.delayMs > 0).length > index,
					`WebSocket failure ${index + 1} reaches bounded recovery`);
				await f.clock.advance((expected[index + 1] ?? window) - f.clock.now());
			}
			const result = await f.result;
			expect(result).toMatchObject({ stopReason: "error", errorStatus: 503, errorMessage: expect.stringContaining("WebSocket upstream diagnostic 503") });
			expect(AIError.is(result.errorId, AIError.Flag.RetriesExhausted)).toBe(true);
			expect(f.sockets.map(request => request.at)).toEqual([...expected]);
			for (const request of f.sockets) {
				expect(request.body.type).toBe("response.create");
				expect(request.body).not.toHaveProperty(PAYLOAD_ROUTE);
			}
			expect(f.fetchCalls).toBe(0);
			expect(f.posts).toEqual([]);
			expect(f.gets).toEqual([]);
			expect(f.clock.now()).toBe(window);
			expect(f.clock.pending).toBe(0);
		} finally { await f.close(); }
	});
});

describe("native stored-result adoption", () => {
	test("polls every five seconds without inventing a plugin recovery episode", async () => {
		const f = nativeFixture({ post: droppedReasoning, poll: index => index < 3 ? new Response("Not ready", { status: 404 }) : storedAnswer() });
		try {
			await f.waitForPoll(1);
			expect(f.reports).toEqual([]);
			await f.clock.advance(5_000);
			await f.waitForPoll(2);
			expect(f.reports).toEqual([]);
			await f.clock.advance(5_000);
			await f.io.until(() => f.settled, "stored answer is adopted");
			const result = await f.result;
			expect(result).toMatchObject({ stopReason: "stop", responseId });
			expect(result.content).toContainEqual(expect.objectContaining({ type: "text", text: "adopted answer" }));
			expect(f.events.flatMap(event => event.type === "text_delta" ? [event.delta] : []).join("")).toBe("adopted answer");
			expect(f.posts.map(request => request.at)).toEqual([0]);
			expect(f.posts[0]?.body.store).toBe(true);
			expect(f.gets).toEqual([0, 5_000, 10_000].map(at => ({ at, path: `/v1/responses/${responseId}` })));
			expect(f.reports).toEqual([]);
			expect(f.logs.some(log => log.fields?.deadline !== undefined)).toBe(false);
			expect(f.clock.pending).toBe(0);
		} finally { await f.close(); }
	});

	test("does not reuse an earlier native retry notification or advance backoff while polling", async () => {
		const f = nativeFixture({
			post: index => index === 1 ? emptyCompletion() : droppedReasoning(),
			poll: index => index < 3 ? new Response("Not ready", { status: 404 }) : storedAnswer(),
		});
		try {
			await f.io.until(() => f.reports.some(report => report.delayMs > 0), "empty completion schedules its genuine retry");
			await f.clock.advance(10_000);
			await f.waitForPoll(1);
			const beforePolling = [...f.reports];
			await f.clock.advance(5_000);
			await f.waitForPoll(2);
			expect(f.reports).toEqual(beforePolling);
			await f.clock.advance(5_000);
			await f.io.until(() => f.settled, "stored answer succeeds after the genuine retry");
			expect(await f.result).toMatchObject({ stopReason: "stop", responseId });
			expect(f.posts.map(request => request.at)).toEqual([0, 10_000]);
			expect(f.gets.map(request => request.at)).toEqual([10_000, 15_000, 20_000]);
			expect(f.reports.filter(report => report.delayMs > 0).map(report => ({ at: report.at, delay: report.delayMs })))
				.toEqual([{ at: 0, delay: 10_000 }]);
			expect(f.logs.filter(log => log.action.endsWith(": waiting"))).toHaveLength(1);
			expect(f.clock.pending).toBe(0);
		} finally { await f.close(); }
	});

	test.each([["main", 600_000], ["sub", 300_000]] as const)("caps a native five-second poll at the existing %s deadline", async (kind, window) => {
		const f = nativeFixture({
			kind,
			post: index => index === 1
				? Response.json({ error: { message: "Original upstream diagnostic 503" } }, { status: 503, headers: { "retry-after": String((window - 2_000) / 1_000) } })
				: droppedReasoning(),
		});
		try {
			await f.io.until(() => f.reports.some(report => report.delayMs > 0), "server minimum starts the fixed episode");
			await f.clock.advance(window - 2_000);
			await f.waitForPoll(1);
			await f.clock.advance(1_999);
			expect(f.settled).toBe(false);
			expect(f.gets).toEqual([{ at: window - 2_000, path: `/v1/responses/${responseId}` }]);
			await f.clock.advance(1);
			await f.io.until(() => f.settled, "outer deadline cancels native adoption polling");
			expect((await f.result).stopReason).toBe("error");
			expect(f.clock.now()).toBe(window);
			expect(f.posts.map(request => request.at)).toEqual([0, window - 2_000]);
			expect(f.reports.filter(report => report.delayMs > 0).map(report => report.delayMs)).toEqual([window - 2_000]);
			expect(f.clock.pending).toBe(0);
			await f.clock.advance(5_000);
			expect(f.gets).toHaveLength(1);
		} finally { await f.close(); }
	});
});
