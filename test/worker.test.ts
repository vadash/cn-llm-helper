import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthStorage, type Model } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { ProviderModelConfig } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { authService } from "@oh-my-pi/pi-coding-agent/thread/services/auth";
import { runtimeThreadService } from "@oh-my-pi/pi-coding-agent/thread/services/runtime";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { createRetryStream } from "../src/retry.ts";
import { PAYLOAD_ROUTE, type RequestRoute } from "../src/state.ts";
import { Clock } from "./clock.ts";
import { retainedResponse } from "./history.ts";
import { startWorkerBridge, type WorkerBridge } from "./worker-bridge.ts";
import { frame, textEvents } from "./upstream.ts";
import type { WorkerProbe } from "./worker-fixture.ts";
import { openSession, type WorkerRequest, type WorkerSession } from "./worker-support.ts";

interface WireRequest {
	body: Record<string, unknown>;
	headers: Headers;
	attempt: number;
}

let root: string;
let auth: AuthStorage;
let registry: ModelRegistry;
let bridge: WorkerBridge<WorkerProbe> | undefined;
let bus: EventBus;
let main: WorkerSession;
let clock: Clock;
let sequence = 0;
let provider: string;
let nativeProvider: string;
let wire: Bun.Server<undefined>;
let serve: (request: WireRequest) => Response | Promise<Response>;
const payloads: WireRequest[] = [];
const routes: Array<{ route: RequestRoute; providerSessionId: string | undefined }> = [];
const controllers: AbortController[] = [];
const requests: Array<Promise<unknown>> = [];
const owners: WorkerSession[] = [];
const definitions = ["main", "child", "nested", "sibling"].map(id => ({ id, name: `${id} [Retry]` }));

function success(text = "worker answer") {
	return new Response(textEvents(text).map(frame).join(""), { headers: { "content-type": "text/event-stream" } });
}

function find(id: string, selectedProvider = provider): Model {
	const model = registry.find(selectedProvider, id);
	if (!model) throw new Error(`Missing integration model ${selectedProvider}/${id}`);
	return model;
}

function installClock() {
	const stream = createRetryStream({ debug() {}, warn() {}, error() {} }, clock, async () => "codex-cli 0.160.0\n");
	registry.registerProvider(provider, {
		stream: (model, context, options) => stream(model, context, {
			...options,
			onPayload: async (payload, actualModel, signal) => {
				const replacement = await options.onPayload?.(payload, actualModel, signal);
				const body = (replacement ?? payload) as Record<string, unknown>;
				if (body[PAYLOAD_ROUTE]) {
					const { sessionId, agentId, kind } = body[PAYLOAD_ROUTE] as RequestRoute;
					routes.push({ route: { sessionId, agentId, kind }, providerSessionId: options.sessionId });
				}
				return body;
			},
		}),
	});
}

function request(agentId: string, modelId: string, extra: Partial<WorkerRequest> = {}, selectedProvider = provider) {
	const controller = new AbortController();
	controllers.push(controller);
	const result = bridge!.probe.request(agentId, selectedProvider, modelId, {
		providerSessionId: `transport-${agentId}-${++sequence}`,
		...extra,
		signal: extra.signal ? AbortSignal.any([controller.signal, extra.signal]) : controller.signal,
	});
	requests.push(result);
	return result;
}

beforeAll(async () => {
	root = mkdtempSync(join(tmpdir(), "cn-helper-worker-"));
	auth = await AuthStorage.create(join(root, "auth.db"));
	registry = new ModelRegistry(auth, join(root, "models.yml"), { ignoreLocalModelConfig: true });
});

beforeEach(async () => {
	bus = new EventBus();
	clock = new Clock(new Date(2026, 0, 1, 14, 31, 50).getTime());
	provider = `cn-worker-${++sequence}`;
	nativeProvider = `cn-worker-native-${sequence}`;
	const attempts = new Map<string, number>();
	serve = () => success();
	wire = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
		const body = await request.json() as Record<string, unknown>;
		const id = String(body.model);
		const attempt = (attempts.get(id) ?? 0) + 1;
		attempts.set(id, attempt);
		const seen = { body, headers: request.headers, attempt };
		payloads.push(seen);
		return serve(seen);
	} });
	const baseUrl = `http://127.0.0.1:${wire.port}/v1`;
	const modelConfig = (definition: { id: string; name: string }): ProviderModelConfig => ({
		...definition, reasoning: false, input: ["text"], contextWindow: 128_000, maxTokens: definition.id === "summary" ? 8192 : 256,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	});
	registry.registerProvider(provider, {
		baseUrl, api: "openai-responses", apiKey: "local-worker-test-only",
		models: [...definitions, { id: "summary", name: "Untagged summary" },
			{ id: "turn-child", name: "Worker [Turn100] [Retry]" },
			{ id: "turn-nested", name: "Nested [tUrN100]" },
			{ id: "turn-tools", name: "Tools [Turn100] [Retry]" },
			{ id: "codex-only", name: "Codex [cOdEx]" }].map(modelConfig),
	});
	registry.registerProvider(nativeProvider, {
		baseUrl, api: "openai-responses", apiKey: "local-worker-test-only",
		models: [modelConfig({ id: "native-summary", name: "Native summary" })],
	});
	main = await openSession(registry, bus, root, { kind: "main", id: "Main", name: "main", depth: 0 }, find("main"), true);
	owners.push(main);
	bridge = await startWorkerBridge<WorkerProbe>(new URL("./worker-fixture.ts", import.meta.url), [authService, runtimeThreadService]);
});

afterEach(async () => {
	for (const controller of controllers.splice(0)) controller.abort();
	const active = bridge;
	bridge = undefined;
	try {
		await Promise.allSettled(requests.splice(0));
		await active?.probe.shutdown();
	} finally {
		await active?.stop();
		for (const owner of owners.splice(0)) await owner.close();
		await wire?.stop(true);
		registry.unregisterProvider(provider);
		registry.unregisterProvider(nativeProvider);
		payloads.length = 0;
		routes.length = 0;
		bus.clear();
	}
});

afterAll(() => {
	auth.close();
	rmSync(root, { recursive: true, force: true });
});

describe("native worker mirror and plugin lifecycle", () => {
	it("keeps Codex worker and side identities separate while leaving the shared provider native for untagged models", async () => {
		installClock();
		const owner = "11111111-1111-4111-8111-111111111111";
		const side = "22222222-2222-4222-8222-222222222222";
		await bridge!.probe.open(registry, bus, root, "codex-worker", 1, provider, "codex-only");
		expect((await request("codex-worker", "codex-only", { providerSessionId: owner })).text).toBe("worker answer");
		expect((await request("codex-worker", "codex-only", { providerSessionId: side, parentSessionId: owner })).text).toBe("worker answer");
		expect((await request("codex-worker", "summary")).text).toBe("worker answer");
		const [ordinary, fork, native] = payloads;
		expect(ordinary!.headers.get("user-agent")).toContain("codex-tui/0.160.0");
		expect(ordinary!.headers.get("session-id")).toBe(owner);
		expect(fork!.headers.get("session-id")).toBe(owner);
		expect(fork!.headers.get("thread-id")).toBe(side);
		expect(fork!.headers.get("x-client-request-id")).toBe(side);
		const firstMetadata = JSON.parse(ordinary!.headers.get("x-codex-turn-metadata")!);
		const sideMetadata = JSON.parse(fork!.headers.get("x-codex-turn-metadata")!);
		expect(sideMetadata.session_id).toBe(side);
		expect(sideMetadata.installation_id).toBe(firstMetadata.installation_id);
		expect(sideMetadata.turn_id).not.toBe(firstMetadata.turn_id);
		expect(native!.headers.has("x-codex-turn-metadata")).toBe(false);
		expect(native!.headers.has("originator")).toBe(false);
		expect(payloads.every(payload => !Object.hasOwn(payload.body, PAYLOAD_ROUTE))).toBe(true);
	});
	it("does not start maintenance or continuation when a real worker is stopped in its 95th tool batch", async () => {
		const started = Promise.withResolvers<void>();
		const unsubscribe = bus.on("cn-test:tool-started", () => started.resolve());
		serve = ({ body }) => {
			if (body.model !== "turn-tools") return success("Surviving sibling");
			const item = { type: "function_call", id: "fc_stop", call_id: "call_stop", name: "wait", arguments: "{}", status: "completed" };
			return new Response([
				{ type: "response.created", response: { id: "stop_batch" } },
				{ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
				{ type: "response.function_call_arguments.delta", output_index: 0, item_id: item.id, delta: "{}" },
				{ type: "response.output_item.done", output_index: 0, item },
				{ type: "response.completed", response: { id: "stop_batch", status: "completed", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
			].map(frame).join(""), { headers: { "content-type": "text/event-stream" } });
		};
		const childId = await bridge!.probe.openNative(registry, bus, root, "tool-stop", 1, provider, "turn-tools");
		await bridge!.probe.openNative(registry, bus, root, "sibling-live", 2, provider, "turn-nested");
		const run = bridge!.probe.runNative("tool-stop");
		requests.push(run);
		await started.promise;
		await bridge!.probe.abortNative("tool-stop");
		await run;
		unsubscribe();
		const snapshot = await bridge!.probe.nativeSnapshot("tool-stop");
		expect(snapshot.compactions).toEqual([]);
		expect(snapshot.continuations).toBe(0);
		expect(payloads.map(request => request.body.model)).toEqual(["turn-tools"]);
		await main.focus(childId, "tool-stop");
		await main.waitStatus(text => text?.includes("Turns 65/100 · Auto-compact at 65") === true);
		await bridge!.probe.runNative("sibling-live");
		expect((await bridge!.probe.nativeSnapshot("sibling-live")).answers).toEqual(["Surviving sibling"]);
	}, 15_000);
	it("cancels real worker emergency maintenance without a continuation or sibling corruption", async () => {
		const summarizing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		serve = async ({ body, attempt }) => {
			if (body.model === "summary") { summarizing.resolve(); await release.promise; return success("Cancelled summary"); }
			if (body.model === "turn-child" && attempt === 1) return Response.json({ error: { message: "session_turn_limit_exceeded" } }, { status: 400 });
			return success("Surviving nested session");
		};
		await main.fallback(find("turn-child"));
		const childId = await bridge!.probe.openNative(registry, bus, root, "cancel-turn", 1, provider, "turn-child");
		const nestedId = await bridge!.probe.openNative(registry, bus, root, "survive-turn", 2, provider, "turn-nested");
		const run = bridge!.probe.runNative("cancel-turn");
		requests.push(run);
		await summarizing.promise;
		await main.focus(childId, "cancel-turn");
		await main.waitStatus(text => text?.includes("Compacting with Soft") === true);
		await bridge!.probe.abortNative("cancel-turn");
		release.resolve();
		await run;
		await bridge!.probe.runNative("survive-turn");
		await main.focus(nestedId, "survive-turn");
		await main.waitStatus(text => text === "Turns 13/100 · Auto-compact at 65");
		const cancelled = await bridge!.probe.nativeSnapshot("cancel-turn");
		expect(cancelled.compactions).toEqual([]);
		expect(cancelled.continuations).toBe(0);
		expect(cancelled.answers).toEqual([]);
		expect(payloads.filter(item => item.body.model === "turn-child")).toHaveLength(1);
		await main.focus(main.manager.getSessionId());
		expect(main.status).toBe("Turns 0/100 · Auto-compact at 65 · Retries enabled (10 min)");
	}, 15_000);
	it("recovers real worker and nested sessions once through native Soft fallback with isolated combined status", async () => {
		const summaries = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let summaryCount = 0;
		serve = async ({ body, attempt }) => {
			if (body.model === "summary") {
				if (++summaryCount === 2) summaries.resolve();
				await release.promise;
				return success("Local compacted task context");
			}
			if (String(body.model).startsWith("turn-") && attempt === 1) {
				return Response.json({ error: { message: "This conversation has reached 100 model turns (session_turn_limit_exceeded)" } }, { status: 400 });
			}
			return success(`Recovered ${body.model}`);
		};
		await main.fallback(find("turn-child"));
		const childId = await bridge!.probe.openNative(registry, bus, root, "worker-turn", 1, provider, "turn-child");
		const nestedId = await bridge!.probe.openNative(registry, bus, root, "nested-turn", 2, provider, "turn-nested");
		await main.focus(childId, "worker-turn");
		await main.waitStatus(text => text?.includes("Turns 12/100") === true);
		expect(main.status).toContain("Retries enabled (5 min)");
		const childRun = bridge!.probe.runNative("worker-turn");
		const nestedRun = bridge!.probe.runNative("nested-turn");
		requests.push(childRun, nestedRun);
		await summaries.promise;
		await main.focus(childId, "worker-turn");
		await main.waitStatus(text => text?.includes("Compacting with Soft") === true);
		expect(main.status).toContain("Turns 12/100");
		await main.focus(nestedId, "nested-turn");
		await main.waitStatus(text => text?.includes("Compacting with Soft") === true);
		expect(main.status).not.toContain("Retries");
		await main.focus(main.manager.getSessionId());
		expect(main.status).toBe("Turns 0/100 · Auto-compact at 65 · Retries enabled (10 min)");
		release.resolve();
		await Promise.all([childRun, nestedRun]);
		await main.focus(childId, "worker-turn");
		await main.waitStatus(text => text?.includes("Auto-compact at 65") === true && !text.includes("Turns 12/100"));
		expect(main.status).toContain("Retries enabled (5 min)");
		for (const id of ["worker-turn", "nested-turn"]) {
			await main.focus(id === "worker-turn" ? childId : nestedId, id);
			await main.waitStatus(text => text?.includes("Auto-compact at 65") === true && !text.includes("Turns 12/100"));
			const snapshot = await bridge!.probe.nativeSnapshot(id);
			expect(snapshot.compactions).toEqual(["soft"]);
			expect(snapshot.failures).toHaveLength(1);
			expect(snapshot.failures[0]).toContain("session_turn_limit_exceeded");
			expect(snapshot.answers).toHaveLength(1);
			expect(snapshot.answers[0]).toContain("Recovered turn-");
			expect(snapshot.continuations).toBe(1);
			await main.focus(snapshot.sessionId, id);
			expect(main.status).toContain(`Turns ${snapshot.retainedTurns}/100`);
		}
		const identities: unknown[] = [];
		for (const model of ["turn-child", "turn-nested"]) {
			const sent = payloads.filter(item => item.body.model === model);
			expect(sent).toHaveLength(2);
			expect(sent[1]!.body.prompt_cache_key).not.toBe(sent[0]!.body.prompt_cache_key);
			expect(sent[1]!.body.prompt_cache_key).not.toBe(childId);
			expect(sent[1]!.body.prompt_cache_key).not.toBe(nestedId);
			identities.push(sent[1]!.body.prompt_cache_key);
		}
		expect(identities[0]).not.toBe(identities[1]);
		expect(payloads.every(item => !(PAYLOAD_ROUTE in item.body))).toBe(true);
	}, 15_000);
	it("keeps a worker retry deadline across a late turn_end and retires it on fallback", async () => {
		serve = () => Response.json({ error: { message: "busy" } }, { status: 503 });
		const childId = await bridge!.probe.open(registry, bus, root, "worker-a", 1, provider, "turn-child");
		await main.focus(childId, "worker-a");
		await main.waitStatus(text => text?.startsWith("Turns 0/100") === true);
		installClock();
		const parent = new AbortController();
		const pending = request("worker-a", "turn-child", { signal: parent.signal });
		await main.waitStatus(text => text?.includes("Retry 1 at") === true);
		const beforeTurn = main.statuses.length;
		await bridge!.probe.endTurn("worker-a", retainedResponse(find("turn-child"), 0));
		await main.waitStatus(text => text?.startsWith("Turns 1/100") === true);
		expect(main.statuses.slice(beforeTurn)).toEqual(["Turns 1/100 · Retry 1 at 14:32 · Retry window ends 14:36"]);
		await bridge!.probe.fallback("worker-a", nativeProvider, "native-summary");
		await main.waitStatus(text => text === undefined);
		parent.abort();
		expect((await pending).stopReason).toBe("aborted");
		await main.focus(childId, "worker-a");
		expect(main.status).toBeUndefined();
	}, 15_000);

	it("routes concurrent main, worker and nested requests through the newest hook with actual role-specific windows", async () => {
		serve = () => Response.json({ error: { message: "local overloaded upstream" } }, {
			status: 503, headers: { "retry-after": "3600" },
		});
		const childId = await bridge!.probe.open(registry, bus, root, "worker-a", 1, provider, "child");
		const nestedId = await bridge!.probe.open(registry, bus, root, "nested-worker", 2, provider, "nested");
		const newest = await openSession(registry, bus, root, {
			kind: "main", id: "OtherMain", name: "main", depth: 0,
		}, find("main"));
		owners.push(newest);
		installClock();
		const controller = new AbortController();
		controllers.push(controller);
		const mainResult = main.request(find("main"), { providerSessionId: "main-rotated-provider-id", signal: controller.signal });
		requests.push(mainResult);
		await main.waitStatus(text => text?.includes(" at ") === true);
		expect(main.status).toBe("Retry 1 at 15:31 · Retry window ends 14:41");
		const childResult = request("worker-a", "child", { providerSessionId: "fresh-worker-provider-id" });
		await main.focus(childId, "worker-a");
		await Promise.race([
			main.waitStatus(text => text?.includes(" at ") === true),
			childResult.then(result => { throw new Error(`Worker finished before retry status: ${JSON.stringify(result)}`); }),
		]);
		expect(main.status).toBe("Retry 1 at 15:31 · Retry window ends 14:36");
		const nestedResult = request("nested-worker", "nested");
		await main.focus(nestedId, "nested-worker");
		await main.waitStatus(text => text?.includes(" at ") === true);
		expect(main.status).toBe("Retry 1 at 15:31 · Retry window ends 14:36");
		expect(routes).toEqual(expect.arrayContaining([
			{ route: { sessionId: main.manager.getSessionId(), agentId: "Main", kind: "main" }, providerSessionId: "main-rotated-provider-id" },
			{ route: { sessionId: childId, agentId: "worker-a", kind: "sub" }, providerSessionId: "fresh-worker-provider-id" },
			{ route: { sessionId: nestedId, agentId: "nested-worker", kind: "sub" }, providerSessionId: expect.any(String) },
		]));
		await clock.advance(300_000);
		for (const result of await Promise.all([childResult, nestedResult])) {
			expect(result.stopReason).toBe("error");
			expect(result.errorStatus).toBe(503);
			expect(result.errorMessage).toContain("local overloaded upstream");
		}
		expect(main.status).toBe("Retries enabled · 5 min limit");
		await main.focus(main.manager.getSessionId());
		expect(main.status).toContain("Retry 1 at");
		await clock.advance(300_000);
		expect((await mainResult).errorStatus).toBe(503);
		expect(main.status).toBe("Retries enabled · 10 min limit");
		expect(payloads.map(item => item.body.model).sort()).toEqual(["child", "main", "nested"]);
		expect(payloads.every(item => !(PAYLOAD_ROUTE in item.body))).toBe(true);
		expect(payloads.every(item => item.headers.get("authorization") === "Bearer local-worker-test-only")).toBe(true);
		expect(clock.pending).toBe(0);
	}, 15_000);

	it("propagates parent cancellation across the bridge without stopping a sibling", async () => {
		serve = ({ body, attempt }) => body.model === "sibling" && attempt > 1 ? success("surviving sibling")
			: Response.json({ error: { message: "busy" } }, { status: 503 });
		const childId = await bridge!.probe.open(registry, bus, root, "worker-a", 1, provider, "child");
		const siblingId = await bridge!.probe.open(registry, bus, root, "sibling", 1, provider, "sibling");
		installClock();
		const parent = new AbortController();
		const childResult = request("worker-a", "child", { signal: parent.signal });
		await main.focus(childId, "worker-a");
		await main.waitStatus(text => text?.includes(" at ") === true);
		const siblingResult = request("sibling", "sibling");
		await main.focus(siblingId, "sibling");
		await main.waitStatus(text => text?.includes(" at ") === true);
		parent.abort(new Error("parent task cancelled"));
		expect((await childResult).stopReason).toBe("aborted");
		expect(main.status).toContain("Retry 1 at");
		await clock.advance(10_000);
		expect(await siblingResult).toMatchObject({ stopReason: "stop", text: "surviving sibling" });
		expect(main.status).toBe("Retries enabled · 5 min limit");
		expect(payloads.filter(item => item.body.model === "child")).toHaveLength(1);
		expect(payloads.filter(item => item.body.model === "sibling")).toHaveLength(2);
		expect(clock.pending).toBe(0);
	}, 15_000);

	it("cancels an active worker-native request without replaying it or cancelling another worker", async () => {
		const started = Promise.withResolvers<void>();
		serve = ({ body }) => {
			if (body.model !== "child") return success("independent worker");
			started.resolve();
			return new Response(new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new TextEncoder().encode(frame({ type: "response.created", response: { id: "held" } })));
				},
			}), { headers: { "content-type": "text/event-stream" } });
		};
		await bridge!.probe.open(registry, bus, root, "worker-a", 1, provider, "child");
		const siblingId = await bridge!.probe.open(registry, bus, root, "sibling", 1, provider, "sibling");
		installClock();
		const parent = new AbortController();
		const cancelled = request("worker-a", "child", { signal: parent.signal });
		await started.promise;
		await main.focus(siblingId, "sibling");
		parent.abort();
		expect((await cancelled).stopReason).toBe("aborted");
		expect(await request("sibling", "sibling")).toMatchObject({ stopReason: "stop", text: "independent worker" });
		expect(main.status).toBe("Retries enabled · 5 min limit");
		expect(payloads.filter(item => item.body.model === "child")).toHaveLength(1);
		expect(clock.pending).toBe(0);
	}, 15_000);

	it("honors the native executor's shorter task runtime deadline while a worker sibling survives", async () => {
		const dispatched = Promise.withResolvers<void>();
		serve = ({ body, attempt }) => {
			if (body.model === "child") dispatched.resolve();
			return body.model === "sibling" && attempt > 1 ? success("surviving native task timeout")
				: Response.json({ error: { message: "busy until task cancellation" } }, { status: 503 });
		};
		const siblingId = await bridge!.probe.open(registry, bus, root, "sibling", 1, provider, "sibling");
		installClock();
		// The executor owns its worker-local platform timer; the provider clock stays frozen on main.
		const taskResult = bridge!.probe.runTask(registry, bus, root, "native-task", provider, "child", 2_000);
		await dispatched.promise;
		const taskRoute = routes.find(item => item.route.agentId === "native-task")!.route;
		expect(taskRoute.kind).toBe("sub");
		await main.focus(taskRoute.sessionId, "native-task");
		await main.waitStatus(text => text?.includes(" at ") === true);
		expect(main.status).toContain("Retry window ends 14:36");
		const siblingResult = request("sibling", "sibling");
		await main.focus(siblingId, "sibling");
		await main.waitStatus(text => text?.includes(" at ") === true);
		expect(await taskResult).toMatchObject({ aborted: true, exitCode: 1, abortReason: expect.stringContaining("task.maxRuntimeMs=2000") });
		expect(main.status).toContain("Retry 1 at");
		await clock.advance(10_000);
		expect(await siblingResult).toMatchObject({ stopReason: "stop", text: "surviving native task timeout" });
		expect(payloads.filter(item => item.body.model === "child")).toHaveLength(1);
		expect(main.status).toBe("Retries enabled · 5 min limit");
		expect(clock.pending).toBe(0);
	}, 15_000);

	it("uses the real event bus bridge to clear focused state on worker fallback to a nonintercepted provider", async () => {
		const childId = await bridge!.probe.open(registry, bus, root, "worker-a", 1, provider, "child");
		await main.focus(childId, "worker-a");
		await main.waitStatus(text => text === "Retries enabled · 5 min limit");
		await bridge!.probe.fallback("worker-a", nativeProvider, "native-summary");
		await main.waitStatus(text => text === undefined);
		expect((await request("worker-a", "native-summary", {}, nativeProvider)).stopReason).toBe("stop");
		expect(main.status).toBeUndefined();
		expect(payloads[0]!.body).not.toHaveProperty(PAYLOAD_ROUTE);
		await bridge!.probe.fallback("worker-a", provider, "child");
		await main.waitStatus(text => text === "Retries enabled · 5 min limit");
		expect((await request("worker-a", "child")).stopReason).toBe("stop");
		await bridge!.probe.fallback("worker-a", provider, "summary");
		await main.waitStatus(text => text === undefined);
		expect((await request("worker-a", "summary")).stopReason).toBe("stop");
		expect(main.status).toBeUndefined();
		await main.focus("unknown-worker-session", "unknown");
		expect(main.status).toBeUndefined();
		await main.focus(main.manager.getSessionId());
		expect(main.status).toBe("Retries enabled · 10 min limit");
		expect(payloads.every(item => !(PAYLOAD_ROUTE in item.body))).toBe(true);
	}, 15_000);

	it("clears shutdown worker state across the bus and keeps the main hook usable for a replacement", async () => {
		const childId = await bridge!.probe.open(registry, bus, root, "worker-a", 1, provider, "child");
		const siblingId = await bridge!.probe.open(registry, bus, root, "sibling", 1, provider, "sibling");
		installClock();
		serve = () => Response.json({ error: { message: "busy before shutdown" } }, { status: 503 });
		const parent = new AbortController();
		const pending = request("worker-a", "child", { signal: parent.signal });
		await main.focus(childId, "worker-a");
		await main.waitStatus(text => text?.includes(" at ") === true);
		await bridge!.probe.shutdown();
		await main.waitStatus(text => text === undefined);
		parent.abort();
		expect((await pending).stopReason).toBe("aborted");
		await main.focus(childId, "worker-a");
		expect(main.status).toBeUndefined();
		await main.focus(siblingId, "sibling");
		expect(main.status).toBeUndefined();
		await main.focus(main.manager.getSessionId());
		expect(main.status).toBe("Retries enabled · 10 min limit");
		serve = () => success();
		const replacement = await bridge!.probe.open(registry, bus, root, "worker-a", 1, provider, "child");
		await main.focus(childId, "worker-a");
		expect(main.status).toBeUndefined();
		await main.focus(replacement, "worker-a");
		await main.waitStatus(text => text === "Retries enabled · 5 min limit");
		expect(await request("worker-a", "child")).toMatchObject({ stopReason: "stop", text: "worker answer" });
		expect(payloads[0]!.body).not.toHaveProperty(PAYLOAD_ROUTE);
	}, 15_000);

	it("leaves recognizable worker side requests and an untagged summarizer native without hiding the conversation", async () => {
		serve = () => Response.json({ error: { message: "native side request failure" } }, { status: 400 });
		const childId = await bridge!.probe.open(registry, bus, root, "worker-a", 1, provider, "child");
		await main.focus(childId, "worker-a");
		await main.waitStatus(text => text === "Retries enabled · 5 min limit");
		installClock();
		for (const side of [{ parentSessionId: "parent-provider" }, { forkEffortControls: true }]) {
			const result = await request("worker-a", "child", side);
			expect(result.stopReason).toBe("error");
			expect(result.errorStatus).toBe(400);
			expect(main.status).toBe("Retries enabled · 5 min limit");
		}
		const summary = await request("worker-a", "summary", { parentSessionId: "parent-provider" });
		expect(summary.errorStatus).toBe(400);
		expect(main.status).toBe("Retries enabled · 5 min limit");
		expect(payloads).toHaveLength(3);
		expect(payloads.every(item => !(PAYLOAD_ROUTE in item.body))).toBe(true);
		expect(clock.pending).toBe(0);
	}, 15_000);
});
