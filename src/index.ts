import { isMainThread } from "node:worker_threads";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { CompactionCancelledError } from "@oh-my-pi/pi-agent-core/compaction";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { getPluginSettings } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import { createRetryStream } from "./retry.ts";
import { hasBufferTag, hasCodexTag, hasRetryTag, hasTurnTag, isBufferModel, isRetryModel, isTurnLimitError, isTurnModel, sanitizedReason, TURN_THRESHOLD, WINDOWS } from "./protection.ts";
import { getState, PAYLOAD_ROUTE, publishState, type RequestRoute, type SessionUpdate, subscribeState } from "./state.ts";
import { type CompactMethod, RetainedHistory, successful } from "./turns.ts";

const STATUS_KEY = "cn-llm-helper";
const STATE_CHANNEL = "cn-llm-helper:state";

type TurnSession = {
	ctx: ExtensionContext;
	route: RequestRoute;
	lifetime: AbortController;
	history: RetainedHistory;
	compacting: CompactMethod | false;
	runSignal?: AbortSignal;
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
	let snapcompact = false;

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
			const thousands = bytes / 4_000;
			const estimate = thousands < 1 ? "<1K" : `~${Math.round(thousands)}K`;
			fields.push(`Buffering ${Math.floor(elapsedMs / 1000)}s · ${estimate} tokens`);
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
		unsubscribeBus ??= pi.events.on(STATE_CHANNEL, value => publishState(value as SessionUpdate));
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
			if ((!isRetryModel(model) && !isTurnModel(model) && !isBufferModel(model) && !hasCodexTag(model)) || providers.has(model.provider)) continue;
			providers.add(model.provider);
			// Worker registries mirror main hooks; a local closure cannot cross their request bridge.
			if (isMainThread) pi.registerProvider(model.provider, { stream });
		}
	}

	function publish(update: SessionUpdate): void {
		if (isMainThread) publishState(update);
		else pi.events.emit(STATE_CHANNEL, update);
	}

	function update(state: TurnSession, type: "session" | "fallback" = "session"): void {
		if (current !== state) return;
		publish({ type, session: {
			route: state.route, enabled: isRetryModel(state.ctx.model), turnEnabled: isTurnModel(state.ctx.model),
			turns: state.history.turns, pendingRefresh: state.history.pendingRefresh, compacting: state.compacting,
		} });
	}

	function release(): void {
		if (!current) return;
		current.lifetime.abort();
		const sessionId = current.route.sessionId;
		current = undefined;
		publish({ type: "shutdown", sessionId });
	}

	function activate(ctx: ExtensionContext, change?: "switch" | "recount"): TurnSession {
		const route = routeFor(ctx);
		if (current?.route.sessionId !== route.sessionId) release();
		if (!current || change === "switch" || change === "recount") {
			current?.lifetime.abort();
			current = { ctx, route, lifetime: new AbortController(), compacting: false,
				history: new RetainedHistory(ctx.sessionManager.getBranch()) };
		} else current.ctx = ctx;
		register(ctx);
		attachUI(ctx, change === "switch");
		diagnose(ctx);
		return current;
	}

	async function configure(ctx: ExtensionContext, change?: "switch"): Promise<void> {
		snapcompact = (await getPluginSettings("cn-llm-helper", ctx.cwd)).snapcompact === true;
		update(activate(ctx, change));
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

	async function compact(state: TurnSession, trigger: "threshold" | "emergency", continueTools: boolean): Promise<void> {
		const signal = state.lifetime.signal;
		if (state.compacting || signal.aborted || state.runSignal?.aborted) return;
		let method = state.history.beginCompaction(trigger);
		if (!method) {
			if (trigger === "emergency") notice(state, "Turn-limit recovery exhausted; returning control to native policy", true);
			return;
		}
		if (!snapcompact) method = "soft";
		state.compacting = method;
		if (trigger === "emergency") notice(state, "Emergency turn-limit recovery started");
		try {
			while (method) {
				update(state);
				notice(state, `Compaction started with ${method === "snapcompact" ? "Snapcompact" : "Soft"}`);
				try {
					await state.ctx.compact({ mode: method, suppressContinuation: true, signal });
				} catch (error) {
					if (error instanceof CompactionCancelledError || cancelled(state, signal)) return;
					method = state.history.failed(method);
					if (method) {
						notice(state, "Snapcompact failed; trying Soft once", true, error);
						state.compacting = method;
						continue;
					}
					notice(state, "Soft compaction failed; automatic compaction waits for new assistant data", true, error);
					return;
				}
				if (cancelled(state, signal)) return;
				state.history.compacted();
				notice(state, "Context compacted; waiting for next response");
				if (continueTools && !state.ctx.hasPendingMessages() && !cancelled(state, signal)) {
					pi.sendMessage({ customType: "cn-llm-helper:continue", content: "Continue the conversation after compaction.", display: false },
						{ triggerTurn: true, deliverAs: "nextTurn" });
				}
				return;
			}
		} catch (error) {
			if (!cancelled(state, signal)) {
				state.history.failed("continuation");
				notice(state, "Compaction recovery could not continue; native recovery remains in control", true, error);
			}
		} finally {
			if (current === state) {
				state.compacting = false;
				update(state);
			}
		}
	}

	pi.on("session_start", (_event, ctx) => configure(ctx, "switch"));
	pi.on("session_switch", (_event, ctx) => configure(ctx, "switch"));
	pi.on("session_clear", (_event, ctx) => update(activate(ctx, "recount")));
	pi.on("session_branch", (_event, ctx) => update(activate(ctx, "recount")));
	pi.on("session_tree", (_event, ctx) => update(activate(ctx, "recount")));
	pi.on("before_agent_start", (_event, ctx) => configure(ctx));
	pi.on("retry_fallback_applied", (_event, ctx) => update(activate(ctx), "fallback"));
	pi.on("before_provider_request", (event, ctx) => {
		diagnose(ctx);
		if (ctx.model?.api !== "openai-responses" || !providers.has(ctx.model.provider)) return;
		if (typeof event.payload !== "object" || event.payload === null || Array.isArray(event.payload)) return;
		const state = current;
		(event.payload as Record<string, unknown>)[PAYLOAD_ROUTE] = {
			...routeFor(ctx),
			...(isTurnModel(ctx.model) && state ? { compactionId: state.history.providerEpoch, onRunSignal: (signal: AbortSignal) => {
				if (current === state) state.runSignal = signal;
			} } : {}),
		};
		return event.payload;
	});
	pi.on("session_compact", (event, ctx) => {
		const state = activate(ctx);
		if (state.history.compacted(event.compactionEntry) && !state.compacting) update(state);
	});
	pi.on("turn_end", (event, ctx) => {
		const state = activate(ctx);
		if (state.compacting || !successful(event.message)) return;
		const history = state.history.afterResponse(ctx.sessionManager.getBranch());
		if (!history) return;
		state.history = history;
		update(state);
		if (isTurnModel(ctx.model)) {
			// Notifications do not hold the loop's persistence/abort barrier.
			void compact(state, "threshold", event.message.stopReason === "toolUse");
		}
	});
	pi.on("agent_end", (event, ctx) => {
		if (event.willContinue || !isTurnModel(ctx.model)) return;
		const message = event.messages.findLast((candidate): candidate is AssistantMessage => candidate.role === "assistant");
		if (!message || !isTurnLimitError(message) || replayUnsafe(message)) return;
		void compact(activate(ctx), "emergency", true);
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
