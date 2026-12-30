import { isMainThread } from "node:worker_threads";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { CompactionCancelledError } from "@oh-my-pi/pi-agent-core/compaction";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { createRetryStream } from "./retry.ts";
import { EMERGENCY_LIMIT, hasBufferTag, hasRetryTag, hasTurnTag, isBufferModel, isRetryModel, isTurnLimitError, isTurnModel, sanitizedReason, TURN_THRESHOLD, WINDOWS } from "./protection.ts";
import { forgetState, getState, PAYLOAD_ROUTE, publishState, type RequestRoute, type SessionState, subscribeState } from "./state.ts";
import { type CompactMethod, type RetainedHistory, retainedHistory, successful } from "./turns.ts";

const STATUS_KEY = "cn-llm-helper";
const STATE_CHANNEL = "cn-llm-helper:state";

type TurnSession = RetainedHistory & {
	ctx: ExtensionContext;
	route: RequestRoute;
	lifetime: AbortController;
	pendingRefresh: boolean;
	compacting: CompactMethod | false;
	runSignal?: AbortSignal;
	blocked: boolean;
	emergencies: number;
};

function routeFor(ctx: ExtensionContext): RequestRoute {
	return { sessionId: ctx.sessionManager.getSessionId(), agentId: ctx.agent.id, kind: ctx.agent.kind };
}

function clockTime(timestamp: number): string {
	const date = new Date(timestamp);
	return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function replayUnsafe(message: AssistantMessage): boolean {
	return message.content.some(part => part.type === "text" ? part.text.length > 0
		: part.type === "thinking" ? part.thinking.length > 0 : true);
}

export default function cnLlmHelper(pi: ExtensionAPI): void {
	const providers = new Set<string>();
	const unsupported = new Set<string>();
	const stream = createRetryStream(pi.logger);
	let mainContext: ExtensionContext | undefined;
	let viewedSessionId: string | undefined;
	let current: TurnSession | undefined;
	let unsubscribe: (() => void) | undefined;
	let unsubscribeBus: (() => void) | undefined;

	function render(): void {
		if (!mainContext) return;
		const state = viewedSessionId ? getState(viewedSessionId) : undefined;
		const fields: string[] = [];
		if (state?.turnEnabled) {
			if (state.pendingRefresh && !state.compacting) fields.push("Context compacted · waiting for next response");
			else if (state.turns !== undefined) fields.push(`Turns ${state.turns}/100`);
			if (state.compacting) fields.push(`Compacting with ${state.compacting === "snapcompact" ? "Snapcompact" : "Soft"}`);
		}
		if (state?.buffering && !state.compacting) {
			const { elapsedMs, bytes } = state.buffering;
			const size = bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KiB`;
			fields.push(`Buffering ${Math.floor(elapsedMs / 1000)}s · ${size}`);
			if (state.deadline !== undefined) fields.push(`Retry ${state.attempt} · Retry window ends ${clockTime(state.deadline)}`);
		} else if (state?.enabled && !state.compacting) {
			if (state.phase === "waiting" && state.nextRetryAt !== undefined && state.deadline !== undefined) {
				fields.push(`Retry ${state.attempt} at ${clockTime(state.nextRetryAt)} · Retry window ends ${clockTime(state.deadline)}`);
			} else if (state.phase === "requesting" && state.deadline !== undefined) {
				fields.push(`Retry ${state.attempt} requesting · Retry window ends ${clockTime(state.deadline)}`);
			} else if (state.turnEnabled) {
				if (!state.pendingRefresh) fields.push(`Auto-compact at ${TURN_THRESHOLD}`);
				fields.push(`Retries enabled (${WINDOWS[state.route.kind] / 60_000} min)`);
			} else fields.push(`Retries enabled · ${WINDOWS[state.route.kind] / 60_000} min limit`);
		} else if (state?.turnEnabled && !state.compacting && !state.pendingRefresh) fields.push(`Auto-compact at ${TURN_THRESHOLD}`);
		mainContext.ui.setStatus(STATUS_KEY, fields.length ? fields.join(" · ") : undefined);
	}

	function attachUI(ctx: ExtensionContext, resetView = false): void {
		if (!isMainThread || ctx.agent.kind !== "main" || !ctx.hasUI) return;
		mainContext = ctx;
		if (resetView || viewedSessionId === undefined) viewedSessionId = ctx.sessionManager.getSessionId();
		unsubscribe ??= subscribeState(render);
		unsubscribeBus ??= pi.events.on(STATE_CHANNEL, value => {
			const update = value as { session: SessionState; resetRequest: boolean } | { sessionId: string };
			if ("session" in update) publishState(update.session, update.resetRequest);
			else forgetState(update.sessionId);
		});
	}

	function diagnose(ctx: ExtensionContext): void {
		const model = ctx.model;
		if (!model || (!hasRetryTag(model) && !hasTurnTag(model) && !hasBufferTag(model)) || model.api === "openai-responses") return;
		const key = `${model.provider}:${model.id}:${model.api}`;
		if (unsupported.has(key)) return;
		unsupported.add(key);
		pi.logger.warn("[cn-llm-helper] Protected tags require openai-responses; unsupported transport stays native", { api: model.api });
	}

	function register(ctx: ExtensionContext): void {
		for (const model of ctx.modelRegistry.getAll()) {
			if ((!isRetryModel(model) && !isTurnModel(model) && !isBufferModel(model)) || providers.has(model.provider)) continue;
			providers.add(model.provider);
			// Worker registries mirror main hooks; a local closure cannot cross their request bridge.
			if (isMainThread) pi.registerProvider(model.provider, { stream });
		}
	}

	function update(state: TurnSession, resetRequest = false): void {
		if (current !== state) return;
		const session: SessionState = {
			route: state.route, enabled: isRetryModel(state.ctx.model), turnEnabled: isTurnModel(state.ctx.model),
			turns: state.turns, pendingRefresh: state.pendingRefresh, compacting: state.compacting,
		};
		if (isMainThread) publishState(session, resetRequest);
		else pi.events.emit(STATE_CHANNEL, { session, resetRequest });
	}

	function release(): void {
		if (!current) return;
		current.lifetime.abort();
		const sessionId = current.route.sessionId;
		current = undefined;
		if (isMainThread) forgetState(sessionId);
		else pi.events.emit(STATE_CHANNEL, { sessionId });
	}

	function activate(ctx: ExtensionContext, change?: "switch" | "recount" | "fallback"): TurnSession {
		const route = routeFor(ctx);
		if (current?.route.sessionId !== route.sessionId) release();
		if (!current) {
			current = { ...retainedHistory(ctx.sessionManager.getBranch()), ctx, route,
				lifetime: new AbortController(), pendingRefresh: false, compacting: false, blocked: false, emergencies: 0 };
		} else {
			current.ctx = ctx;
			if (change === "switch" || change === "recount") {
				current.lifetime.abort();
				Object.assign(current, retainedHistory(ctx.sessionManager.getBranch()), {
					lifetime: new AbortController(), pendingRefresh: false, compacting: false, blocked: false, emergencies: 0, runSignal: undefined,
				});
			}
		}
		register(ctx);
		attachUI(ctx, change === "switch");
		diagnose(ctx);
		update(current, change === "fallback");
		return current;
	}

	function notice(state: TurnSession, message: string, warning = false, error?: unknown): void {
		const details = { sessionId: state.route.sessionId, agentId: state.route.agentId, method: state.compacting,
			...(error === undefined ? {} : { status: AIError.status(error), errorId: AIError.classify(error) || undefined,
				reason: sanitizedReason(error instanceof Error ? error.message : "Compaction failed") }) };
		if (warning) {
			pi.logger.warn(`[cn-llm-helper] ${message}`, details);
			if (state.ctx.hasUI) state.ctx.ui.notify(message, "warning");
		} else pi.logger.debug(`[cn-llm-helper] ${message}`, details);
	}

	function cancelled(state: TurnSession, signal: AbortSignal): boolean {
		return current !== state || signal.aborted;
	}

	async function compact(state: TurnSession, emergency: boolean, continueTools: boolean): Promise<void> {
		if (state.compacting || state.blocked || state.lifetime.signal.aborted || state.runSignal?.aborted) return;
		const signal = state.lifetime.signal;
		state.compacting = state.method;
		update(state);
		if (emergency) notice(state, "Emergency turn-limit recovery started");
		try {
			for (const method of state.method === "snapcompact" ? ["snapcompact", "soft"] as const : ["soft"] as const) {
				state.compacting = method;
				update(state);
				notice(state, `Compaction started with ${method === "snapcompact" ? "Snapcompact" : "Soft"}`);
				try {
					await state.ctx.compact({ mode: method, suppressContinuation: true, signal });
				} catch (error) {
					if (error instanceof CompactionCancelledError || cancelled(state, signal)) return;
					if (method === "snapcompact") {
						notice(state, "Snapcompact failed; trying Soft once", true, error);
						continue;
					}
					state.blocked = true;
					notice(state, "Soft compaction failed; automatic compaction waits for new assistant data", true, error);
					return;
				}
				if (cancelled(state, signal)) return;
				state.pendingRefresh = true;
				state.blocked = false;
				notice(state, "Context compacted; waiting for next response");
				if (continueTools && !state.ctx.hasPendingMessages() && !cancelled(state, signal)) {
					pi.sendMessage({ customType: "cn-llm-helper:continue", content: "Continue the conversation after compaction.", display: false },
						{ triggerTurn: true, deliverAs: "nextTurn" });
				}
				return;
			}
		} catch (error) {
			if (!cancelled(state, signal)) {
				state.blocked = true;
				notice(state, "Compaction recovery could not continue; native recovery remains in control", true, error);
			}
		} finally {
			if (current === state && state.lifetime.signal === signal) {
				state.compacting = false;
				update(state);
			}
		}
	}

	pi.on("session_start", (_event, ctx) => { activate(ctx, "switch"); });
	pi.on("session_switch", (_event, ctx) => { activate(ctx, "switch"); });
	pi.on("session_clear", (_event, ctx) => { activate(ctx, "recount"); });
	pi.on("session_branch", (_event, ctx) => { activate(ctx, "recount"); });
	pi.on("session_tree", (_event, ctx) => { activate(ctx, "recount"); });
	pi.on("before_agent_start", (_event, ctx) => { activate(ctx); });
	pi.on("retry_fallback_applied", (_event, ctx) => { activate(ctx, "fallback"); });
	pi.on("before_provider_request", (event, ctx) => {
		diagnose(ctx);
		if (ctx.model?.api !== "openai-responses" || !providers.has(ctx.model.provider)) return;
		if (typeof event.payload !== "object" || event.payload === null || Array.isArray(event.payload)) return;
		const state = current;
		const lifetime = state?.lifetime.signal;
		(event.payload as Record<string, unknown>)[PAYLOAD_ROUTE] = {
			...routeFor(ctx),
			...(isTurnModel(ctx.model) && state ? { onRunSignal: (signal: AbortSignal) => {
				if (current === state && state.lifetime.signal === lifetime) state.runSignal = signal;
			} } : {}),
		};
		return event.payload;
	});
	pi.on("session_compact", (event, ctx) => {
		const state = activate(ctx);
		if (state.compactionId === event.compactionEntry.id) return;
		state.compactionId = event.compactionEntry.id;
		if (event.compactionEntry.method === "snapcompact") state.method = "soft";
		else if (event.compactionEntry.method === "soft") state.method = "snapcompact";
		state.pendingRefresh = true;
		state.blocked = false;
		update(state);
	});
	pi.on("turn_end", (event, ctx) => {
		const state = activate(ctx);
		if (!successful(event.message) || state.compacting) return;
		const history = retainedHistory(ctx.sessionManager.getBranch());
		if (!history.responseId || history.responseId === state.responseId) return;
		Object.assign(state, history);
		state.pendingRefresh = false;
		state.blocked = false;
		state.emergencies = 0;
		update(state);
		if (isTurnModel(ctx.model) && state.turns >= TURN_THRESHOLD) {
			// Notifications do not hold the loop's persistence/abort barrier.
			void compact(state, false, event.message.role === "assistant" && event.message.stopReason === "toolUse");
		}
	});
	pi.on("agent_end", (event, ctx) => {
		const state = activate(ctx);
		const message = event.messages.findLast((candidate): candidate is AssistantMessage => candidate.role === "assistant");
		if (!message || event.willContinue || !isTurnModel(ctx.model) || !isTurnLimitError(message)
			|| message.stopReason === "aborted" || replayUnsafe(message) || state.compacting) return;
		if (state.emergencies >= EMERGENCY_LIMIT || state.blocked) {
			notice(state, "Turn-limit recovery exhausted; returning control to native policy", true);
			return;
		}
		state.emergencies++;
		void compact(state, true, true);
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
