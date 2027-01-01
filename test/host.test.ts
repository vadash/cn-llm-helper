import { describe, expect, test } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { type as schema } from "@oh-my-pi/omptype";
import { getState, PAYLOAD_ROUTE } from "../src/state";
import { hostFixture } from "./host-fixture";
import { completed, frame, http, silent, success, Upstream } from "./upstream";

const schedule = [0, 10_000, 30_000, 60_000, 120_000, 240_000, 360_000, 480_000];

function afterAssistant(fixture: { session: AgentSession }, predicate: (message: AssistantMessage) => boolean): Promise<void> {
	const gate = Promise.withResolvers<void>();
	const unsubscribe = fixture.session.subscribe(event => {
		if (event.type === "message_end" && event.message.role === "assistant" && predicate(event.message)) {
			unsubscribe();
			gate.resolve();
		}
	});
	return gate.promise;
}

describe("real AgentSession recovery with the bounded native Responses plugin", () => {
	test("buffered retry executes only the accepted tool and continues to the final response", async () => {
		const effects: string[] = [];
		const parameters = schema({ value: "string" });
		const tool: AgentTool<typeof parameters> = {
			name: "record", label: "Record", description: "Record a local effect", parameters,
			async execute(_id, params) {
				effects.push(params.value);
				return { content: [{ type: "text", text: "Recorded" }], details: {} };
			},
		};
		const response = (value: string, complete: boolean) => () => {
			const item = { type: "function_call", id: `fc_${value}`, call_id: `call_${value}`, name: "record", arguments: JSON.stringify({ value }), status: "completed" };
			return new Response([
				{ type: "response.created", response: { id: `resp_${value}` } },
				{ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
				{ type: "response.function_call_arguments.delta", output_index: 0, item_id: item.id, delta: item.arguments },
				{ type: "response.output_item.done", output_index: 0, item },
				...(complete ? [completed()] : []),
			].map(frame).join(""), { headers: { "content-type": "text/event-stream" } });
		};
		const f = await hostFixture({ tags: "[Buffer] [Retry] [Turn100]", tools: [tool], settings: { "retry.enabled": false },
			primary: { steps: [response("discarded", false), response("accepted", true), success("Finished")] } });
		const run = f.run();
		await f.started();
		await f.clock.advance(10_000);
		await run;
		expect(effects).toEqual(["accepted"]);
		expect(f.last().content).toContainEqual(expect.objectContaining({ text: "Finished" }));
		expect(f.terminals.map(m => m.stopReason)).toEqual(["toolUse", "stop"]);
	});

	test("94 plus one parallel-tool response compacts only after both effects finish and never replays them", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const effects: string[] = [];
		let activeTools = 0;
		const parameters = schema({ value: "string" });
		const tool: AgentTool<typeof parameters> = {
			name: "record", label: "Record", description: "Record one local effect", parameters,
			async execute(_id, params) {
				activeTools++;
				started.resolve();
				await release.promise;
				effects.push(params.value);
				activeTools--;
				return { content: [{ type: "text", text: "Recorded" }], details: {} };
			},
		};
		const f = await hostFixture({ tags: "[Turn100] [Retry]", retainedTurns: 94, vision: true,
			tools: [tool], summary: { repeat: success("Retained tool context") },
			primary: { steps: [() => {
				const events: unknown[] = [{ type: "response.created", response: { id: "parallel" } }];
				for (let index = 0; index < 2; index++) {
					const item = { type: "function_call", id: `fc_${index}`, call_id: `call_${index}`, name: "record", arguments: JSON.stringify({ value: String(index) }), status: "completed" };
					events.push({ type: "response.output_item.added", output_index: index, item: { ...item, arguments: "" } },
						{ type: "response.function_call_arguments.delta", item_id: item.id, output_index: index, delta: item.arguments },
						{ type: "response.output_item.done", output_index: index, item });
				}
				events.push(completed());
				return new Response(events.map(frame).join(""), { headers: { "content-type": "text/event-stream" } });
			}], repeat: success("After parallel tools") },
			settings: { "retry.enabled": false, "compaction.keepRecentTokens": 1 },
		});
		const compacted = Promise.withResolvers<void>();
		let atCompaction: { active: number; count: number; effects: string[] } | undefined;
		f.session.subscribe(event => {
			if (event.type === "manual_compaction_start") atCompaction = {
				active: activeTools, effects: [...effects],
				count: f.manager.buildSessionContext().messages.filter(message => message.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted").length,
			};
			if (event.type === "manual_compaction_end") compacted.resolve();
		});
		const run = f.run();
		await started.promise;
		expect(f.manager.getBranch().filter(entry => entry.type === "compaction")).toEqual([]);
		release.resolve();
		await compacted.promise;
		await run;
		await f.session.waitForIdle();
		expect(effects.sort()).toEqual(["0", "1"]);
		expect(atCompaction).toMatchObject({ active: 0, count: 95, effects: expect.arrayContaining(effects) });
		expect(f.events.filter(event => event.type === "manual_compaction_end" && event.errorMessage)).toEqual([]);
		expect(f.manager.getBranch().filter(entry => entry.type === "compaction").map(entry => entry.method)).toEqual(["soft"]);
		expect(f.clock.pending).toBe(0);
	}, 15_000);
	test.each([false, true].flatMap(snapcompact => ["[Turn100]", "[Turn100] [Retry]", "[Turn100] [Retry] [Buffer]"].map(tags => ({ snapcompact, tags }))))("turn-limit recovery with snapcompact=$snapcompact and $tags compacts before native fallback and resumes exactly once", async ({ snapcompact, tags }) => {
		const f = await hostFixture({ tags, snapcompact, retainedTurns: 12, vision: true,
			summary: { repeat: success("Retained recovery context") },
			primary: { steps: [() => Response.json({ error: {
				message: "当前会话模型已回复 100 轮，达到上限。Codex 请输入 /compact 压缩上下文后继续，或输入 /new 新开会话；其他客户端请新建对话。This conversation has reached 100 model turns. Run /compact to continue with a summarized context, or /new to start a new session.",
				type: "invalid_request_error", code: "session_turn_limit_exceeded",
			} }, { status: 400 }), success("Recovered compacted response")] },
			fallback: { steps: [success("Must not bypass compaction")] },
			settings: { "compaction.keepRecentTokens": 1 },
		});
		const recovered = afterAssistant(f, message => message.content.some(part => part.type === "text" && part.text === "Recovered compacted response"));
		await f.run();
		await recovered;
		await f.session.waitForIdle();
		expect(f.sources.get("primary")!.requests).toHaveLength(2);
		expect(f.sources.get("fallback")!.requests).toHaveLength(0);
		expect(f.events.filter(event => event.type === "retry_fallback_applied")).toEqual([]);
		expect(f.events.filter(event => event.type === "manual_compaction_end" && event.errorMessage)).toEqual([]);
		expect(f.manager.getBranch().filter(entry => entry.type === "compaction").map(entry => entry.method)).toEqual([snapcompact ? "snapcompact" : "soft"]);
		expect(f.manager.getBranch().filter(entry => entry.type === "custom_message" && entry.customType === "cn-llm-helper:continue")).toHaveLength(1);
		expect(f.last().content).toContainEqual(expect.objectContaining({ type: "text", text: "Recovered compacted response" }));
		expect(f.clock.pending).toBe(0);
	}, 15_000);

	test.each(["snapcompact", "soft"] as const)("%s starts a new wire identity without changing the local session or breaking /fresh", async method => {
		const f = await hostFixture({ tags: "[Turn100] [Retry] [Codex]", retainedTurns: 12, vision: true,
			primary: { repeat: success("Identity preserved locally") }, summary: { repeat: success("Compacted context") },
			settings: { "retry.enabled": false, "compaction.keepRecentTokens": 1 },
		});
		await f.run();
		const persisted = f.manager.getSessionId();
		const sent = f.sources.get("primary")!.requests;
		const before = sent[0]!.headers.get("session-id");
		await f.session.compact(undefined, { mode: method, suppressContinuation: true });
		await f.run();
		const rotated = sent[1]!.headers.get("session-id");
		expect(rotated).not.toBe(before);
		expect(sent[1]!.headers.get("thread-id")).toBe(rotated);
		expect(sent[1]!.body.prompt_cache_key).toBe(rotated);
		expect(sent[1]!.body.previous_response_id).toBeUndefined();
		await f.run();
		expect(sent[2]!.headers.get("session-id")).toBe(rotated);
		expect(f.session.freshSession()).toBeDefined();
		await f.run();
		expect(sent[3]!.headers.get("session-id")).not.toBe(rotated);
		expect(f.manager.getSessionId()).toBe(persisted);
		expect(f.last().content).toContainEqual(expect.objectContaining({ text: "Identity preserved locally" }));
		expect(f.sources.get("summary")!.requests.every(request => !request.headers.has("x-codex-turn-metadata"))).toBe(true);
	}, 15_000);

	test.each([false, true])("repeated known-limit rejection allows only one compaction before returning to native retry=%s policy", async nativeRetry => {
		const f = await hostFixture({ tags: "[Turn100] [Retry]", retainedTurns: 12, vision: true,
			summary: { repeat: success("Retained recovery context") },
			primary: { repeat: http(400, undefined, "session_turn_limit_exceeded") },
			fallback: { steps: [success("Native fallback after repeated limit")] },
			settings: { "retry.enabled": nativeRetry, "compaction.keepRecentTokens": 1 },
		});
		let failures = 0;
		const rejected = afterAssistant(f, message => message.errorMessage?.includes("session_turn_limit_exceeded") === true && ++failures === 2);
		const fallback = nativeRetry ? afterAssistant(f, message => message.content.some(part => part.type === "text" && part.text === "Native fallback after repeated limit")) : undefined;
		await f.run();
		await rejected;
		await fallback;
		await f.session.waitForIdle();
		expect(f.sources.get("primary")!.requests).toHaveLength(2);
		expect(f.events.filter(event => event.type === "manual_compaction_end" && event.errorMessage)).toEqual([]);
		expect(f.manager.getBranch().filter(entry => entry.type === "compaction").map(entry => entry.method)).toEqual(["soft"]);
		expect(f.manager.getBranch().filter(entry => entry.type === "custom_message" && entry.customType === "cn-llm-helper:continue")).toHaveLength(1);
		expect(f.sources.get("fallback")!.requests).toHaveLength(nativeRetry ? 1 : 0);
		expect(f.clock.pending).toBe(0);
	}, 15_000);

	test("manual native Soft uses the untagged summarizer and lazily refreshes on the next response", async () => {
		const f = await hostFixture({ tags: "[Turn100] [Retry]", retainedTurns: 12,
			primary: { steps: [success("Next automatic response")] },
			summary: { repeat: success("Retained summary") },
			settings: { "retry.enabled": false, "compaction.keepRecentTokens": 1 },
		});
		await f.session.compact(undefined, { mode: "soft", suppressContinuation: true });
		expect(f.sources.get("primary")!.requests).toHaveLength(0);
		expect(f.manager.getBranch().filter(entry => entry.type === "compaction").map(entry => ({ method: entry.method, summary: entry.summary }))).toEqual([
			{ method: "soft", summary: expect.stringContaining("Retained summary") },
		]);
		await f.run();
		expect(f.sources.get("primary")!.requests).toHaveLength(1);
		expect(f.last().content).toContainEqual(expect.objectContaining({ type: "text", text: "Next automatic response" }));
		expect(f.clock.pending).toBe(0);
	}, 15_000);
	test("exhausted 503 enters eligible native fallback without reopening the primary", async () => {
		const f = await hostFixture({ tags: "[Turn100] [Retry]", primary: { repeat: http(503) }, fallback: { steps: [success("native fallback answer")] } });
		const run = f.run();
		await f.started();
		await f.clock.advance(600_000);
		await run;
		expect(f.dispatched.map(call => call.model)).toEqual(["primary", "fallback"]);
		expect(f.sources.get("primary")!.requests.map(request => request.at)).toEqual(schedule);
		expect(f.sources.get("fallback")!.requests.map(request => request.at)).toEqual([600_000]);
		expect(f.events.filter(event => event.type === "retry_fallback_applied")).toMatchObject([
			{ from: `${f.primary.provider}/primary`, to: `${f.primary.provider}/fallback`, role: "default" },
		]);
		expect(f.terminals.find(message => message.errorStatus === 503)).toMatchObject({
			stopReason: "error", errorStatus: 503, errorMessage: expect.stringContaining("upstream diagnostic 503"),
		});
		expect(AIError.is(f.terminals.find(message => message.errorStatus === 503)?.errorId, AIError.Flag.RetriesExhausted)).toBe(true);
		expect(f.last().content).toContainEqual(expect.objectContaining({ type: "text", text: "native fallback answer" }));
		expect(f.session.model?.id).toBe("fallback");
		expect(getState(f.manager.getSessionId())?.enabled).toBe(false);
		expect(f.clock.pending).toBe(0);
	});

	test.each([
		{ name: "absent chain", candidate: false, settings: {} },
		{ name: "disabled model fallback", candidate: true, settings: { "retry.modelFallback": false } },
		{ name: "disabled native retry", candidate: true, settings: { "retry.enabled": false } },
	])("$name preserves the terminal real status and never renews the primary window", async ({ candidate, settings }) => {
		const f = await hostFixture({ primary: { repeat: http(503) }, fallback: candidate ? { steps: [success()] } : undefined, settings });
		const run = f.run();
		await f.started();
		await f.clock.advance(600_000);
		await run;
		expect(f.dispatched.map(call => call.model)).toEqual(["primary"]);
		expect(f.last()).toMatchObject({ stopReason: "error", errorStatus: 503, errorMessage: expect.stringContaining("upstream diagnostic 503") });
		expect(AIError.is(f.last().errorId, AIError.Flag.RetriesExhausted)).toBe(true);
		expect(f.events.filter(event => event.type === "retry_fallback_applied")).toEqual([]);
		await f.clock.advance(600_000);
		expect(f.sources.get("primary")!.requests.map(request => request.at)).toEqual(schedule);
		expect(f.clock.pending).toBe(0);
	});

	test.each(["active", "waiting"])("genuine AgentSession abort during %s never converts into fallback", async phase => {
		const f = await hostFixture({ primary: { repeat: http(503) }, fallback: { steps: [success()] } });
		const quiet = silent(f.clock);
		if (phase === "active") {
			f.sources.set("primary", new Upstream(f.clock, [quiet.step]));
		}
		const run = f.run();
		await f.started();
		await f.clock.advance(0);
		await f.session.abort();
		await run;
		expect(f.last().stopReason).toBe("aborted");
		expect(AIError.is(f.last().errorId, AIError.Flag.RetriesExhausted)).toBe(false);
		expect(f.dispatched.map(call => call.model)).toEqual(["primary"]);
		expect(f.events.filter(event => event.type === "retry_fallback_applied")).toEqual([]);
		expect(quiet.observation.active).toBe(0);
		await f.clock.advance(900_000);
		expect(f.sources.get("primary")!.requests).toHaveLength(1);
		expect(f.clock.pending).toBe(0);
	});

	test.each(["main", "sub"] as const)("tagged native fallback receives a new fixed window for the actual %s role", async kind => {
		const duration = kind === "main" ? 600_000 : 300_000;
		const f = await hostFixture({ kind, primary: { repeat: http(503) }, fallback: { tagged: true, steps: [http(502), success("recovered fallback")] } });
		const run = f.run();
		await f.started();
		await f.clock.advance(duration);
		await f.started("fallback");
		await f.clock.advance(0);
		expect(getState(f.manager.getSessionId())).toMatchObject({
			route: { sessionId: f.manager.getSessionId(), kind, agentId: f.identity.id },
			phase: "waiting", deadline: duration * 2, nextRetryAt: duration + 10_000,
		});
		await f.clock.advance(10_000);
		await run;
		expect(f.dispatched.map(call => call.model)).toEqual(["primary", "fallback"]);
		expect(f.sources.get("fallback")!.requests.map(request => request.at)).toEqual([duration, duration + 10_000]);
		expect(f.last().content).toContainEqual(expect.objectContaining({ type: "text", text: "recovered fallback" }));
		expect(f.clock.pending).toBe(0);
	});

	test("freshSession rotates the actual provider identity but keeps main ownership on the persisted transcript", async () => {
		const failed = Promise.withResolvers<void>();
		const f = await hostFixture({ primary: { steps: [success("before fresh"), request => {
			failed.resolve();
			return http(503)(request);
		}, success("after fresh")] } });
		await f.run("Before fresh");
		const persisted = f.manager.getSessionId();
		const before = f.dispatched[0]!.sessionId;
		const fresh = f.session.freshSession();
		expect(fresh?.previousSessionId).toBe(before);
		expect(fresh?.sessionId).not.toBe(before);
		expect(f.manager.getSessionId()).toBe(persisted);
		await f.clock.advance(1_000);
		const run = f.run("After fresh");
		await failed.promise;
		await f.clock.advance(0);
		expect(f.dispatched[1]!.sessionId).toBe(fresh?.sessionId);
		expect(getState(persisted)).toMatchObject({ route: { sessionId: persisted, kind: "main", agentId: f.identity.id }, phase: "waiting", deadline: 601_000 });
		await f.clock.advance(10_000);
		await run;
		expect(f.last().content).toContainEqual(expect.objectContaining({ type: "text", text: "after fresh" }));
		expect(f.sources.get("primary")!.requests.every(request => !(PAYLOAD_ROUTE in request.body))).toBe(true);
		expect(getState(persisted)).toMatchObject({ enabled: true, phase: "enabled", route: { kind: "main" } });
		expect(f.clock.pending).toBe(0);
	});

	test("local response callback defects consume no plugin window and leave hard-error routing native", async () => {
		let first = true;
		const f = await hostFixture({ primary: { steps: [success()] }, fallback: { steps: [success()] }, options: {
			onResponse: () => {
				if (!first) return;
				first = false;
				throw new Error("Connection reset by peer in local callback defect");
			},
		} });
		await f.run();
		expect(f.terminals[0]).toMatchObject({ stopReason: "error", errorInternal: true, errorMessage: expect.stringContaining("local callback defect") });
		expect(AIError.is(f.terminals[0]!.errorId, AIError.Flag.RetriesExhausted)).toBe(false);
		expect(f.last().stopReason).toBe("stop");
		expect(f.dispatched.map(call => call.model)).toEqual(["primary", "fallback"]);
		expect(f.sources.get("primary")!.requests).toHaveLength(1);
		expect(f.logs.filter(log => log.fields?.deadline !== undefined)).toEqual([]);
		expect(f.clock.pending).toBe(0);
	});
});
