import type { AssistantMessage, AssistantMessageEvent, Context, Model, ProviderRetry, StreamOptions } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import type { ProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import {
	streamAnthropic, streamAntigravityCli, streamAppleFoundationModels, streamAzureOpenAIResponses,
	streamBedrock, streamCursor, streamDevin, streamGoogle, streamGoogleInteractions, streamGoogleVertex,
	streamKiro, streamOllama, streamOpenAICodexResponses, streamOpenAICompletions, streamOpenAIResponses,
} from "@oh-my-pi/pi-ai/providers/register-builtins";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { ResponseBuffer } from "./buffer";
import { DELAYS, FIRST_OUTPUT_MS, hasBufferTag, hasRetryTag, hasTurnTag, isBufferModel, isRetryModel, isTurnLimitError, isTurnModel, sanitizedReason, WINDOWS } from "./protection";
import { createStatePublisher, PAYLOAD_ROUTE, publishState, type RequestRoute, type RetryState } from "./state";

export interface RetryRuntime {
	now(): number;
	random(): number;
	setTimeout(callback: () => void, delayMs: number): ReturnType<typeof setTimeout>;
	clearTimeout(timer: ReturnType<typeof setTimeout>): void;
}

const runtime: RetryRuntime = {
	now: () => Date.now(),
	random: () => Math.random(),
	setTimeout: (callback, delay) => setTimeout(callback, delay),
	clearTimeout: timer => clearTimeout(timer),
};

type Log = Pick<ExtensionAPI["logger"], "debug" | "warn" | "error">;
type Terminal = Extract<AssistantMessageEvent, { type: "done" | "error" }>;

async function takeRoute(value: unknown, signal?: AbortSignal): Promise<RequestRoute | undefined> {
	if (!value || typeof value !== "object") return undefined;
	const body = value as Record<string, unknown>;
	const route = body[PAYLOAD_ROUTE] as (RequestRoute & { onRunSignal?: (signal: AbortSignal) => void | Promise<void> }) | undefined;
	delete body[PAYLOAD_ROUTE];
	const onRunSignal = route?.onRunSignal;
	if (route) delete route.onRunSignal;
	if (signal) await onRunSignal?.(signal);
	return route;
}

export function nativeStream(model: Model, context: Context, options: StreamOptions): AssistantMessageEventStream {
	switch (model.api) {
		case "openai-responses": return streamOpenAIResponses(model as Model<"openai-responses">, context, options);
		case "openai-completions": return streamOpenAICompletions(model as Model<"openai-completions">, context, options);
		case "openrouter": return process.env.PI_OPENROUTER_RESPONSES !== "0"
			? streamOpenAIResponses(model as Model<"openai-responses">, context, options)
			: streamOpenAICompletions(model as Model<"openai-completions">, context, options);
		case "anthropic-messages": return streamAnthropic(model as Model<"anthropic-messages">, context, {
			...options, isOAuth: "isOAuth" in options && typeof options.isOAuth === "boolean" ? options.isOAuth : model.isOAuth,
		});
		case "google-generative-ai": return streamGoogle(model as Model<"google-generative-ai">, context, options);
		case "google-interactions": return streamGoogleInteractions(model as Model<"google-interactions">, context, options);
		case "google-vertex": return streamGoogleVertex(model as Model<"google-vertex">, context, options);
		case "azure-openai-responses": return streamAzureOpenAIResponses(model as Model<"azure-openai-responses">, context, options);
		case "openai-codex-responses": return streamOpenAICodexResponses(model as Model<"openai-codex-responses">, context, options);
		case "ollama-chat": return streamOllama(model as Model<"ollama-chat">, context, options);
		case "bedrock-converse-stream": return streamBedrock(model as Model<"bedrock-converse-stream">, context, options);
		case "kiro-api": return streamKiro(model as Model<"kiro-api">, context, options);
		case "cursor-agent": return streamCursor(model as Model<"cursor-agent">, context, options);
		case "devin-agent": return streamDevin(model as Model<"devin-agent">, context, options);
		case "antigravity-acp": return streamAntigravityCli(model as Model<"antigravity-acp">, context, options);
		case "apple-foundation-models": return streamAppleFoundationModels(model as Model<"apple-foundation-models">, context, options);
		default: throw new Error(`cn-llm-helper: no native adapter for ${model.api}`);
	}
}

function message(model: Model, reason: string, partial?: AssistantMessage, aborted = false): AssistantMessage {
	return {
		role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		timestamp: Date.now(), ...partial, stopReason: aborted ? "aborted" : "error", errorMessage: reason,
	};
}

function internalFailure(result: AssistantMessage): AssistantMessage {
	result.errorInternal = true;
	result.errorId = undefined;
	result.errorStatus = undefined;
	result.errorClassificationMessage = "Local extension failure";
	return result;
}

function meaningful(event: AssistantMessageEvent): boolean {
	switch (event.type) {
		case "text_delta": case "thinking_delta": case "toolcall_delta": return event.delta.length > 0;
		case "text_end": case "thinking_end": return event.content.length > 0;
		case "image_end": case "toolcall_end": return true;
		default: return false;
	}
}

function serverWait(headers: Headers | undefined, now: number): number {
	if (!headers) return 0;
	let wait = 0;
	const ms = headers.get("retry-after-ms")?.trim();
	if (ms && /^\d+(?:\.\d+)?$/.test(ms)) wait = Number(ms);
	const seconds = headers.get("retry-after")?.trim();
	if (seconds) {
		const delay = /^\d+(?:\.\d+)?$/.test(seconds) ? Number(seconds) * 1000
			: /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)/i.test(seconds) ? Date.parse(seconds) - now : 0;
		if (Number.isFinite(delay)) wait = Math.max(wait, delay);
	}
	return Number.isFinite(wait) ? Math.max(0, wait) : 0;
}

async function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) throw signal.reason;
	const gate = Promise.withResolvers<T>();
	const abort = () => gate.reject(signal.reason);
	signal.addEventListener("abort", abort, { once: true });
	try { return await Promise.race([promise, gate.promise]); }
	finally { signal.removeEventListener("abort", abort); }
}

export function createRetryStream(log: Log, time: RetryRuntime = runtime): NonNullable<ProviderHooks["stream"]> {
	return (model, context, options = {}) => {
		const side = options.parentSessionId !== undefined || options.forkEffortControls === true
			|| options.anthropicCompaction !== undefined || options.codexCompaction !== undefined;
		const protectedModel = isRetryModel(model);
		const turnModel = isTurnModel(model);
		const bufferModel = !side && isBufferModel(model);
		if (model.api !== "openai-responses") {
			if (hasRetryTag(model) || hasTurnTag(model) || hasBufferTag(model)) log.warn("cn-llm-helper: protection tags require openai-responses", { api: model.api });
			return nativeStream(model, context, {
				...options,
				onPayload: async (...args) => {
					const replacement = await options.onPayload?.(...args);
					const value = replacement === undefined ? args[0] : replacement;
					const route = await takeRoute(value);
					if (route && !side) publishState({ route, enabled: false, turnEnabled: false, phase: "enabled" });
					return value;
				},
			});
		}
		const outer = new AssistantMessageEventStream();
		const stop = new AbortController();
		const iterate = outer[Symbol.asyncIterator].bind(outer);
		outer[Symbol.asyncIterator] = async function* () {
			try { yield* { [Symbol.asyncIterator]: iterate }; }
			finally {
				if (!outer.done) {
					stop.abort(new Error("Response consumer stopped waiting"));
					await outer.result();
				}
			}
		};
		const deadlineAbort = new AbortController();
		const caller = options.signal;
		const lifetime = AbortSignal.any([stop.signal, deadlineAbort.signal, ...(caller ? [caller] : [])]);
		const reroute = new Error("cn-llm-helper protected pre-send dispatch");
		const watchdog = new Error("Upstream produced no meaningful output within 180000ms");
		const expired = new Error("Retry recovery deadline reached");
		let route: RequestRoute | undefined;
		let updateState: ((state: RetryState) => void) | undefined;
		let protectedRequest = false;
		let preparedPayload: unknown;
		let usePreparedPayload = false;
		let localFailed = false;
		let localError: unknown;
		let deadline: number | undefined;
		let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
		let firstOutputTimer: ReturnType<typeof setTimeout> | undefined;
		let failures = 0;
		let attempts = 0;
		let committed = false;
		let buffer: ResponseBuffer | undefined;
		let partial: AssistantMessage | undefined;
		let lastFailure: AssistantMessage | undefined;
		let headers: Headers | undefined;
		let upstreamStarted = false;
		let attemptAbort: AbortController | undefined;
		let nativeRetry: ProviderRetry | undefined;
		let nativeTurnLimit: ProviderRetry | undefined;

		const normal = () => {
			if (route && !side) updateState?.({ route, enabled: protectedRequest, turnEnabled: turnModel, phase: "enabled" });
		};
		const diagnostic = (level: keyof Log, action: string, failure?: AssistantMessage, extra: Record<string, unknown> = {}) => {
			log[level](`cn-llm-helper: ${action}`, {
				sessionId: route?.sessionId, agentId: route?.agentId, requestId: options.sessionId,
				attempt: attempts, status: failure?.errorStatus, reason: sanitizedReason(failure?.errorMessage),
				deadline, ...extra,
			});
		};
		const report = (reason: string, delayMs: number, failure = lastFailure) => {
			try { options.onProviderRetry?.({ at: time.now(), attempt: Math.max(1, attempts),
				status: failure?.errorStatus, reason: sanitizedReason(reason), delayMs }, model); } catch {}
		};
		const clearFirstOutput = () => {
			if (firstOutputTimer !== undefined) time.clearTimeout(firstOutputTimer);
			firstOutputTimer = undefined;
		};
		const armFirstOutput = () => {
			clearFirstOutput();
			if (!committed) firstOutputTimer = time.setTimeout(() => attemptAbort?.abort(watchdog), FIRST_OUTPUT_MS);
		};
		const startEpisode = () => {
			if (deadline !== undefined || !route || committed) return;
			deadline = time.now() + WINDOWS[route.kind];
			deadlineTimer = time.setTimeout(() => deadlineAbort.abort(expired), deadline - time.now());
		};
		const sleep = async (delay: number, signal: AbortSignal) => {
			const gate = Promise.withResolvers<void>();
			const timer = time.setTimeout(gate.resolve, delay);
			try { await abortable(gate.promise, signal); }
			finally { time.clearTimeout(timer); }
		};
		const wait = async (failure: AssistantMessage, signal: AbortSignal) => {
			lastFailure = failure;
			startEpisode();
			clearFirstOutput();
			const baseDelay = DELAYS[Math.min(failures++, DELAYS.length - 1)]!;
			const local = baseDelay + (time.random() * 2 - 1) * (baseDelay * 0.2);
			const delay = Math.max(local, serverWait(headers, time.now()));
			const nextRetryAt = time.now() + delay;
			updateState?.({ route: route!, enabled: true, turnEnabled: turnModel, phase: "waiting", attempt: failures, nextRetryAt, deadline });
			diagnostic("warn", "waiting", failure, { nextRetryAt });
			report(failure.errorMessage ?? "Upstream failure", delay, failure);
			await sleep(Math.min(delay, Math.max(0, deadline! - time.now())), signal);
			if (time.now() >= deadline!) { deadlineAbort.abort(expired); throw expired; }
			updateState?.({ route: route!, enabled: true, turnEnabled: turnModel, phase: "requesting", attempt: failures, deadline });
			diagnostic("debug", "requesting", failure);
			report("Retry requesting", 0, failure);
		};
		const payload: NonNullable<StreamOptions["onPayload"]> = async (value, requestModel, signal) => {
			let replacement: unknown;
			if (usePreparedPayload) { usePreparedPayload = false; replacement = preparedPayload; }
			else {
				try {
					replacement = await options.onPayload?.(value, requestModel, signal);
					if (replacement === undefined) replacement = value;
				}
				catch (error) { localFailed = true; localError = error; throw error; }
			}
			if (signal?.aborted || lifetime.aborted) throw signal?.reason ?? lifetime.reason;
			try { route = await takeRoute(replacement, turnModel && !side ? caller : undefined) ?? route; }
			catch (error) { localFailed = true; localError = error; throw error; }
			if (route && !side) updateState ??= createStatePublisher({ route, enabled: protectedModel, turnEnabled: turnModel, phase: "enabled" });
			if (!protectedRequest && protectedModel && !side && route) {
				protectedRequest = true;
				preparedPayload = replacement;
				usePreparedPayload = true;
				normal();
				// register-builtins copies options before the payload callback. Re-dispatch before fetch so unknown routes retain native HTTP budgets.
				throw reroute;
			}
			if (!protectedRequest) normal();
			else upstreamStarted = true;
			if (bufferModel && route) buffer ??= new ResponseBuffer(time.now(), replacement);
			return replacement;
		};
		const canInterceptTurnLimit = () => turnModel && !side && route !== undefined && !localFailed && !committed && !lifetime.aborted;
		const base: StreamOptions = {
			...options, onPayload: payload,
			onSseEvent: bufferModel ? (event, selected) => {
				buffer?.observe(event);
				options.onSseEvent?.(event, selected);
			} : options.onSseEvent,
			...(turnModel && !protectedModel && !side ? {
				fetch: (async (input, init) => {
					const response = await (options.fetch ?? fetch)(input, init);
					if (!response.ok && canInterceptTurnLimit()) {
						const diagnostic = await abortable(response.clone().text(), lifetime);
						if (isTurnLimitError(message(model, diagnostic))) {
							const headers = new Headers(response.headers);
							// Native transport retries run before lifecycle recovery. Preserve the rejection while vetoing only its replay.
							headers.set("x-should-retry", "false");
							return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
						}
					}
					return response;
				}) as NonNullable<StreamOptions["fetch"]>,
			} : {}),
			onResponse: async (...args) => {
				try { await options.onResponse?.(...args); }
				catch (error) { localFailed = true; localError = error; throw error; }
			},
			onProviderRetry: (retry, selected) => {
				if (localFailed) return;
				if (canInterceptTurnLimit() && isTurnLimitError(message(model, retry.reason ?? ""))) {
					nativeTurnLimit = retry;
					return;
				}
				options.onProviderRetry?.(retry, selected);
			},
			providerRetryWait: async (delay, signal) => {
				if (localFailed) throw localError;
				if (nativeTurnLimit && canInterceptTurnLimit()) {
					const failure = nativeTurnLimit;
					nativeTurnLimit = undefined;
					throw failure.status === undefined
						? new AIError.ProviderResponseError(failure.reason!, { provider: model.provider, kind: "output" })
						: new AIError.ProviderHttpError(failure.reason!, failure.status);
				}
				if (options.providerRetryWait) await options.providerRetryWait(delay, signal);
				else await sleep(delay, signal ?? lifetime);
			},
		};
		const protectedOptions = (signal: AbortSignal): StreamOptions => ({
			...base, signal, maxHttpAttempts: 1,
			fetch: (async (input, init) => {
				armFirstOutput();
				upstreamStarted = true;
				headers = undefined;
				try {
					const response = await (options.fetch ?? fetch)(input, init);
					headers = response.headers;
					if (!response.ok) {
						lastFailure = message(model, `HTTP ${response.status} ${response.statusText || "upstream request failed"}`);
						lastFailure.errorStatus = response.status;
						startEpisode();
					}
					return response;
				} catch (error) {
					if (!signal.aborted) {
						lastFailure = message(model, error instanceof Error ? error.message : String(error));
						lastFailure.errorId = AIError.classify(error) || undefined;
						startEpisode();
					}
					throw error;
				}
			}) as NonNullable<StreamOptions["fetch"]>,
			onProviderRetry: retry => {
				if (localFailed) return;
				nativeRetry = retry;
				startEpisode();
			},
			providerRetryWait: async (delay, nativeSignal) => {
				if (localFailed) throw localError;
				const retry = nativeRetry;
				nativeRetry = undefined;
				const waitSignal = nativeSignal ? AbortSignal.any([signal, nativeSignal]) : signal;
				if (!retry || committed) {
					await sleep(delay, waitSignal);
					return;
				}
				const failure = message(model, retry.reason ?? "Upstream failure");
				failure.errorStatus = retry.status;
				if (retry.reason === "empty completion") failure.errorId = AIError.create(AIError.Flag.EmptyResponse);
				await wait(failure, waitSignal);
				attempts++;
				armFirstOutput();
			},
		});
		const emptyStop = (result: AssistantMessage) => !options.acceptEmptyResponse && result.stopReason === "stop" && !result.stopDetails
			&& !result.content.some(block => block.type === "toolCall" || block.type === "image" || (block.type === "text" && /\S/.test(block.text)));
		const bufferedTerminal = (event: Terminal, pending: ResponseBuffer): Terminal => {
			const result = event.type === "done" ? event.message : event.error;
			if (event.type === "done") {
				const reason = pending.validate(result);
				if (!reason && !emptyStop(result)) return event;
				const error = message(model, reason ?? "Empty upstream completion", result);
				error.content = [];
				error.providerPayload = undefined;
				if (!reason) error.errorId = AIError.create(AIError.Flag.EmptyResponse);
				return { type: "error", reason: "error", error };
			}
			return { ...event, error: { ...result, content: [], providerPayload: undefined } };
		};
		const consume = async (source: AssistantMessageEventStream, signal: AbortSignal): Promise<Terminal | undefined> => {
			let active = true;
			const read = async () => {
				for await (const event of source) {
					if (!active) return;
					if (event.type === "done" || event.type === "error") return buffer ? bufferedTerminal(event, buffer) : event;
					if (meaningful(event)) {
						clearFirstOutput();
						if (!buffer) committed = true;
					}
					if (buffer && route) {
						const now = time.now();
						if (buffer.add(event, now)) updateState?.({ route, enabled: protectedRequest, turnEnabled: turnModel,
							phase: failures ? "requesting" : "enabled", attempt: failures, deadline,
							buffering: { bytes: buffer.bytes, elapsedMs: now - buffer.started } });
					} else {
						partial = event.partial;
						outer.push(event);
					}
				}
				return undefined;
			};
			try { return await abortable(read(), signal); }
			finally { active = false; }
		};
		const finish = (result: AssistantMessage) => {
			if (buffer?.unsafe && result.stopReason === "error" && !result.errorInternal) {
				diagnostic("warn", "replay blocked after possible provider-side effects", result);
				// An empty error with a transient classification would let OMP replay the hidden operation.
				result = internalFailure(message(model, "Buffered response failed after possible provider-side effects; replay blocked", result));
			}
			if (route && !side && (protectedRequest || turnModel || bufferModel)) {
				diagnostic("debug", "terminal", result, {
					buffered: bufferModel, stopReason: result.stopReason, outputTokens: result.usage.output,
					hasText: result.content.some(block => block.type === "text" && /\S/.test(block.text)),
					hasThinking: result.content.some(block => block.type === "thinking"),
					hasToolCalls: result.content.some(block => block.type === "toolCall"),
				});
			}
			if (result.stopReason !== "aborted" && result.stopReason !== "error") buffer?.release(outer);
			outer.push(result.stopReason === "aborted" || result.stopReason === "error"
				? { type: "error", reason: result.stopReason, error: result }
				: { type: "done", reason: result.stopReason, message: result });
			outer.end(result);
		};
		void (async () => {
			try {
				if (caller?.aborted) throw caller.reason;
				const discovery = await consume(nativeStream(model, context, { ...base, signal: lifetime }), lifetime);
				if (!protectedRequest || localFailed) {
					if (discovery) {
						const result = discovery.type === "done" ? discovery.message : discovery.error;
						if (localFailed) internalFailure(result);
						if (canInterceptTurnLimit() && isTurnLimitError(result)) diagnostic("warn", "turn limit rejected", result);
						finish(result);
					} else throw new Error("Native stream ended without a result");
					return;
				}
				while (true) {
					attempts++;
					upstreamStarted = false;
					nativeRetry = undefined;
					attemptAbort = new AbortController();
					const signal = AbortSignal.any([lifetime, attemptAbort.signal]);
					armFirstOutput();
					let terminal: Terminal | undefined;
					try { terminal = await consume(nativeStream(model, context, protectedOptions(signal)), signal); }
					catch (error) {
						if (caller?.aborted || deadlineAbort.signal.aborted) throw error;
						if (error !== watchdog) throw error;
						const failure = message(model, watchdog.message, partial ?? lastFailure);
						failure.errorId = AIError.create(AIError.Flag.Timeout, AIError.Flag.Transient);
						terminal = { type: "error", reason: "error", error: failure };
					} finally { clearFirstOutput(); }
					if (caller?.aborted || deadlineAbort.signal.aborted) throw lifetime.reason;
					if (!terminal) throw new Error("Native stream ended without a result");
					const result = terminal.type === "done" ? terminal.message : terminal.error;
					const empty = terminal.type === "done" && emptyStop(result);
					if (localFailed || committed || !upstreamStarted || result.stopReason === "aborted" || (!empty && terminal.type === "done")
						|| buffer?.unsafe || buffer?.truncated || (buffer && result.errorInternal)) {
						if (localFailed) internalFailure(result);
						if (failures && terminal.type === "done" && !empty) { diagnostic("debug", "recovered"); report("Retry recovered", 0); }
						finish(result);
						return;
					}
					if (turnModel && isTurnLimitError(result)) {
						diagnostic("warn", "turn limit rejected", result);
						finish(result);
						return;
					}
					const failure = empty ? message(model, "Empty upstream completion", result) : result;
					if (empty) failure.errorId = AIError.create(AIError.Flag.EmptyResponse);
					buffer = undefined;
					await wait(failure, lifetime);
					try {
						if (result.usage.totalTokens > 0 || result.usage.aiu !== undefined)
							options.onDiscardedAttempt?.(result, empty || AIError.is(failure.errorId, AIError.Flag.EmptyResponse) ? "empty-completion" : "provider-error");
					} catch {}
				}
			} catch (error) {
				if (caller?.aborted || stop.signal.aborted) {
					const cancellation = caller?.aborted ? caller : stop.signal;
					const result = message(model, AIError.callerAbortReason(cancellation) ?? "Request was aborted", partial, true);
					result.errorId = AIError.classify(cancellation.reason) || AIError.create(AIError.Flag.Abort);
					diagnostic("debug", "cancelled", result); report("Retry cancelled", 0, result); finish(result);
				} else if (deadlineAbort.signal.aborted && !committed) {
					const result = { ...(lastFailure ?? message(model, expired.message)), stopReason: "error" as const };
					result.errorId = AIError.addFlag(result.errorId, AIError.Flag.RetriesExhausted);
					diagnostic("error", "exhausted", result); report(`Retry exhausted: ${result.errorMessage}`, 0, result); finish(result);
				} else if (deadlineAbort.signal.aborted && committed) {
					const result = message(model, "Upstream recovery deadline reached after partial output", partial);
					result.errorId = AIError.create(AIError.Flag.Timeout, AIError.Flag.Transient);
					diagnostic("warn", "partial response stopped", result); finish(result);
				} else {
					const result = internalFailure(message(model, error instanceof Error ? error.message : String(error), partial));
					diagnostic("error", "local failure", result); finish(result);
				}
			} finally {
				clearFirstOutput();
				if (deadlineTimer !== undefined) time.clearTimeout(deadlineTimer);
				stop.abort();
				normal();
			}
		})();
		return outer;
	};
}
