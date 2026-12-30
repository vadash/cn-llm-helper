import { describe, expect, test } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { getState, PAYLOAD_ROUTE } from "../src/state";
import { hostFixture } from "./host-fixture";
import { http, silent, success, Upstream } from "./upstream";

const schedule = [0, 10_000, 30_000, 60_000, 120_000, 240_000, 360_000, 480_000];

describe("real AgentSession recovery with the bounded native Responses plugin", () => {
	test("exhausted 503 enters eligible native fallback without reopening the primary", async () => {
		const f = await hostFixture({ primary: { repeat: http(503) }, fallback: { steps: [success("native fallback answer")] } });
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
