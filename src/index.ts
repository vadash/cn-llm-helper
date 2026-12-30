import { isMainThread } from "node:worker_threads";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { createRetryStream, hasRetryTag, isRetryModel, WINDOWS } from "./retry.ts";
import { forgetState, getState, PAYLOAD_ROUTE, publishState, type RequestRoute, type RetryState, subscribeState } from "./state.ts";

const STATUS_KEY = "cn-llm-helper";
const STATE_CHANNEL = "cn-llm-helper:state";

function routeFor(ctx: ExtensionContext): RequestRoute {
	return {
		sessionId: ctx.sessionManager.getSessionId(),
		agentId: ctx.agent.id,
		kind: ctx.agent.kind,
	};
}

function clockTime(timestamp: number): string {
	const date = new Date(timestamp);
	return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export default function cnLlmHelper(pi: ExtensionAPI): void {
	const providers = new Set<string>();
	const unsupported = new Set<string>();
	const stream = createRetryStream(pi.logger);
	let mainContext: ExtensionContext | undefined;
	let viewedSessionId: string | undefined;
	let sessionId: string | undefined;
	let unsubscribe: (() => void) | undefined;
	let unsubscribeBus: (() => void) | undefined;

	function render(): void {
		if (!mainContext) return;
		const state = viewedSessionId ? getState(viewedSessionId) : undefined;
		let text: string | undefined;
		if (state?.enabled) {
			if (state.phase === "waiting" && state.nextRetryAt !== undefined && state.deadline !== undefined) {
				text = `Retry ${state.attempt} at ${clockTime(state.nextRetryAt)} · Retry window ends ${clockTime(state.deadline)}`;
			} else if (state.phase === "requesting" && state.deadline !== undefined) {
				text = `Retry ${state.attempt} requesting · Retry window ends ${clockTime(state.deadline)}`;
			} else {
				text = `Retries enabled · ${WINDOWS[state.route.kind] / 60_000} min limit`;
			}
		}
		mainContext.ui.setStatus(STATUS_KEY, text);
	}

	function attachUI(ctx: ExtensionContext, resetView = false): void {
		if (!isMainThread || ctx.agent.kind !== "main" || !ctx.hasUI) return;
		mainContext = ctx;
		if (resetView || viewedSessionId === undefined) viewedSessionId = ctx.sessionManager.getSessionId();
		unsubscribe ??= subscribeState(render);
		unsubscribeBus ??= pi.events.on(STATE_CHANNEL, value => {
			const update = value as RetryState | { sessionId: string };
			if ("route" in update) publishState(update);
			else forgetState(update.sessionId);
		});
	}

	function diagnose(ctx: ExtensionContext): void {
		const model = ctx.model;
		if (!model || !hasRetryTag(model) || isRetryModel(model)) return;
		const key = `${model.provider}:${model.id}:${model.api}`;
		if (unsupported.has(key)) return;
		unsupported.add(key);
		pi.logger.warn("[cn-llm-helper] [Retry] requires openai-responses; unsupported transport stays native", {
			api: model.api,
		});
	}

	function register(ctx: ExtensionContext): void {
		for (const model of ctx.modelRegistry.getAll()) {
			if (!isRetryModel(model) || providers.has(model.provider)) continue;
			providers.add(model.provider);
			// Worker registries mirror main hooks; a local closure cannot cross their request bridge.
			if (isMainThread) pi.registerProvider(model.provider, { stream });
		}
	}

	function release(): void {
		if (sessionId === undefined) return;
		if (isMainThread) forgetState(sessionId);
		else pi.events.emit(STATE_CHANNEL, { sessionId });
		sessionId = undefined;
	}

	function activate(ctx: ExtensionContext, resetView = false): void {
		const route = routeFor(ctx);
		if (sessionId !== route.sessionId) {
			release();
			sessionId = route.sessionId;
		}
		register(ctx);
		attachUI(ctx, resetView);
		diagnose(ctx);
		const state: RetryState = {
			route,
			enabled: isRetryModel(ctx.model),
			phase: "enabled",
		};
		if (isMainThread) publishState(state);
		else pi.events.emit(STATE_CHANNEL, state);
	}

	pi.on("session_start", (_event, ctx) => activate(ctx, true));
	pi.on("session_switch", (_event, ctx) => activate(ctx, true));
	pi.on("session_clear", (_event, ctx) => activate(ctx));
	pi.on("before_agent_start", (_event, ctx) => activate(ctx));
	pi.on("retry_fallback_applied", (_event, ctx) => activate(ctx));
	pi.on("before_provider_request", (event, ctx) => {
		diagnose(ctx);
		if (ctx.model?.api !== "openai-responses" || !providers.has(ctx.model.provider)) return;
		if (typeof event.payload !== "object" || event.payload === null || Array.isArray(event.payload)) return;
		(event.payload as Record<string, unknown>)[PAYLOAD_ROUTE] = routeFor(ctx);
		return event.payload;
	});
	pi.on("agent_view_changed", (event, ctx) => {
		attachUI(ctx);
		if (!mainContext) return;
		viewedSessionId = event.sessionId;
		render();
	});
	pi.on("session_shutdown", () => {
		release();
		unsubscribe?.();
		unsubscribe = undefined;
		unsubscribeBus?.();
		unsubscribeBus = undefined;
		mainContext?.ui.setStatus(STATUS_KEY, undefined);
		mainContext = undefined;
	});
}
