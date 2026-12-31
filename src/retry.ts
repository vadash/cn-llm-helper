import { createHash } from "node:crypto";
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
import { createCodexHeaders } from "./codex";
import { emptyStop, hasBufferTag, hasRetryTag, hasTurnTag, internalFailure, isBufferModel, isRetryModel, isTurnLimitError, isTurnModel, sanitizedReason } from "./protection";
import { PAYLOAD_ROUTE, publishState, type RequestRoute, RequestStatus } from "./state";
import { abortable, type RetryRuntime, RetryTiming, runtime, sleep } from "./timing";

type Log = Pick<ExtensionAPI["logger"], "debug" | "warn" | "error">;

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

function compactedOptions(model: Model, options: StreamOptions, route: RequestRoute): StreamOptions {
	const bytes = createHash("sha1").update(Buffer.from("6ba7b8119dad11d180b400c04fd430c8", "hex"))
		.update(`cn-llm-helper:${route.sessionId}:${options.sessionId}:${route.compactionId}`).digest();
	bytes[6] = (bytes[6]! & 0x0f) | 0x50;
	bytes[8] = (bytes[8]! & 0x3f) | 0x80;
	const hex = bytes.toString("hex", 0, 16);
	const sessionId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
	const headers = new Headers(model.headers);
	for (const [name, value] of Object.entries(options.headers ?? {})) headers.set(name, value);
	for (const name of ["session-id", "thread-id", "x-client-request-id"]) {
		if (headers.has(name)) headers.set(name, sessionId);
	}
	if (headers.has("x-codex-window-id")) headers.set("x-codex-window-id", `${sessionId}:0`);
	const rawMetadata = headers.get("x-codex-turn-metadata");
	if (rawMetadata) {
		let metadata: unknown;
		try { metadata = JSON.parse(rawMetadata); } catch {}
		if (metadata && typeof metadata === "object" && !Array.isArray(metadata)) {
			headers.set("x-codex-turn-metadata", JSON.stringify({ ...metadata,
				session_id: sessionId, thread_id: sessionId, window_id: `${sessionId}:0` }));
		}
	}
	return { ...options, sessionId, promptCacheKey: sessionId, headers: Object.fromEntries(headers) };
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

function meaningful(event: AssistantMessageEvent): boolean {
	switch (event.type) {
		case "text_delta": case "thinking_delta": case "toolcall_delta": return event.delta.length > 0;
		case "text_end": case "thinking_end": return event.content.length > 0;
		case "image_end": case "toolcall_end": return true;
		default: return false;
	}
}

export function createRetryStream(log: Log, time: RetryRuntime = runtime, codexVersion?: () => Promise<string>): NonNullable<ProviderHooks["stream"]> {
	const codexHeaders = createCodexHeaders(log, codexVersion, time);
	return (model, context, options = {}) => {
		const pendingCodexHeaders = options.signal?.aborted ? undefined : codexHeaders(model, options);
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
					if (route && !side) publishState({ type: "native", route });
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
		const caller = options.signal;
		const lifetime = caller ? AbortSignal.any([stop.signal, caller]) : stop.signal;
		const reroute = new Error("cn-llm-helper protected pre-send dispatch");
		let route: RequestRoute | undefined;
		let identityApplied = false;
		let redispatch = false;
		const status = new RequestStatus();
		let recovery: RetryTiming | undefined;
		let preparedPayload: unknown;
		let usePreparedPayload = false;
		let localFailed = false;
		let localError: unknown;
		let attempts = 0;
		let committed = false;
		let buffer: ResponseBuffer | undefined;
		let partial: AssistantMessage | undefined;
		let lastFailure: AssistantMessage | undefined;
		let headers: Headers | undefined;
		let upstreamStarted = false;
		let nativeRetry: ProviderRetry | undefined;
		let nativeTurnLimit: ProviderRetry | undefined;

		const diagnostic = (level: keyof Log, action: string, failure?: AssistantMessage, extra: Record<string, unknown> = {}) => {
			log[level](`cn-llm-helper: ${action}`, {
				sessionId: route?.sessionId, agentId: route?.agentId, requestId: options.sessionId,
				attempt: attempts, status: failure?.errorStatus, reason: sanitizedReason(failure?.errorMessage),
				deadline: recovery?.deadline, ...extra,
			});
		};
		const report = (reason: string, delayMs: number, failure = lastFailure) => {
			try { options.onProviderRetry?.({ at: time.now(), attempt: Math.max(1, attempts),
				status: failure?.errorStatus, reason: sanitizedReason(reason), delayMs }, model); } catch {}
		};
		const wait = async (timing: RetryTiming, failure: AssistantMessage, signal: AbortSignal) => {
			lastFailure = failure;
			await timing.wait(headers, signal, (delay, nextRetryAt) => {
				status.progress({ phase: "waiting", attempt: timing.failures, nextRetryAt, deadline: timing.deadline });
				diagnostic("warn", "waiting", failure, { nextRetryAt });
				report(failure.errorMessage ?? "Upstream failure", delay, failure);
			});
			status.progress({ phase: "requesting", attempt: timing.failures, deadline: timing.deadline });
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
			const active = recovery?.signal ?? lifetime;
			if (signal?.aborted || active.aborted) throw signal?.reason ?? active.reason;
			try { route = await takeRoute(replacement, turnModel && !side ? caller : undefined) ?? route; }
			catch (error) { localFailed = true; localError = error; throw error; }
			if (route && !side) status.start(route, protectedModel, turnModel);
			let changedIdentity = false;
			if (!identityApplied && turnModel && !side && route?.compactionId && options.sessionId) {
				options = compactedOptions(model, options, route);
				Object.assign(base, { sessionId: options.sessionId, promptCacheKey: options.promptCacheKey, headers: options.headers });
				identityApplied = true;
				changedIdentity = true;
			}
			if (!recovery && protectedModel && !side && route) {
				recovery = new RetryTiming(time, route.kind, lifetime);
				if (!changedIdentity) {
					preparedPayload = replacement;
					usePreparedPayload = true;
				}
				redispatch = true;
			}
			if (changedIdentity || redispatch) {
				// register-builtins copies options before the payload callback. Re-dispatch before fetch so unknown routes retain native HTTP budgets.
				redispatch = true;
				throw reroute;
			}
			if (recovery) upstreamStarted = true;
			if (bufferModel && route) buffer ??= new ResponseBuffer(time.now(), replacement);
			return replacement;
		};
		const canInterceptTurnLimit = () => turnModel && !side && route !== undefined && !localFailed && !committed && !(recovery?.signal ?? lifetime).aborted;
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
						if (isTurnLimitError(diagnostic)) {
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
				if (retry.reason && canInterceptTurnLimit() && isTurnLimitError(retry.reason)) {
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
				else await sleep(time, delay, signal ?? lifetime);
			},
		};
		const protectedOptions = (timing: RetryTiming, signal: AbortSignal): StreamOptions => ({
			...base, signal, maxHttpAttempts: 1,
			fetch: (async (input, init) => {
				if (!committed) timing.awaitOutput();
				upstreamStarted = true;
				headers = undefined;
				try {
					const response = await (options.fetch ?? fetch)(input, init);
					headers = response.headers;
					if (!response.ok) {
						lastFailure = message(model, `HTTP ${response.status} ${response.statusText || "upstream request failed"}`);
						lastFailure.errorStatus = response.status;
						if (!committed) timing.failed();
					}
					return response;
				} catch (error) {
					if (!signal.aborted) {
						lastFailure = message(model, error instanceof Error ? error.message : String(error));
						lastFailure.errorId = AIError.classify(error) || undefined;
						if (!committed) timing.failed();
					}
					throw error;
				}
			}) as NonNullable<StreamOptions["fetch"]>,
			onProviderRetry: retry => {
				if (localFailed) return;
				nativeRetry = retry;
				if (!committed) timing.failed();
			},
			providerRetryWait: async (delay, nativeSignal) => {
				if (localFailed) throw localError;
				const retry = nativeRetry;
				nativeRetry = undefined;
				const waitSignal = nativeSignal ? AbortSignal.any([signal, nativeSignal]) : signal;
				if (!retry || committed) {
					await sleep(time, delay, waitSignal);
					return;
				}
				const failure = message(model, retry.reason ?? "Upstream failure");
				failure.errorStatus = retry.status;
				if (retry.reason === "empty completion") failure.errorId = AIError.create(AIError.Flag.EmptyResponse);
				await wait(timing, failure, waitSignal);
				attempts++;
			},
		});
		const consume = async (source: AssistantMessageEventStream, signal: AbortSignal): Promise<AssistantMessage | undefined> => {
			let active = true;
			const read = async () => {
				for await (const event of source) {
					if (!active) return;
					if (event.type === "done") return event.message;
					if (event.type === "error") return event.error;
					if (meaningful(event)) {
						recovery?.clearWatchdog();
						if (!buffer) committed = true;
					}
					if (buffer && route) {
						const now = time.now();
						if (buffer.add(event, now)) status.progress({
							phase: recovery?.failures ? "requesting" : "enabled", attempt: recovery?.failures ?? 0, deadline: recovery?.deadline,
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
		const settle = (result: AssistantMessage, allowRetry = false): AssistantMessage | undefined => {
			const delivery = buffer?.settle(result, outer, options.acceptEmptyResponse, diagnostic);
			buffer = undefined;
			if (delivery) result = delivery.result;
			if (canInterceptTurnLimit() && isTurnLimitError(result)) {
				diagnostic("warn", "turn limit rejected", result);
			} else if (allowRetry && !localFailed && !committed && upstreamStarted) {
				if (delivery ? delivery.retryable : result.stopReason === "error") return result;
				if (!delivery && emptyStop(result, options.acceptEmptyResponse)) {
					const failure = message(model, "Empty upstream completion", result);
					failure.errorId = AIError.create(AIError.Flag.EmptyResponse);
					return failure;
				}
			}
			if (recovery?.failures && result.stopReason !== "error" && result.stopReason !== "aborted") {
				diagnostic("debug", "recovered"); report("Retry recovered", 0);
			}
			if (route && !side && (recovery || turnModel || bufferModel)) {
				diagnostic("debug", "terminal", result, {
					buffered: bufferModel, stopReason: result.stopReason, outputTokens: result.usage.output,
					hasText: result.content.some(block => block.type === "text" && /\S/.test(block.text)),
					hasThinking: result.content.some(block => block.type === "thinking"),
					hasToolCalls: result.content.some(block => block.type === "toolCall"),
				});
			}
			outer.push(result.stopReason === "aborted" || result.stopReason === "error"
				? { type: "error", reason: result.stopReason, error: result }
				: { type: "done", reason: result.stopReason, message: result });
			outer.end(result);
		};
		void (async () => {
			try {
				if (caller?.aborted) throw caller.reason;
				if (pendingCodexHeaders) {
					const headers = await abortable(pendingCodexHeaders, lifetime);
					options = { ...options, headers };
					base.headers = headers;
				}
				let discovery = await consume(nativeStream(model, context, { ...base, signal: lifetime }), lifetime);
				if (redispatch && !localFailed) {
					redispatch = false;
					if (!recovery) discovery = await consume(nativeStream(model, context, { ...base, signal: lifetime }), lifetime);
				}
				if (!recovery || localFailed) {
					if (!discovery) throw new Error("Native stream ended without a result");
					settle(localFailed ? internalFailure(discovery) : discovery);
					return;
				}
				while (true) {
					attempts++;
					upstreamStarted = false;
					nativeRetry = undefined;
					const signal = recovery.beginAttempt();
					let result: AssistantMessage | undefined;
					try { result = await consume(nativeStream(model, context, protectedOptions(recovery, signal)), signal); }
					catch (error) {
						if (recovery.signal.aborted || error !== recovery.watchdog) throw error;
						result = message(model, recovery.watchdog.message, partial ?? lastFailure);
						result.errorId = AIError.create(AIError.Flag.Timeout, AIError.Flag.Transient);
					} finally { recovery.endAttempt(); }
					recovery.signal.throwIfAborted();
					if (!result) throw new Error("Native stream ended without a result");
					const failure = settle(localFailed ? internalFailure(result) : result, true);
					if (!failure) return;
					if (bufferModel) result = failure;
					await wait(recovery, failure, recovery.signal);
					try {
						if (result.usage.totalTokens > 0 || result.usage.aiu !== undefined)
							options.onDiscardedAttempt?.(result, AIError.is(failure.errorId, AIError.Flag.EmptyResponse) ? "empty-completion" : "provider-error");
					} catch {}
				}
			} catch (error) {
				if (caller?.aborted || stop.signal.aborted) {
					const cancellation = caller?.aborted ? caller : stop.signal;
					const result = message(model, AIError.callerAbortReason(cancellation) ?? "Request was aborted", partial, true);
					result.errorId = AIError.classify(cancellation.reason) || AIError.create(AIError.Flag.Abort);
					diagnostic("debug", "cancelled", result); report("Retry cancelled", 0, result); settle(result);
				} else if (recovery?.expired && !committed) {
					const result = { ...(lastFailure ?? message(model, recovery.signal.reason.message)), stopReason: "error" as const };
					result.errorId = AIError.addFlag(result.errorId, AIError.Flag.RetriesExhausted);
					diagnostic("error", "exhausted", result); report(`Retry exhausted: ${result.errorMessage}`, 0, result); settle(result);
				} else if (recovery?.expired) {
					const result = message(model, "Upstream recovery deadline reached after partial output", partial);
					result.errorId = AIError.create(AIError.Flag.Timeout, AIError.Flag.Transient);
					diagnostic("warn", "partial response stopped", result); settle(result);
				} else {
					const result = internalFailure(message(model, error instanceof Error ? error.message : String(error), partial));
					diagnostic("error", "local failure", result); settle(result);
				}
			} finally {
				recovery?.close();
				stop.abort();
				status.finish();
			}
		})();
		return outer;
	};
}
