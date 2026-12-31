import { describe, expect, test } from "bun:test";
import type { AssistantMessageEvent, AssistantMessageEventStream, Context, Model, StreamOptions } from "@oh-my-pi/pi-ai";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/register-builtins";
import { createRetryStream } from "../src/retry";
import type { RequestRoute } from "../src/state";
import { Clock } from "./clock";
import { completed, context, frame, http, model, routeOptions, success, Upstream, type UpstreamStep } from "./upstream";

await streamOpenAIResponses(model, context, { apiKey: "local-test", fetch: new Upstream(new Clock(), [success()]).fetch }).result();

const owner = "11111111-1111-4111-8111-111111111111";
const parent = "22222222-2222-4222-8222-222222222222";
const installation = "33333333-3333-4333-8333-333333333333";
const turn = "44444444-4444-4444-8444-444444444444";
const route: RequestRoute = { sessionId: owner, agentId: "main", kind: "main" };
const selected = { ...model, name: "Sol [cOdEx]" };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-7][0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ua = (version: string) => `codex-tui/${version} (Windows 10.0.26100; x86_64) WindowsTerminal (codex-tui; ${version})`;

function fixture(config: { clock?: Clock; probe?: () => Promise<string>; route?: RequestRoute } = {}) {
	const clock = config.clock ?? new Clock(1_900_000_000_000);
	const logs: Array<{ level: string; action: string; fields?: Record<string, unknown> }> = [];
	const logger = Object.fromEntries(["debug", "warn", "error"].map(level => [level,
		(action: string, fields?: Record<string, unknown>) => { logs.push({ level, action, fields }); },
	])) as Record<"debug" | "warn" | "error", (action: string, fields?: Record<string, unknown>) => void>;
	const hook = createRetryStream(logger, clock, config.probe ?? (async () => "codex-cli 0.160.0\n"));
	function request(steps: UpstreamStep[] = [success()], options: StreamOptions = {}, requestModel: Model = selected, input: Context = context) {
		const upstream = new Upstream(clock, steps);
		const supplied = routeOptions(config.route ?? route, upstream.fetch, { sessionId: owner, ...options });
		const stream = hook(requestModel, input, supplied);
		const events: AssistantMessageEvent[] = [];
		const drained = (async () => { for await (const event of stream) events.push(event); })();
		return { upstream, supplied, stream, events, drained };
	}
	async function finish(request: { stream: AssistantMessageEventStream; drained: Promise<void> }, advance = 0) {
		await clock.advance(advance);
		const result = await request.stream.result();
		await request.drained;
		return result;
	}
	return { clock, logs, request, finish };
}

function metadata(headers: Headers): Record<string, unknown> {
	return JSON.parse(headers.get("x-codex-turn-metadata") ?? "null") as Record<string, unknown>;
}

function wire(request: { upstream: Upstream }, index = 0): Headers {
	const headers = request.upstream.requests[index]?.headers;
	expect(headers).toBeDefined();
	return headers!;
}

describe("Codex generation identity", () => {
	test("uses the local CLI fingerprint, cache parent and owning conversation independently", async () => {
		const f = fixture();
		const request = f.request([success("direct")], { parentSessionId: parent });
		expect((await f.finish(request)).content).toContainEqual(expect.objectContaining({ text: "direct" }));
		const headers = wire(request);
		expect(headers.get("user-agent")).toBe(ua("0.160.0"));
		expect(headers.get("originator")).toBe("codex-tui");
		expect(headers.get("session-id")).toBe(parent);
		expect(headers.get("thread-id")).toBe(owner);
		expect(headers.get("x-client-request-id")).toBe(owner);
		expect(headers.get("x-codex-window-id")).toBe(`${owner}:0`);
		expect(headers.get("x-codex-beta-features")).toBe("remote_compaction_v2");
		expect(headers.get("x-openai-internal-codex-responses-lite")).toBe("true");
		expect(headers.get("authorization")).toBe("Bearer local-test-only");
		expect(metadata(headers)).toMatchObject({ session_id: owner, thread_id: owner, window_id: `${owner}:0`,
			request_kind: "turn", thread_source: "user", sandbox: "none", turn_started_at_unix_ms: 1_900_000_000_000 });
		expect(metadata(headers).installation_id).toMatch(uuid);
		expect(metadata(headers).turn_id).toMatch(uuid);
		expect(JSON.stringify(f.logs)).toContain("0.160.0");
	});

	test.each(["[Codex]", "[CODEX] [Turn100]", "[Buffer] [codex]", "[Retry] [Codex] [Buffer] [Turn100]"])("activates independently for %s", async name => {
		const f = fixture();
		const request = f.request([success()], {}, { ...model, name });
		expect((await f.finish(request)).stopReason).toBe("stop");
		expect(wire(request).get("user-agent")).toBe(ua("0.160.0"));
	});

	test.each(["Plain", "[CodexSoon]", "[ Codex ]", "Codex", "[CODEX-CLI]", "[Retry]"])("leaves %s native even on the same provider", async name => {
		const f = fixture({ probe: () => { throw new Error("must not probe"); } });
		const request = f.request([success()], {}, { ...model, name });
		expect((await f.finish(request)).stopReason).toBe("stop");
		expect(wire(request).has("x-codex-turn-metadata")).toBe(false);
		expect(wire(request).has("originator")).toBe(false);
		expect(f.logs.filter(log => log.action.includes("Codex"))).toEqual([]);
	});

	test.each(["none", "short", "long"] as const)("uses OMP %s cache affinity for side requests", async cacheRetention => {
		const f = fixture();
		const request = f.request([success()], { parentSessionId: parent, cacheRetention, forkEffortControls: true });
		await f.finish(request);
		expect(wire(request).get("session-id")).toBe(cacheRetention === "none" ? owner : parent);
		expect(wire(request).get("thread-id")).toBe(owner);
	});

	test("honors OMP's cache-disabled environment unless the request explicitly enables caching", async () => {
		const previous = process.env.PI_CACHE_RETENTION;
		process.env.PI_CACHE_RETENTION = "none";
		try {
			const f = fixture();
			const isolated = f.request([success()], { parentSessionId: parent });
			await f.finish(isolated);
			const shared = f.request([success()], { parentSessionId: parent, cacheRetention: "short" });
			await f.finish(shared);
			expect(wire(isolated).get("session-id")).toBe(owner);
			expect(wire(shared).get("session-id")).toBe(parent);
		} finally {
			if (previous === undefined) delete process.env.PI_CACHE_RETENTION;
			else process.env.PI_CACHE_RETENTION = previous;
		}
	});

	test("uses actual non-UUID OMP session IDs rather than inventing a conversation", async () => {
		const f = fixture();
		const request = f.request([success()], { sessionId: "omp-owner", parentSessionId: "omp-parent" });
		await f.finish(request);
		expect(wire(request).get("session-id")).toBe("omp-parent");
		expect(wire(request).get("thread-id")).toBe("omp-owner");
		expect(wire(request).get("x-client-request-id")).toBe("omp-owner");
		expect(metadata(wire(request))).toMatchObject({ session_id: "omp-owner", thread_id: "omp-owner", window_id: "omp-owner:0" });
	});

	test("preserves valid client identity and metadata with case-insensitive request precedence", async () => {
		const f = fixture();
		const suppliedMetadata = { installation_id: installation, session_id: parent, thread_id: owner,
			turn_id: turn, window_id: `${parent}:7`, request_kind: "review", thread_source: "agent", sandbox: "workspace-write",
			turn_started_at_unix_ms: 123, future_field: { keep: true } };
		const requestHeaders = {
			"User-Agent": "bad-first", "user-agent": "CoDeX-custom/9", ORIGINATOR: "CODEX-custom", "THREAD-ID": parent,
			"X-Client-Request-Id": turn, "X-Codex-Window-Id": `${parent}:7`, "X-Codex-Turn-Metadata": JSON.stringify(suppliedMetadata),
			"X-Codex-Beta-Features": "", "X-OpenAI-Internal-Codex-Responses-Lite": "false", "X-Custom": "request",
		};
		const modelHeaders = { "User-Agent": "bad-agent", originator: "bad-origin", "thread-id": "invalid", "Session-Id": installation, "x-custom": "model", Authorization: "Bearer supplied-credential" };
		const request = f.request([success()], { headers: requestHeaders }, { ...selected, headers: modelHeaders });
		await f.finish(request);
		const headers = wire(request);
		expect(headers.get("user-agent")).toBe("CoDeX-custom/9");
		expect(headers.get("originator")).toBe("CODEX-custom");
		expect(headers.get("session-id")).toBe(installation);
		expect(headers.get("thread-id")).toBe(parent);
		expect(headers.get("x-client-request-id")).toBe(turn);
		expect(headers.get("x-codex-window-id")).toBe(`${parent}:7`);
		expect(headers.get("x-codex-beta-features")).toBe("");
		expect(headers.get("x-openai-internal-codex-responses-lite")).toBe("false");
		expect(headers.get("x-custom")).toBe("request");
		expect(headers.get("authorization")).toBe("Bearer supplied-credential");
		expect(metadata(headers)).toEqual(suppliedMetadata);
		expect(requestHeaders["user-agent"]).toBe("CoDeX-custom/9");
		expect(modelHeaders["thread-id"]).toBe("invalid");
	});

	test.each(["not json", "null", "42", "[]", JSON.stringify({ installation_id: "bad", session_id: 9, thread_id: "bad", turn_id: "bad", window_id: `${owner}:x`, request_kind: null, thread_source: null, sandbox: null, turn_started_at_unix_ms: "bad", extra: "preserved" })])("repairs malformed metadata %s per field", async value => {
		const f = fixture();
		const request = f.request([success()], { headers: { "User-Agent": "Mozilla/5", originator: "other", "session-id": "00000000-0000-0000-0000-000000000000",
			"thread-id": "bad", "x-client-request-id": "bad", "x-codex-window-id": `${owner}:-1`, "x-codex-turn-metadata": value } });
		await f.finish(request);
		const headers = wire(request);
		expect(headers.get("user-agent")).toBe(ua("0.160.0"));
		expect(headers.get("originator")).toBe("codex-tui");
		expect(headers.get("session-id")).toBe(owner);
		expect(headers.get("thread-id")).toBe(owner);
		expect(headers.get("x-client-request-id")).toBe(owner);
		const meta = metadata(headers);
		expect(meta).toMatchObject({ session_id: owner, thread_id: owner, window_id: `${owner}:0`, request_kind: "turn", thread_source: "user", sandbox: "none", turn_started_at_unix_ms: 1_900_000_000_000 });
		expect(meta.installation_id).toMatch(uuid);
		expect(meta.turn_id).toMatch(uuid);
		if (value.includes("preserved")) expect(meta.extra).toBe("preserved");
	});

	test("snapshots identity before the shared probe without mutating caller objects", async () => {
		const gate = Promise.withResolvers<string>();
		const f = fixture({ probe: () => gate.promise });
		const headers = { "X-Custom": "original" };
		const requestModel = { ...selected, headers: { "X-Model": "original" } };
		const request = f.request([success()], { headers }, requestModel);
		headers["X-Custom"] = "later";
		requestModel.headers["X-Model"] = "later";
		await f.clock.advance(500);
		gate.resolve("codex-cli 0.160.0\n");
		await f.finish(request);
		expect(wire(request).get("x-custom")).toBe("original");
		expect(wire(request).get("x-model")).toBe("original");
		expect(metadata(wire(request)).turn_started_at_unix_ms).toBe(1_900_000_000_000);
		expect(request.supplied.headers).toBe(headers);
		expect(request.supplied.sessionId).toBe(owner);
		expect(requestModel.headers).toEqual({ "X-Model": "later" });
		expect(headers).toEqual({ "X-Custom": "later" });
	});

	test("Retry and Buffer keep one turn identity across failed physical attempts", async () => {
		const f = fixture();
		const request = f.request([http(503), http(400), success("only final")], {}, { ...selected, name: "Sol [cOdEx] [Retry] [Buffer] [Turn100]" });
		expect((await f.finish(request, 30_000)).content).toContainEqual(expect.objectContaining({ text: "only final" }));
		expect(request.events.filter(event => event.type === "text_delta")).toEqual([expect.objectContaining({ delta: "only final" })]);
		expect(request.upstream.requests.map(r => r.at)).toEqual([1_900_000_000_000, 1_900_000_010_000, 1_900_000_030_000]);
		for (const physical of request.upstream.requests) {
			expect(physical.headers.get("x-codex-turn-metadata")).toBe(wire(request).get("x-codex-turn-metadata"));
			expect(physical.headers.get("session-id")).toBe(owner);
		}
	});

	test.each(["[Codex] [Turn100]", "[Codex] [Turn100] [Retry] [Buffer]"])("%s keeps the rotated session and turn metadata across HTTP retries", async name => {
		const f = fixture({ route: { ...route, compactionId: "recorded-snapshot" } });
		const request = f.request([http(503), success("after rotation")], {
			maxHttpAttempts: 2, providerRetryWait: async () => {},
			onPayload: payload => ({ ...(payload as object), temperature: 0.25 }),
		}, { ...selected, name });
		expect((await f.finish(request, 10_000)).content).toContainEqual(expect.objectContaining({ text: "after rotation" }));
		expect(request.upstream.requests).toHaveLength(2);
		const rotated = wire(request).get("session-id");
		expect(rotated).not.toBe(owner);
		for (const physical of request.upstream.requests) {
			expect(physical.headers.get("session-id")).toBe(rotated);
			expect(physical.body.prompt_cache_key).toBe(rotated);
			expect(physical.body.temperature).toBe(0.25);
			expect(physical.headers.get("x-codex-turn-metadata")).toBe(wire(request).get("x-codex-turn-metadata"));
		}
		expect(metadata(wire(request))).toMatchObject({ session_id: rotated, thread_id: rotated, window_id: `${rotated}:0` });
		expect(request.supplied.sessionId).toBe(owner);
	});

	test("Codex alone preserves native HTTP attempts, prepared payload and callbacks", async () => {
		const f = fixture();
		let payloadCalls = 0;
		const statuses: number[] = [];
		const request = f.request([http(503), success("native retry")], {
			maxHttpAttempts: 2, providerRetryWait: async () => {},
			onPayload: payload => { payloadCalls++; return { ...(payload as object), temperature: 0.25 }; },
			onResponse: response => { statuses.push(response.status); },
		});
		expect((await f.finish(request)).content).toContainEqual(expect.objectContaining({ text: "native retry" }));
		expect(request.upstream.requests).toHaveLength(2);
		expect(request.upstream.requests.every(r => r.body.temperature === 0.25)).toBe(true);
		expect(wire(request, 1).get("x-codex-turn-metadata")).toBe(wire(request).get("x-codex-turn-metadata"));
		expect(payloadCalls).toBe(1);
		expect(statuses).toContain(200);
	});

	test("tool-result continuation starts a new turn while retaining installation identity", async () => {
		const f = fixture();
		const call = { type: "function_call", id: "fc_one", call_id: "call_one", name: "record", arguments: "{}", status: "completed" };
		const first = f.request([() => new Response([
			{ type: "response.output_item.added", output_index: 0, item: { ...call, arguments: "", status: "in_progress" } },
			{ type: "response.output_item.done", output_index: 0, item: call }, completed(),
		].map(frame).join(""), { headers: { "content-type": "text/event-stream" } })]);
		const result = await f.finish(first);
		expect(result.stopReason).toBe("toolUse");
		await f.clock.advance(10);
		const next = f.request([success()], {}, selected, { messages: [...context.messages, result,
			{ role: "toolResult", toolCallId: "call_one", toolName: "record", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 1 },
		] });
		await f.finish(next);
		const before = metadata(wire(first));
		const after = metadata(wire(next));
		expect(after.installation_id).toBe(before.installation_id);
		expect(after.turn_id).not.toBe(before.turn_id);
		expect(after.turn_started_at_unix_ms).toBe(1_900_000_000_010);
		expect(next.upstream.requests[0]?.body.input).toContainEqual(expect.objectContaining({ type: "function_call_output", call_id: "call_one" }));
	});
});

describe("Codex native boundaries and lazy version selection", () => {
	test.each([undefined, ""])("missing owning session %s stays native and warns once for the affected model", async sessionId => {
		const f = fixture({ probe: () => { throw new Error("must not probe"); } });
		for (let i = 0; i < 2; i++) {
			const request = f.request([success()], { sessionId });
			expect((await f.finish(request)).stopReason).toBe("stop");
			expect(wire(request).has("x-codex-turn-metadata")).toBe(false);
			expect(wire(request).has("originator")).toBe(false);
		}
		const warnings = f.logs.filter(log => log.level === "warn");
		expect(warnings).toHaveLength(1);
		expect(warnings[0]?.action).toContain("sessionId");
	});

	test("unsupported APIs preserve native wire format and warn once per model", async () => {
		const f = fixture({ probe: () => { throw new Error("must not probe"); } });
		for (const id of ["one", "one", "two"]) {
			const request = f.request([() => new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })],
				{ acceptEmptyResponse: true, maxHttpAttempts: 1 }, { ...selected, id, api: "openai-completions" } as Model);
			await f.finish(request);
			expect(request.upstream.requests[0]?.body).toHaveProperty("messages");
			expect(wire(request).has("x-codex-turn-metadata")).toBe(false);
		}
		const warnings = f.logs.filter(log => log.level === "warn");
		expect(warnings).toHaveLength(2);
		expect(warnings.every(log => log.action.includes("openai-responses"))).toBe(true);
	});

	test.each(["codexCompaction", "anthropicCompaction"] as const)("excludes remote compaction marked by %s", async key => {
		const f = fixture({ probe: () => { throw new Error("must not probe"); } });
		const request = f.request([success()], { [key]: { source: "manual" } } as StreamOptions);
		await f.finish(request);
		expect(wire(request).has("x-codex-turn-metadata")).toBe(false);
		expect(f.logs.filter(log => log.action.includes("Codex"))).toEqual([]);
	});

	test("untagged traffic never waits behind a tagged request's pending version probe", async () => {
		const gate = Promise.withResolvers<string>();
		const f = fixture({ probe: () => gate.promise });
		const tagged = f.request();
		const ordinary = f.request([success("native")], {}, { ...model, name: "ordinary" });
		expect((await f.finish(ordinary)).content).toContainEqual(expect.objectContaining({ text: "native" }));
		expect(tagged.upstream.requests).toEqual([]);
		expect(wire(ordinary).has("x-codex-turn-metadata")).toBe(false);
		gate.resolve("codex-cli 0.160.0\n");
		await f.finish(tagged);
	});

	test("shares a pending local probe across concurrent requests and caches its result", async () => {
		const gate = Promise.withResolvers<string>();
		let probes = 0;
		const f = fixture({ probe: () => ++probes === 1 ? gate.promise : Promise.resolve("codex-cli 99.0.0\n") });
		const first = f.request();
		const second = f.request([success()], { sessionId: parent });
		await f.clock.advance(100);
		expect(first.upstream.requests).toEqual([]);
		expect(second.upstream.requests).toEqual([]);
		gate.resolve("codex-cli 0.160.0\n");
		await f.finish(first);
		await f.finish(second);
		const third = f.request();
		await f.finish(third);
		for (const request of [first, second, third]) expect(wire(request).get("user-agent")).toBe(ua("0.160.0"));
		expect(wire(second).get("thread-id")).toBe(parent);
		expect(metadata(wire(second)).installation_id).toBe(metadata(wire(first)).installation_id);
		expect(metadata(wire(second)).turn_id).not.toBe(metadata(wire(first)).turn_id);
		expect(f.logs.filter(log => log.action.includes("version selected"))).toHaveLength(1);
		expect(f.clock.pending).toBe(0);
	});

	test.each([
		["missing CLI", (): Promise<string> => Promise.reject(Object.assign(new Error("secret path C:/private/codex"), { code: "ENOENT" }))],
		["nonzero exit", (): Promise<string> => Promise.reject(Object.assign(new Error("private stderr Bearer top-secret"), { code: 7 }))],
		["invalid output", async (): Promise<string> => "warning: local install is broken"],
		["invalid version", async (): Promise<string> => "codex-cli latest\n"],
		["empty output", async (): Promise<string> => ""],
		["output overflow", (): Promise<string> => Promise.reject(Object.assign(new Error("private stderr"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }))],
	] as const)("%s selects and caches sanitized fallback without stopping generation", async (_kind, failure) => {
		let first = true;
		const f = fixture({ probe: () => {
			if (first) { first = false; return failure(); }
			return Promise.resolve("codex-cli 99.0.0\n");
		} });
		for (let i = 0; i < 2; i++) {
			const request = f.request();
			expect((await f.finish(request)).stopReason).toBe("stop");
			expect(wire(request).get("user-agent")).toBe(ua("0.156.1"));
		}
		expect(f.logs.filter(log => log.action.includes("version fallback"))).toHaveLength(1);
		expect(f.logs.filter(log => log.action.includes("version selected"))).toHaveLength(1);
		expect(JSON.stringify(f.logs)).not.toMatch(/private|Bearer|top-secret|C:\//);
		expect(f.clock.pending).toBe(0);
	});

	test("times out every waiter at two seconds, caches fallback and ignores a late CLI result", async () => {
		const gate = Promise.withResolvers<string>();
		const f = fixture({ probe: () => gate.promise });
		const first = f.request();
		const second = f.request([success()], { sessionId: parent });
		await f.clock.advance(1_999);
		expect(first.upstream.requests).toEqual([]);
		expect(second.upstream.requests).toEqual([]);
		await f.clock.advance(1);
		expect((await f.finish(first)).stopReason).toBe("stop");
		expect((await f.finish(second)).stopReason).toBe("stop");
		gate.resolve("codex-cli 99.0.0\n");
		const next = f.request();
		await f.finish(next);
		for (const request of [first, second, next]) expect(wire(request).get("user-agent")).toBe(ua("0.156.1"));
		expect(metadata(wire(first)).turn_started_at_unix_ms).toBe(1_900_000_000_000);
		expect(f.logs.filter(log => log.level === "warn")).toEqual([expect.objectContaining({ fields: { reason: "timeout" } })]);
		expect(f.clock.pending).toBe(0);
	});

	test("cancelling one probe waiter promptly stops it without cancelling its sibling", async () => {
		const gate = Promise.withResolvers<string>();
		const f = fixture({ probe: () => gate.promise });
		const controller = new AbortController();
		const cancelled = f.request([success("must not send")], { signal: controller.signal });
		const sibling = f.request([success("sibling")], { sessionId: parent });
		await f.clock.flush();
		controller.abort();
		expect((await f.finish(cancelled)).stopReason).toBe("aborted");
		expect(cancelled.upstream.requests).toEqual([]);
		expect(sibling.upstream.requests).toEqual([]);
		gate.resolve("codex-cli 0.160.0\n");
		expect((await f.finish(sibling)).content).toContainEqual(expect.objectContaining({ text: "sibling" }));
		expect(wire(sibling).get("user-agent")).toBe(ua("0.160.0"));
		expect(f.logs.filter(log => log.action.includes("fallback"))).toEqual([]);
		expect(f.clock.pending).toBe(0);
	});

	test("separate extension instances do not share version or installation identity", async () => {
		const a = fixture({ probe: async () => "codex-cli 0.1.0\n" });
		const b = fixture({ probe: async () => "codex-cli 0.160.0\n" });
		const first = a.request();
		const second = b.request();
		await a.finish(first);
		await b.finish(second);
		expect(wire(first).get("user-agent")).toBe(ua("0.1.0"));
		expect(wire(second).get("user-agent")).toBe(ua("0.160.0"));
		expect(metadata(wire(first)).installation_id).not.toBe(metadata(wire(second)).installation_id);
	});
});
