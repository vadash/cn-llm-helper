import { describe, expect, test } from "bun:test";
import type { AssistantMessage, AssistantMessageEvent, AssistantMessageEventStream, DiscardedAttemptReason, Model, ProviderRetry, StreamOptions } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/register-builtins";
import { createRetryStream } from "../src/retry";
import { hasRetryTag, hasTurnTag, isRetryModel, isTurnModel, isTurnLimitError } from "../src/protection";
import { getState, PAYLOAD_ROUTE, type RequestRoute } from "../src/state";
import { Clock } from "./clock";
import { completed, context, frame, http, model, reset, routeOptions, silent, streaming, success, textEvents, Upstream, type UpstreamStep } from "./upstream";

// Resolve the native lazy import before virtual time is advanced.
await streamOpenAIResponses(model, context, { apiKey: "local-test", fetch: new Upstream(new Clock(), [success()]).fetch }).result();

const main: RequestRoute = { sessionId: "retry-main", agentId: "main", kind: "main" };
const child: RequestRoute = { sessionId: "retry-child", agentId: "child", kind: "sub" };

function fixture(steps: UpstreamStep[], config: { route?: RequestRoute; clock?: Clock; repeat?: UpstreamStep; options?: StreamOptions; selected?: Model } = {}) {
	const clock = config.clock ?? new Clock();
	const upstream = new Upstream(clock, steps, config.repeat);
	const logs: Array<{ action: string; fields?: Record<string, unknown> }> = [];
	const logger = {
		debug: (action: string, fields?: Record<string, unknown>) => { logs.push({ action, fields }); },
		warn: (action: string, fields?: Record<string, unknown>) => { logs.push({ action, fields }); },
		error: (action: string, fields?: Record<string, unknown>) => { logs.push({ action, fields }); },
	};
	const reports: ProviderRetry[] = [];
	const options = routeOptions(config.route ?? main, upstream.fetch, {
		...config.options,
		onProviderRetry: (retry, requestModel) => { reports.push(retry); config.options?.onProviderRetry?.(retry, requestModel); },
	});
	const hook = createRetryStream(logger, clock);
	const stream = hook(config.selected ?? model, context, options);
	const events: AssistantMessageEvent[] = [];
	const drained = (async () => { for await (const event of stream) events.push(event); })();
	return { clock, upstream, logs, reports, options, hook, stream, events, drained };
}

async function terminal(f: { clock: Clock; stream: AssistantMessageEventStream; drained: Promise<void> }, ms = 600_000) {
	await f.clock.advance(ms);
	const result = await f.stream.result();
	await f.drained;
	return result;
}

describe("literal activation and native delegation", () => {
	test.each(["[Retry]", "[retry]", "[RETRY]", "Sol [ReTrY] [Turn100]"])("activates literal tag %s", name => {
		expect(hasRetryTag({ name })).toBe(true);
	});

	test.each(["plain", "anyrouter xingchi", "[INF]", "[Turn100]", "[RetrySoon]", "Retry", "[ Retry ]"])("leaves ordinary errors for %s native", async name => {
		const f = fixture([http(400)], { selected: { ...model, name } });
		const result = await terminal(f, 0);
		expect(result.errorStatus).toBe(400);
		expect(f.upstream.requests.map(r => r.at)).toEqual([0]);
		expect(f.clock.pending).toBe(0);
		expect(f.upstream.requests[0]?.body).not.toHaveProperty(PAYLOAD_ROUTE);
		expect(getState(main.sessionId)?.enabled).toBe(false);
	});

	test("unknown routes preserve the native HTTP budget", async () => {
		const clock = new Clock();
		const upstream = new Upstream(clock, [http(503, { "retry-after-ms": "0" }), success()]);
		const reports: ProviderRetry[] = [];
		const stream = createRetryStream({ debug() {}, warn() {}, error() {} }, clock)(model, context, {
			apiKey: "local-test", fetch: upstream.fetch, maxHttpAttempts: 2,
			providerRetryWait: async () => {}, onProviderRetry: r => { reports.push(r); },
		});
		const result = await stream.result();
		expect(result.stopReason).toBe("stop");
		expect(upstream.requests).toHaveLength(2);
		expect(reports[0]?.status).toBe(503);
		expect(clock.pending).toBe(0);
	});

	test.each(["[Retry]", "[Turn100]", "[retry] [turn100]"])("tagged unsupported transport %s uses its own native adapter and warns", async tags => {
		const f = fixture([() => new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })], {
			selected: { ...model, api: "openai-completions", name: `Other ${tags}` } as Model,
			options: { acceptEmptyResponse: true, maxHttpAttempts: 1 },
		});
		await terminal(f, 0);
		expect(f.upstream.requests[0]?.body).toHaveProperty("messages");
		expect(f.upstream.requests[0]?.body).not.toHaveProperty(PAYLOAD_ROUTE);
		expect(f.logs.some(log => log.action.includes("require openai-responses"))).toBe(true);
	});

	test.each(["parentSessionId", "forkEffortControls", "anthropicCompaction", "codexCompaction"] as const)("bypasses side routing %s without hiding conversation state", async key => {
		const owner = fixture([success()]);
		await terminal(owner, 0);
		const before = getState(main.sessionId);
		const side = fixture([http(400)], { options: { [key]: key === "parentSessionId" ? "parent" : true } as StreamOptions });
		const result = await terminal(side, 0);
		expect(result.errorStatus).toBe(400);
		expect(side.upstream.requests).toHaveLength(1);
		expect(side.upstream.requests[0]?.body).not.toHaveProperty(PAYLOAD_ROUTE);
		expect(getState(main.sessionId)).toBe(before);
	});

	test("preserves prepared payload replacement, authentication, callbacks and streaming", async () => {
		let payloadCalls = 0;
		let responseStatus = 0;
		const f = fixture([success("live")], { options: {
			headers: { "x-request-test": "preserved" },
			onPayload: payload => { payloadCalls++; return { ...(payload as object), temperature: 0.25 }; },
			onResponse: response => { responseStatus = response.status; },
		} });
		const result = await terminal(f, 0);
		expect(result.content).toContainEqual(expect.objectContaining({ type: "text", text: "live" }));
		expect(payloadCalls).toBe(1);
		expect(f.logs.some(l => l.action.endsWith(": terminal") && l.fields?.buffered === false && l.fields.hasText === true)).toBe(true);
		expect(responseStatus).toBe(200);
		expect(f.upstream.requests[0]?.headers.get("authorization")).toBe("Bearer local-test-only");
		expect(f.upstream.requests[0]?.headers.get("x-request-test")).toBe("preserved");
		expect(f.upstream.requests[0]?.body.temperature).toBe(0.25);
		expect(f.upstream.requests[0]?.body).not.toHaveProperty(PAYLOAD_ROUTE);
	});
});

describe("transactional Responses delivery", () => {
	const selected = { ...model, name: "Local [Retry] [BuFfEr] [Turn100]" };
	const sse = (...events: unknown[]): UpstreamStep => () => new Response(events.map(frame).join(""), { headers: { "content-type": "text/event-stream" } });
	const call = { type: "function_call", id: "fc_one", call_id: "call_one", name: "record", arguments: '{"value":"ok"}', status: "completed" };
	const toolStart = { type: "response.output_item.added", output_index: 0, item: { ...call, arguments: "", status: "in_progress" } };
	const toolEnd = { type: "response.output_item.done", output_index: 0, item: call };

	test.each([selected.name, "Local [Buffer]"])("%s holds events until completion, not just first output", async name => {
		const clock = new Clock();
		const parts = textEvents("answer");
		const live = streaming(clock, [
			{ after: 1_500, data: parts.slice(0, 4).map(frame).join("") },
			{ after: 180_000, data: parts.slice(4).map(frame).join(""), end: true },
		]);
		const f = fixture([live.step], { clock, selected: { ...model, name } });
		await clock.advance(180_001);
		expect(f.events).toEqual([]);
		expect(getState(main.sessionId)?.buffering).toMatchObject({ bytes: 6, elapsedMs: 1500 });
		const result = await terminal(f, 1_499);
		expect(result.stopReason).toBe("stop");
		expect(f.events.map(e => e.type)).toEqual(["start", "text_start", "text_delta", "text_end", "done"]);
		expect(f.events[2]).toMatchObject({ delta: "answer" });
		expect(getState(main.sessionId)?.buffering).toBeUndefined();
		expect(clock.pending).toBe(0);
	});

	test.each(["text", "thinking", "tool"])("drops failed %s before retry without leaking any events", async kind => {
		const prefix = kind === "text" ? textEvents("discard me").slice(0, 4) : kind === "tool" ? [toolStart, toolEnd] : [
			{ type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "rs_one", summary: [] } },
			{ type: "response.reasoning_summary_text.delta", output_index: 0, item_id: "rs_one", delta: "discard me" },
		];
		const f = fixture([sse(...prefix), success("clean response")], { selected });
		await f.clock.advance(9_999);
		expect(f.events).toEqual([]);
		expect(getState(main.sessionId)).toMatchObject({ phase: "waiting", deadline: 600_000 });
		expect((await terminal(f, 1)).stopReason).toBe("stop");
		expect(f.events.map(e => e.type)).toEqual(["start", "text_start", "text_delta", "text_end", "done"]);
		expect(f.events[2]).toMatchObject({ delta: "clean response" });
		expect(f.upstream.requests.map(r => r.at)).toEqual([0, 10_000]);
		expect(JSON.stringify(f.logs)).not.toMatch(/discard me|clean response/);
		expect(f.logs.some(l => l.action.endsWith(": terminal") && l.fields?.buffered === true && l.fields.stopReason === "stop")).toBe(true);
	});

	test.each(["unfinished", "malformed", "duplicate"])("rejects %s function calls before delivery", async kind => {
		const bad = kind === "unfinished" ? [toolStart] : kind === "malformed" ? [toolStart, { ...toolEnd, item: { ...call, arguments: '{"value":' } }]
			: [toolStart, toolEnd, { ...toolStart, output_index: 1 }, { ...toolEnd, output_index: 1 }];
		const f = fixture([sse(...bad, completed()), success("repaired")], { selected });
		expect((await terminal(f, 10_000)).content).toContainEqual(expect.objectContaining({ text: "repaired" }));
		expect(f.events.some(e => e.type.startsWith("toolcall"))).toBe(false);
	});

	test("preserves turn-limit precedence, native callbacks and independent retry settings", async () => {
		const f = fixture([http(400, undefined, "session_turn_limit_exceeded")], { selected });
		expect(isTurnLimitError(await terminal(f))).toBe(true);
		expect(f.upstream.requests).toHaveLength(1);
		const observed: string[] = [];
		const standalone = fixture([sse(toolStart, completed()), success("must not retry")], {
			selected: { ...model, name: "[Buffer]" }, options: { onSseEvent: e => { if (e.event) observed.push(e.event); } },
		});
		expect(await terminal(standalone)).toMatchObject({ stopReason: "error", content: [] });
		expect(observed).toContain("response.completed");
		expect(standalone.upstream.requests).toHaveLength(1);
	});

	test("does not replay hosted tool activity or publish failed partials", async () => {
		const item = { type: "web_search_call", id: "ws_one", status: "completed" };
		const f = fixture([sse({ ...toolEnd, item }, ...textEvents("private").slice(0, 4)), success("unsafe")], { selected });
		expect(await terminal(f)).toMatchObject({ stopReason: "error", content: [] });
		expect(f.events.map(e => e.type)).toEqual(["error"]);
		expect(f.upstream.requests).toHaveLength(1);
	});

	test("does not publish or retry truncated output at the token limit", async () => {
		const f = fixture([sse(...textEvents("cut off").slice(0, -1), { type: "response.incomplete", response: {
			status: "incomplete", incomplete_details: { reason: "max_output_tokens" },
		} })], { selected });
		expect(await terminal(f)).toMatchObject({ stopReason: "error", content: [] });
		expect(f.upstream.requests).toHaveLength(1);
		expect(f.events.map(e => e.type)).toEqual(["error"]);
	});

	test("aborts buffered work without flushing on cancellation or deadline", async () => {
		for (const cancel of [true, false]) {
			const clock = new Clock();
			const controller = new AbortController();
			const live = streaming(clock, [{ after: 0, data: textEvents("private").slice(0, 4).map(frame).join("") }]);
			const f = fixture([http(503), live.step], { clock, selected, options: { signal: controller.signal } });
			await clock.advance(11_000);
			if (cancel) controller.abort();
			const result = await terminal(f);
			expect(result).toMatchObject({ stopReason: cancel ? "aborted" : "error", content: [] });
			expect(AIError.is(result.errorId, AIError.Flag.RetriesExhausted)).toBe(!cancel);
			expect(f.events.map(e => e.type)).toEqual(["error"]);
			expect(live.observation.aborted).toBe(1);
			expect(clock.pending).toBe(0);
		}
	});

	test("stops an oversized attempt locally rather than streaming or retrying it", async () => {
		const f = fixture([sse(...textEvents("x".repeat(8 * 1024 * 1024 + 1)).slice(0, 4))], { selected });
		expect(await terminal(f)).toMatchObject({ stopReason: "error", errorInternal: true, errorMessage: expect.stringContaining("buffer limit"), content: [] });
		expect(f.upstream.requests).toHaveLength(1);
		expect(f.events.map(e => e.type)).toEqual(["error"]);
	});
});

describe("independent turn protection and known-limit precedence", () => {
	const token = "session_turn_limit_exceeded";
	const both = { ...model, name: "Sol [rEtRy] [tUrN100]" };
	const turnOnly = { ...model, name: "Astra [TuRn100]" };

	test.each([
		["Plain", false, false], ["[Retry]", true, false], ["[Turn100]", false, true],
		["Sol [RETRY] [turn100]", true, true], ["[INF]", false, false],
		["[Turn100Soon] [ Retry ]", false, false], ["Turn100", false, false],
	] as const)("independent literal tags in %s", (name, retry, turn) => {
		expect(hasRetryTag({ name })).toBe(retry);
		expect(hasTurnTag({ name })).toBe(turn);
		for (const api of ["openai-responses", "openai-completions"] as const) {
			expect(isRetryModel({ name, api })).toBe(retry && api === "openai-responses");
			expect(isTurnModel({ name, api })).toBe(turn && api === "openai-responses");
		}
	});

	test.each([400, 429, 503])("both tags return actual HTTP %i limit rejection without generic patience", async status => {
		const f = fixture([http(status, undefined, `param=${token}`), success("must not replay")], { selected: both });
		const result = await terminal(f, 0);
		expect(result).toMatchObject({ stopReason: "error", errorStatus: status, errorMessage: expect.stringContaining(token) });
		expect(result.errorInternal).not.toBe(true);
		expect(AIError.is(result.errorId, AIError.Flag.RetriesExhausted)).toBe(false);
		expect(f.upstream.requests.map(request => request.at)).toEqual([0]);
		expect(f.reports).toEqual([]);
		expect(f.clock.pending).toBe(0);
	});

	test.each([400, 429, 503])("turn-only bypasses native HTTP %i retries for the known diagnostic", async status => {
		const f = fixture([http(status, undefined, `param=${token}`), success("must not replay")], {
			selected: turnOnly, options: { maxHttpAttempts: 4 },
		});
		const result = await terminal(f, 0);
		expect(result).toMatchObject({ stopReason: "error", errorStatus: status, errorMessage: expect.stringContaining(token) });
		expect(result.errorInternal).not.toBe(true);
		expect(f.upstream.requests.map(request => request.at)).toEqual([0]);
		expect(f.reports).toEqual([]);
		expect(getState(main.sessionId)).toMatchObject({ enabled: false, turnEnabled: true });
		expect(f.clock.pending).toBe(0);
	});

	test.each(["message", "code", "param"])("recognizes token in upstream HTTP error.%s", async field => {
		const f = fixture([() => Response.json({ error: { message: "Provider conversation rejected", [field]: token } }, { status: 400 })], { selected: both });
		const result = await terminal(f, 0);
		expect(isTurnLimitError(result)).toBe(true);
		expect(result.errorStatus).toBe(400);
		expect(f.upstream.requests).toHaveLength(1);
		expect(f.reports).toEqual([]);
	});

	test.each(["response.failed", "error"])("turn-only stops native retry of transient %s with the exact token", async type => {
		const diagnostic = { code: "server_error", message: `Service unavailable: ${token}` };
		const event = type === "response.failed"
			? { type, response: { id: "resp_limit", status: "failed", error: diagnostic } }
			: { type, error: diagnostic };
		const f = fixture([() => new Response(frame(event), { headers: { "content-type": "text/event-stream" } }), success("must not replay")], { selected: turnOnly });
		const result = await terminal(f, 0);
		expect(result).toMatchObject({ stopReason: "error", errorMessage: expect.stringContaining(token) });
		expect(result.errorInternal).not.toBe(true);
		expect(f.upstream.requests).toHaveLength(1);
		expect(f.reports).toEqual([]);
		expect(f.clock.pending).toBe(0);
	});

	test.each(["session_turn_limit_exceeded_extra", "not_session_turn_limit_exceeded", "SESSION_TURN_LIMIT_EXCEEDED", "This conversation has reached 100 model turns"])("does not broaden the exact diagnostic to %s", async diagnostic => {
		const f = fixture([http(400, undefined, diagnostic), success()], { selected: both });
		expect((await terminal(f, 10_000)).stopReason).toBe("stop");
		expect(f.upstream.requests.map(request => request.at)).toEqual([0, 10_000]);
	});

	test("turn-only retains native stream retry timing for an ordinary transient rejection", async () => {
		const f = fixture([() => new Response(frame({ type: "response.failed", response: {
			status: "failed", error: { code: "server_error", message: "Service unavailable" },
		} }), { headers: { "content-type": "text/event-stream" } }), success()], { selected: turnOnly });
		expect((await terminal(f, 500)).stopReason).toBe("stop");
		expect(f.upstream.requests.map(request => request.at)).toEqual([0, 500]);
		expect(f.reports).toHaveLength(1);
		expect(f.reports[0]).toMatchObject({ maxAttempts: 2, delayMs: 500 });
		expect(f.logs.some(log => log.fields?.deadline !== undefined)).toBe(false);
		expect(f.clock.pending).toBe(0);
	});

	test("turn-only never applies the Retry first-output watchdog", async () => {
		const clock = new Clock();
		const controller = new AbortController();
		const quiet = silent(clock);
		const f = fixture([quiet.step], { selected: turnOnly, clock, options: { signal: controller.signal } });
		await clock.advance(180_000);
		expect(f.stream.done).toBe(false);
		expect(f.clock.pending).toBe(0);
		expect(quiet.observation.active).toBe(1);
		controller.abort(new Error("cancel native turn-only request"));
		expect((await terminal(f, 0)).stopReason).toBe("aborted");
		expect(quiet.observation).toEqual({ active: 0, aborted: 1 });
		expect(f.upstream.requests).toHaveLength(1);
	});

	test("provider-selected model tags replace activation across native fallback and reentry", async () => {
		const f = fixture([success()], { selected: both });
		await terminal(f, 0);
		for (const [selected, enabled, turnEnabled] of [
			[turnOnly, false, true], [model, true, false], [{ ...model, name: "Plain" }, false, false], [both, true, true],
		] as const) {
			const upstream = new Upstream(f.clock, [success()]);
			const result = f.hook(selected, context, routeOptions(main, upstream.fetch)).result();
			await f.clock.advance(0);
			expect((await result).stopReason).toBe("stop");
			expect(getState(main.sessionId)).toMatchObject({ enabled, turnEnabled });
		}
	});

	test("known-limit diagnostics remain native while logs omit provider text and secrets", async () => {
		const detail = `${token} PRIVATE_TEXT https://user:password@example.test/private?token=SECRET`;
		const f = fixture([http(400, undefined, detail)], { selected: both });
		const result = await terminal(f, 0);
		expect(result.errorMessage).toContain(detail);
		const diagnostics = JSON.stringify([f.logs, f.reports]);
		for (const secret of ["PRIVATE_TEXT", "password@example", "SECRET"]) expect(diagnostics).not.toContain(secret);
		expect(f.logs.some(log => log.action.endsWith("turn limit rejected") && log.fields?.status === 400)).toBe(true);
	});

	test("known-limit override preserves native special-error classification", async () => {
		const f = fixture([http(400, undefined, `maximum context length exceeded (${token})`)], { selected: both });
		const result = await terminal(f, 0);
		expect(result.errorStatus).toBe(400);
		expect(AIError.is(result.errorId, AIError.Flag.ContextOverflow)).toBe(true);
		expect(AIError.is(result.errorId, AIError.Flag.RetriesExhausted)).toBe(false);
		expect(f.upstream.requests).toHaveLength(1);
	});

	test("Retry-only still treats the exact limit as an ordinary generic failure", async () => {
		const f = fixture([http(400, undefined, token), success()]);
		expect((await terminal(f, 10_000)).stopReason).toBe("stop");
		expect(f.upstream.requests.map(request => request.at)).toEqual([0, 10_000]);
	});

	test.each([main, child])("both tags preserve the ordinary fixed $kind deadline", async route => {
		const f = fixture([http(429), http(503), reset(), http(401)], { selected: both, route, repeat: http(504) });
		const window = route.kind === "main" ? 600_000 : 300_000;
		const result = await terminal(f, window);
		expect(result.errorStatus).toBe(504);
		expect(AIError.is(result.errorId, AIError.Flag.RetriesExhausted)).toBe(true);
		expect(f.logs.filter(log => log.fields?.deadline).every(log => log.fields?.deadline === window)).toBe(true);
		expect(f.clock.pending).toBe(0);
	});

	test("caller cancellation wins over a concurrently returned known rejection", async () => {
		const controller = new AbortController();
		const f = fixture([request => { controller.abort(new Error("parent cancelled")); return http(400, undefined, token)(request); }], {
			selected: both, options: { signal: controller.signal },
		});
		const result = await terminal(f, 0);
		expect(result.stopReason).toBe("aborted");
		expect(isTurnLimitError(result)).toBe(false);
		expect(f.upstream.requests).toHaveLength(1);
		expect(f.clock.pending).toBe(0);
	});

	test.each(["text", "tool"])("known rejection after committed %s is forwarded without recovery or replay", async kind => {
		const clock = new Clock();
		const prefix = kind === "text" ? textEvents("retained").slice(0, 4) : [
			{ type: "response.output_item.added", item: { type: "function_call", id: "fc_limit", call_id: "call_limit", name: "run", arguments: "" } },
			{ type: "response.function_call_arguments.delta", item_id: "fc_limit", delta: '{"value":' },
		];
		const live = streaming(clock, [{ after: 0, data: prefix.map(frame).join("") }, {
			after: 1_000, data: frame({ type: "response.failed", response: { status: "failed", error: { code: token, message: "limit rejection" } } }), end: true,
		}]);
		const f = fixture([live.step, success("must not replay")], { selected: both, clock });
		const result = await terminal(f, 1_000);
		expect(result).toMatchObject({ stopReason: "error", errorMessage: expect.stringContaining(token) });
		expect(result.content.some(block => block.type === (kind === "text" ? "text" : "toolCall"))).toBe(true);
		expect(f.upstream.requests).toHaveLength(1);
		expect(f.reports).toEqual([]);
		expect(f.clock.pending).toBe(0);
	});

	test.each(["payload", "response"])("a local %s callback mentioning the token is never maintenance", async where => {
		const fail = () => { throw new Error(token); };
		const f = fixture([success()], { selected: both, options: where === "payload" ? { onPayload: fail } : { onResponse: fail } });
		const result = await terminal(f, 0);
		expect(result.errorInternal).toBe(true);
		expect(isTurnLimitError(result)).toBe(false);
		expect(f.upstream.requests).toHaveLength(where === "payload" ? 0 : 1);
		expect(f.clock.pending).toBe(0);
	});
});

describe("one finite upstream recovery episode", () => {
	test.each([400, 401, 403, 429, 500, 502, 503, 504])("retries HTTP %i then preserves its real exhausted diagnostic", async status => {
		const f = fixture([], { repeat: http(status) });
		const result = await terminal(f);
		expect(result.stopReason).toBe("error");
		expect(result.errorStatus).toBe(status);
		expect(result.errorMessage).toContain(`upstream diagnostic ${status}`);
		expect(AIError.is(result.errorId, AIError.Flag.RetriesExhausted)).toBe(true);
		expect(f.upstream.requests.map(r => r.at)).toEqual([0, 10_000, 30_000, 60_000, 120_000, 240_000, 360_000, 480_000]);
		expect(f.clock.now()).toBe(600_000);
		expect(f.clock.pending).toBe(0);
		expect(getState(main.sessionId)).toMatchObject({ enabled: true, phase: "enabled" });
	});

	test.each([
		["reset", reset()],
		["malformed SSE", () => new Response("data: {invalid\n\n", { headers: { "content-type": "text/event-stream" } })],
		["empty body", () => new Response("", { headers: { "content-type": "text/event-stream" } })],
		["missing body", () => new Response(null)],
		["empty completion", () => new Response(frame(completed()), { headers: { "content-type": "text/event-stream" } })],
	] satisfies Array<[string, UpstreamStep]>)("bounds %s through the real adapter", async (_name, step) => {
		const f = fixture([], { repeat: step });
		const result = await terminal(f);
		expect(result.stopReason).toBe("error");
		expect(AIError.is(result.errorId, AIError.Flag.RetriesExhausted)).toBe(true);
		expect(f.upstream.requests.map(r => r.at)).toEqual([0, 10_000, 30_000, 60_000, 120_000, 240_000, 360_000, 480_000]);
		expect(f.clock.pending).toBe(0);
	});

	test("different errors cannot restart the main deadline", async () => {
		const f = fixture([http(429), http(503), reset(), http(401), http(502)], { repeat: http(504) });
		const result = await terminal(f);
		expect(result.errorStatus).toBe(504);
		expect(f.reports.filter(report => report.delayMs > 0).map(report => report.at)).toEqual([0, 10_000, 30_000, 60_000, 120_000, 240_000, 360_000, 480_000]);
		expect(f.logs.filter(log => log.fields?.deadline).every(log => log.fields?.deadline === 600_000)).toBe(true);
	});

	test.each([child, { ...child, sessionId: "nested", agentId: "nested-child" }])("uses five minutes for actual child $agentId", async route => {
		const f = fixture([], { route, repeat: http(503) });
		const result = await terminal(f, 300_000);
		expect(AIError.is(result.errorId, AIError.Flag.RetriesExhausted)).toBe(true);
		expect(f.upstream.requests.map(r => r.at)).toEqual([0, 10_000, 30_000, 60_000, 120_000, 240_000]);
		expect(f.logs.find(log => log.fields?.deadline)?.fields?.deadline).toBe(300_000);
	});

	test.each([[0, 8_000], [0.5, 10_000], [1, 12_000]])("uniform jitter random=%s yields first delay %s", async (random, delay) => {
		const f = fixture([http(503), success()], { clock: new Clock(0, () => random) });
		await terminal(f, delay);
		expect(f.upstream.requests.map(r => r.at)).toEqual([0, delay]);
	});

	test.each([
		[{ "retry-after": "25" }, 25_000],
		[{ "retry-after-ms": "35000" }, 35_000],
		[{ "retry-after": new Date(45_000).toUTCString() }, 45_000],
		[{ "retry-after": "2", "retry-after-ms": "30000" }, 30_000],
		[{ "retry-after": "invalid", "retry-after-ms": "-4" }, 10_000],
		[{ "retry-after": "-1" }, 10_000],
		[{ "retry-after": "-1.5" }, 10_000],
		[{ "retry-after": "+1000" }, 10_000],
		[{ "retry-after": "01/02/2030" }, 10_000],
		[{ "retry-after": "-1", "retry-after-ms": "25000" }, 25_000],
	] satisfies Array<[Record<string, string>, number]>)("honors real response headers %j", async (headers, at) => {
		const f = fixture([http(503, headers), success()]);
		await terminal(f, at);
		expect(f.upstream.requests.map(r => r.at)).toEqual([0, at]);
	});

	test("server minimum beyond deadline waits to deadline without an early retry", async () => {
		const f = fixture([http(429, { "Retry-After": "800" })]);
		await f.clock.advance(599_999);
		expect(f.stream.done).toBe(false);
		expect(f.upstream.requests).toHaveLength(1);
		const result = await terminal(f, 1);
		expect(result.errorStatus).toBe(429);
		expect(AIError.is(result.errorId, AIError.Flag.RetriesExhausted)).toBe(true);
	});

	test("each later request and different fallback model gets a fresh episode", async () => {
		const f = fixture([http(503), success()]);
		await terminal(f, 10_000);
		for (const selected of [model, { ...model, id: "fallback" }]) {
			const upstream = new Upstream(f.clock, [http(503), success()]);
			const startedAt = f.clock.now();
			const result = f.hook(selected, context, routeOptions(main, upstream.fetch)).result();
			await f.clock.advance(10_000);
			expect((await result).stopReason).toBe("stop");
			expect(upstream.requests.map(r => r.at)).toEqual([startedAt, startedAt + 10_000]);
		}
	});
});

describe("meaningful-output watchdog and live replay safety", () => {
	test.each(["no headers", "headers", "keepalives", "start metadata"])("times out %s at 180s, then starts main recovery", async mode => {
		const clock = new Clock();
		const quiet = mode === "no headers" ? silent(clock) : streaming(clock, mode === "keepalives"
			? Array.from({ length: 36 }, () => ({ after: 5_000, data: ": keepalive\n\n" }))
			: mode === "start metadata" ? [{ after: 0, data: frame({ type: "response.created", response: { id: "resp_wait" } }) }] : []);
		const f = fixture([quiet.step, success()], { clock });
		await clock.advance(179_999);
		expect(f.stream.done).toBe(false);
		expect(quiet.observation.active).toBe(1);
		await clock.advance(1);
		expect(quiet.observation.active).toBe(0);
		expect(quiet.observation.aborted).toBe(1);
		expect(getState(main.sessionId)).toMatchObject({ phase: "waiting", deadline: 780_000, nextRetryAt: 190_000 });
		await terminal(f, 10_000);
		expect(f.upstream.requests.map(r => r.at)).toEqual([0, 190_000]);
		expect(clock.pending).toBe(0);
	});

	test("worked example excludes initial 180s, holds mixed deadline and aborts retry at 780s", async () => {
		const clock = new Clock();
		const initial = silent(clock);
		const active = silent(clock);
		const delayedFailure: UpstreamStep = async request => {
			const gate = Promise.withResolvers<Response>();
			clock.setTimeout(() => { gate.resolve(http(503)(request)); }, 110_000);
			return gate.promise;
		};
		const f = fixture([initial.step, http(429), http(503), reset(), http(503), http(503), delayedFailure, active.step], { clock });
		const result = await terminal(f, 780_000);
		expect(result.errorStatus).toBe(503);
		expect(AIError.is(result.errorId, AIError.Flag.RetriesExhausted)).toBe(true);
		expect(f.upstream.requests.map(r => r.at)).toEqual([0, 190_000, 210_000, 240_000, 300_000, 420_000, 540_000, 770_000]);
		expect(active.observation).toEqual({ active: 0, aborted: 1 });
		expect(f.logs.filter(log => log.fields?.deadline).every(log => log.fields?.deadline === 780_000)).toBe(true);
		expect(initial.observation.active).toBe(0);
	});

	test.each([main, child])("aborts an active final retry at the unchanged $kind deadline", async route => {
		const clock = new Clock();
		const active = silent(clock);
		const waitSeconds = route.kind === "main" ? "590" : "290";
		const f = fixture([http(503, { "Retry-After": waitSeconds }), active.step], { route, clock });
		const end = route.kind === "main" ? 600_000 : 300_000;
		await clock.advance(end - 1);
		expect(active.observation.active).toBe(1);
		const result = await terminal(f, 1);
		expect(active.observation).toEqual({ active: 0, aborted: 1 });
		expect(result.errorStatus).toBe(503);
		expect(result.errorMessage).toContain("upstream diagnostic 503");
		expect(AIError.is(result.errorId, AIError.Flag.RetriesExhausted)).toBe(true);
		expect(clock.pending).toBe(0);
	});

	test("recovery watchdog uses 180s without renewing the existing episode", async () => {
		const clock = new Clock();
		const active = silent(clock);
		const f = fixture([http(503), active.step, success()], { clock });
		await clock.advance(189_999);
		expect(f.stream.done).toBe(false);
		expect(active.observation.active).toBe(1);
		await clock.advance(1);
		expect(active.observation).toEqual({ active: 0, aborted: 1 });
		expect(getState(main.sessionId)).toMatchObject({ phase: "waiting", deadline: 600_000, nextRetryAt: 210_000 });
		expect((await terminal(f, 20_000)).stopReason).toBe("stop");
		expect(f.upstream.requests.map(r => r.at)).toEqual([0, 10_000, 210_000]);
	});

	test.each([main, child])("initial watchdog then server minimum cannot extend $kind window", async route => {
		const clock = new Clock();
		const initial = silent(clock);
		const f = fixture([initial.step, http(429, { "Retry-After": "610" })], { clock, route });
		const end = route.kind === "main" ? 780_000 : 480_000;
		await clock.advance(end - 1);
		expect(f.stream.done).toBe(false);
		expect(f.upstream.requests.map(r => r.at)).toEqual([0, 190_000]);
		const result = await terminal(f, 1);
		expect(result.errorStatus).toBe(429);
		expect(AIError.is(result.errorId, AIError.Flag.RetriesExhausted)).toBe(true);
		expect(f.clock.pending).toBe(0);
	});

	test("first output clears the watchdog without imposing a generation timeout", async () => {
		const clock = new Clock();
		const events = textEvents("continues");
		const live = streaming(clock, [
			{ after: 179_000, data: events.slice(0, 4).map(frame).join("") },
			{ after: 800_000, data: events.slice(4).map(frame).join(""), end: true },
		]);
		const f = fixture([live.step], { clock });
		await clock.advance(180_000);
		expect(f.events.filter(event => event.type === "text_delta").map(event => event.delta)).toEqual(["continues"]);
		expect(f.stream.done).toBe(false);
		expect(live.observation.active).toBe(1);
		const result = await terminal(f, 799_000);
		expect(result.stopReason).toBe("stop");
		expect(f.upstream.requests).toHaveLength(1);
		expect(live.observation.active).toBe(0);
		expect(clock.pending).toBe(0);
	});

	test("completed computer toolcall_end without argument deltas prevents replay and preserves the failed partial", async () => {
		const clock = new Clock();
		const item = {
			type: "computer_call", id: "cu_completed", call_id: "call_completed", status: "completed",
			action: { type: "click", button: "left", x: 12, y: 34 }, pending_safety_checks: [],
		};
		const live = streaming(clock, [
			{ after: 0, data: [
				{ type: "response.created", response: { id: "resp_computer" } },
				{ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress" } },
				{ type: "response.output_item.done", output_index: 0, item },
			].map(frame).join("") },
			{ after: 5_000, error: new Error("Connection reset after completed computer call") },
		]);
		const f = fixture([live.step, success("must not replace the completed call")], { clock });
		const result = await terminal(f, 700_000);
		const calls = f.events.filter(event => event.type === "toolcall_end");
		expect(calls).toHaveLength(1);
		expect(calls[0]?.toolCall).toMatchObject({
			type: "toolCall", name: "computer", arguments: {},
			providerMetadata: { type: "computer", providerItemId: "cu_completed", actions: [item.action], pendingSafetyChecks: [] },
		});
		expect(f.events.filter(event => event.type === "toolcall_delta")).toHaveLength(0);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("Connection reset after completed computer call");
		expect(AIError.is(result.errorId, AIError.Flag.RetriesExhausted)).toBe(false);
		expect(result.content).toContainEqual(calls[0]!.toolCall);
		expect(f.events.at(-1)).toMatchObject({ type: "error", error: result });
		expect(f.upstream.requests.map(request => request.at)).toEqual([0]);
		expect(clock.pending).toBe(0);
	});

	test("a forwarded toolcall_start without completed output remains replayable metadata", async () => {
		const clock = new Clock();
		const live = streaming(clock, [
			{ after: 0, data: frame({
				type: "response.output_item.added", output_index: 0,
				item: { type: "function_call", id: "fc_unfinished", call_id: "call_unfinished", name: "run", arguments: "" },
			}) },
			{ after: 5_000, error: new Error("Connection reset before tool arguments") },
		]);
		const f = fixture([live.step, success("recovered before any tool output")], { clock, options: { acceptEmptyResponse: true } });
		await clock.advance(5_000);
		expect(f.events.filter(event => event.type === "toolcall_start")).toHaveLength(1);
		expect(f.events.some(event => event.type === "toolcall_delta" || event.type === "toolcall_end")).toBe(false);
		const result = await terminal(f, 10_000);
		expect(result.stopReason).toBe("stop");
		expect(result.content).toContainEqual(expect.objectContaining({ type: "text", text: "recovered before any tool output" }));
		expect(f.upstream.requests.map(request => request.at)).toEqual([0, 15_000]);
		expect(clock.pending).toBe(0);
	});

	test.each(["text", "tool"])("partial %s failure forwards live once and never replays", async kind => {
		const clock = new Clock();
		const prefix = kind === "text" ? textEvents("partial").slice(0, 4) : [
			{ type: "response.created", response: { id: "resp_tool" } },
			{ type: "response.output_item.added", item: { type: "function_call", id: "fc_local", call_id: "call_local", name: "run", arguments: "" } },
			{ type: "response.function_call_arguments.delta", item_id: "fc_local", delta: '{"value":' },
		];
		const live = streaming(clock, [{ after: 0, data: prefix.map(frame).join("") }, { after: 5_000, error: new Error("Connection reset by peer") }]);
		const f = fixture([live.step], { clock });
		await clock.advance(0);
		expect(f.events.some(event => event.type === (kind === "text" ? "text_delta" : "toolcall_delta"))).toBe(true);
		const result = await terminal(f, 700_000);
		expect(result.stopReason).toBe("error");
		expect(AIError.is(result.errorId, AIError.Flag.RetriesExhausted)).toBe(false);
		expect(result.content.some(block => block.type === (kind === "text" ? "text" : "toolCall"))).toBe(true);
		expect(f.upstream.requests).toHaveLength(1);
		expect(f.events.filter(event => event.type === (kind === "text" ? "text_delta" : "toolcall_delta"))).toHaveLength(1);
		expect(clock.pending).toBe(0);
	});
});

describe("request cancellation, local failures and reporting", () => {
	test.each(["active", "sleep", "server sleep"])("caller cancellation during %s wins and clears producers", async phase => {
		const clock = new Clock();
		const controller = new AbortController();
		const active = silent(clock);
		const f = fixture([phase === "active" ? active.step : http(429, phase === "server sleep" ? { "retry-after": "800" } : undefined)], {
			clock, options: { signal: controller.signal },
		});
		await clock.advance(1_000);
		controller.abort(new Error("cancelled by parent"));
		const result = await terminal(f, 900_000);
		expect(result.stopReason).toBe("aborted");
		expect(AIError.is(result.errorId, AIError.Flag.RetriesExhausted)).toBe(false);
		expect(f.upstream.requests).toHaveLength(1);
		expect(active.observation.active).toBe(0);
		expect(clock.pending).toBe(0);
		expect(f.logs.some(log => log.action.endsWith("cancelled"))).toBe(true);
	});

	test("cancelling an active recovery attempt aborts its upstream immediately", async () => {
		const clock = new Clock();
		const controller = new AbortController();
		const active = silent(clock);
		const f = fixture([http(503), active.step], { clock, options: { signal: controller.signal } });
		await clock.advance(15_000);
		expect(getState(main.sessionId)).toMatchObject({ phase: "requesting", attempt: 1, deadline: 600_000 });
		controller.abort(new Error("parent stopped retry"));
		const result = await terminal(f, 0);
		expect(result.stopReason).toBe("aborted");
		expect(active.observation).toEqual({ active: 0, aborted: 1 });
		expect(f.upstream.requests.map(request => request.at)).toEqual([0, 10_000]);
		expect(clock.pending).toBe(0);
	});

	test("a consumer ending iteration cancels the live upstream and all retry timers", async () => {
		const clock = new Clock();
		const live = streaming(clock, [{ after: 0, data: textEvents("visible").slice(0, 4).map(frame).join("") }]);
		const upstream = new Upstream(clock, [live.step]);
		const stream = createRetryStream({ debug() {}, warn() {}, error() {} }, clock)(model, context, routeOptions(main, upstream.fetch));
		const received: string[] = [];
		const consumer = (async () => {
			for await (const event of stream) {
				if (event.type === "text_delta") { received.push(event.delta); break; }
			}
		})();
		await clock.advance(0);
		await consumer;
		expect(received).toEqual(["visible"]);
		expect((await stream.result()).stopReason).toBe("aborted");
		expect(live.observation.active).toBe(0);
		expect(live.observation.aborted).toBe(1);
		expect(clock.pending).toBe(0);
		await clock.advance(900_000);
		expect(upstream.requests).toHaveLength(1);
	});

	test("already-aborted requests never reach the upstream", async () => {
		const controller = new AbortController();
		controller.abort(new Error("parent cancelled before dispatch"));
		const f = fixture([], { options: { signal: controller.signal } });
		const result = await terminal(f, 0);
		expect(result.stopReason).toBe("aborted");
		expect(f.upstream.requests).toHaveLength(0);
		expect(f.clock.pending).toBe(0);
	});

	test("caller cancellation at the recovery deadline remains an abort", async () => {
		const clock = new Clock();
		const controller = new AbortController();
		clock.setTimeout(() => controller.abort(new Error("cancelled at deadline")), 600_000);
		const f = fixture([http(503, { "Retry-After": "800" })], { clock, options: { signal: controller.signal } });
		const result = await terminal(f);
		expect(result.stopReason).toBe("aborted");
		expect(AIError.is(result.errorId, AIError.Flag.RetriesExhausted)).toBe(false);
		expect(f.upstream.requests).toHaveLength(1);
		expect(clock.pending).toBe(0);
	});

	test("cancelling after partial output preserves it and stops the producer", async () => {
		const clock = new Clock();
		const controller = new AbortController();
		const live = streaming(clock, [{ after: 0, data: textEvents("retained").slice(0, 4).map(frame).join("") }]);
		const f = fixture([live.step], { clock, options: { signal: controller.signal } });
		await clock.advance(0);
		controller.abort(new Error("parent cancelled partial response"));
		const result = await terminal(f, 0);
		expect(result.stopReason).toBe("aborted");
		expect(result.content).toContainEqual(expect.objectContaining({ type: "text", text: "retained" }));
		expect(live.observation.active).toBe(0);
		expect(live.observation.aborted).toBe(1);
		expect(f.upstream.requests).toHaveLength(1);
		expect(clock.pending).toBe(0);
	});

	test("shorter native task/parent deadline cancels one child, not its sibling", async () => {
		const clock = new Clock();
		const parent = new AbortController();
		const a = silent(clock);
		const first = fixture([a.step], { clock, route: child, options: { signal: parent.signal } });
		const second = fixture([http(503), success("sibling survives")], { clock, route: { ...child, sessionId: "sibling", agentId: "sibling" } });
		clock.setTimeout(() => parent.abort(new Error("Native task timeout")), 5_000);
		await clock.advance(10_000);
		expect((await first.stream.result()).stopReason).toBe("aborted");
		expect((await second.stream.result()).stopReason).toBe("stop");
		expect(a.observation).toEqual({ active: 0, aborted: 1 });
		expect(second.upstream.requests.map(r => r.at)).toEqual([0, 10_000]);
		expect(clock.pending).toBe(0);
		await Promise.all([first.drained, second.drained]);
	});

	test("one reusable provider hook routes concurrent main and child requests across fresh provider identities", async () => {
		const clock = new Clock();
		const f = fixture([success()], { clock });
		await terminal(f, 0);
		const mainUpstream = new Upstream(clock, [], http(503));
		const childUpstream = new Upstream(clock, [], http(502));
		const mainReply = f.hook(model, context, routeOptions(main, mainUpstream.fetch, { sessionId: "rotated-provider-main" })).result();
		const childReply = f.hook(model, context, routeOptions(child, childUpstream.fetch, { sessionId: "rotated-provider-child" })).result();
		await clock.advance(300_000);
		expect((await childReply).errorStatus).toBe(502);
		expect(getState(main.sessionId)).toMatchObject({ route: main, phase: "waiting", deadline: 600_000 });
		await clock.advance(300_000);
		expect((await mainReply).errorStatus).toBe(503);
		expect(mainUpstream.requests.every(request => !(PAYLOAD_ROUTE in request.body))).toBe(true);
		expect(childUpstream.requests.map(request => request.at)).toEqual([0, 10_000, 30_000, 60_000, 120_000, 240_000]);
		expect(clock.pending).toBe(0);
	});

	test.each(["payload", "response"])("does not retry local %s callback failures", async where => {
		const fail = () => { throw new Error("Connection reset by peer in local callback bug"); };
		const f = fixture([success()], { options: where === "payload"
			? { onPayload: fail }
			: { onResponse: fail },
		});
		const result = await terminal(f);
		expect(result.errorMessage).toContain("local callback bug");
		expect(result.errorInternal).toBe(true);
		expect(f.upstream.requests).toHaveLength(where === "payload" ? 0 : 1);
		expect(AIError.is(result.errorId, AIError.Flag.RetriesExhausted)).toBe(false);
		expect(f.clock.pending).toBe(0);
	});

	test("a callback throwing undefined is still a local failure", async () => {
		const f = fixture([success()], { options: { onResponse: () => { throw undefined; } } });
		const result = await terminal(f);
		expect(result.stopReason).toBe("error");
		expect(result.errorInternal).toBe(true);
		expect(f.upstream.requests).toHaveLength(1);
		expect(AIError.is(result.errorId, AIError.Flag.RetriesExhausted)).toBe(false);
		expect(f.clock.pending).toBe(0);
	});

	test.each([
		["empty-completion", false], ["empty-completion", true],
		["provider-error", false], ["provider-error", true],
	] satisfies Array<[DiscardedAttemptReason, boolean]>)("outer %s accounting precedes replacement with observer throwing=%s", async (reason, throws) => {
		const clock = new Clock();
		const discarded: Array<{ message: AssistantMessage; reason: DiscardedAttemptReason; at: number }> = [];
		const order: string[] = [];
		const billed: UpstreamStep = () => new Response(frame({
			type: "response.done",
			response: {
				id: "resp_billed_outer", status: reason === "empty-completion" ? "completed" : "failed",
				usage: { input_tokens: 11, output_tokens: 7, total_tokens: 18 },
				...(reason === "provider-error" ? { error: { code: "invalid_request_error", message: "billed upstream rejection" } } : {}),
			},
		}), { headers: { "content-type": "text/event-stream" } });
		const f = fixture([
			billed,
			request => { order.push("bare HTTP replacement"); return http(503)(request); },
			request => { order.push("successful replacement"); return success("replacement usage only")(request); },
		], { clock, options: { onDiscardedAttempt: (message, discardedReason) => {
			discarded.push({ message, reason: discardedReason, at: clock.now() });
			order.push("discarded billed completion");
			if (throws) throw new Error("accounting observer failed");
		} } });
		await clock.advance(9_999);
		expect(discarded).toHaveLength(0);
		expect(f.upstream.requests.map(request => request.at)).toEqual([0]);
		await clock.advance(1);
		expect(discarded).toHaveLength(1);
		expect(discarded[0]).toMatchObject({
			reason, at: 10_000,
			message: {
				responseId: "resp_billed_outer", stopReason: reason === "empty-completion" ? "stop" : "error",
				usage: { input: 11, output: 7, totalTokens: 18 },
			},
		});
		expect(discarded[0]!.message.usage.cost.total).toBeGreaterThan(0);
		expect(order).toEqual(["discarded billed completion", "bare HTTP replacement"]);
		const result = await terminal(f, 20_000);
		expect(result.stopReason).toBe("stop");
		expect(result.content).toContainEqual(expect.objectContaining({ type: "text", text: "replacement usage only" }));
		expect(result.usage).toMatchObject({ input: 5, output: 1, totalTokens: 6 });
		expect(discarded).toHaveLength(1);
		expect(order).toEqual(["discarded billed completion", "bare HTTP replacement", "successful replacement"]);
		expect(f.upstream.requests.map(request => request.at)).toEqual([0, 10_000, 30_000]);
		expect(clock.pending).toBe(0);
	});

	test("observer failures remain diagnostic and sensitive diagnostics never enter logs/reports", async () => {
		const secret = "sk-SECRET123";
		const f = fixture([http(503, undefined, `upstream rejected prompt PRIVATE_TEXT https://user:password@example.test/private?token=x Authorization: Bearer ${secret}`), success()], {
			options: { onProviderRetry: () => { throw new Error("observer bug"); } },
		});
		expect((await terminal(f, 10_000)).stopReason).toBe("stop");
		const diagnostics = JSON.stringify([f.logs, f.reports]);
		for (const value of [secret, "PRIVATE_TEXT", "password@example", "token=x", "local-test-only"]) expect(diagnostics).not.toContain(value);
		expect(f.logs.some(log => log.action.endsWith("waiting") && log.fields?.status === 503)).toBe(true);
		expect(f.logs.some(log => log.action.endsWith("recovered"))).toBe(true);
		expect(f.reports.some(report => report.status === 503 && report.delayMs === 10_000)).toBe(true);
	});

	test("exhaustion preserves native special error veto flags", async () => {
		const f = fixture([], { repeat: http(400, undefined, "maximum context length exceeded") });
		const result = await terminal(f);
		expect(AIError.is(result.errorId, AIError.Flag.ContextOverflow)).toBe(true);
		expect(AIError.is(result.errorId, AIError.Flag.RetriesExhausted)).toBe(true);
		expect(result.errorStatus).toBe(400);
	});
});
