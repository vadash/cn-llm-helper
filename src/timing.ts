import { DELAYS, FIRST_OUTPUT_MS, WINDOWS } from "./protection";

export type Timer = NodeJS.Timeout;

export interface RetryRuntime {
	now(): number;
	random(): number;
	setTimeout(callback: () => void, delayMs: number): Timer;
	clearTimeout(timer: Timer): void;
}

export const runtime: RetryRuntime = {
	now: () => Date.now(),
	random: () => Math.random(),
	setTimeout: (callback, delay) => setTimeout(callback, delay),
	clearTimeout: timer => clearTimeout(timer),
};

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

export async function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) throw signal.reason;
	const gate = Promise.withResolvers<T>();
	const abort = () => gate.reject(signal.reason);
	signal.addEventListener("abort", abort, { once: true });
	try { return await Promise.race([promise, gate.promise]); }
	finally { signal.removeEventListener("abort", abort); }
}

export async function sleep(time: RetryRuntime, delay: number, signal: AbortSignal): Promise<void> {
	const gate = Promise.withResolvers<void>();
	const timer = time.setTimeout(gate.resolve, delay);
	try { await abortable(gate.promise, signal); }
	finally { time.clearTimeout(timer); }
}

export class RetryTiming {
	readonly signal: AbortSignal;
	readonly watchdog = new Error(`Upstream produced no meaningful output within ${FIRST_OUTPUT_MS}ms`);
	private readonly expiry = new AbortController();
	private deadlineTimer?: Timer;
	private firstOutputTimer?: Timer;
	private attempt?: AbortController;
	deadline?: number;
	failures = 0;

	constructor(private readonly time: RetryRuntime, private readonly kind: keyof typeof WINDOWS, lifetime: AbortSignal) {
		this.signal = AbortSignal.any([lifetime, this.expiry.signal]);
	}

	get expired(): boolean {
		return this.expiry.signal.aborted;
	}

	beginAttempt(): AbortSignal {
		this.attempt = new AbortController();
		this.awaitOutput();
		return AbortSignal.any([this.signal, this.attempt.signal]);
	}

	awaitOutput(): void {
		this.clearWatchdog();
		this.firstOutputTimer = this.time.setTimeout(() => this.attempt?.abort(this.watchdog), FIRST_OUTPUT_MS);
	}

	clearWatchdog(): void {
		if (this.firstOutputTimer === undefined) return;
		this.time.clearTimeout(this.firstOutputTimer);
		this.firstOutputTimer = undefined;
	}

	endAttempt(): void {
		this.clearWatchdog();
		this.attempt = undefined;
	}

	private expire = () => this.expiry.abort(new Error("Retry recovery deadline reached"));

	// The initial wait for output precedes the fixed recovery window.
	failed(): number {
		if (this.deadline === undefined) {
			this.deadline = this.time.now() + WINDOWS[this.kind];
			this.deadlineTimer = this.time.setTimeout(this.expire, this.deadline - this.time.now());
		}
		return this.deadline;
	}

	async wait(headers: Headers | undefined, signal: AbortSignal, onWait: (delay: number, nextRetryAt: number) => void): Promise<void> {
		const deadline = this.failed();
		this.clearWatchdog();
		const base = DELAYS[Math.min(this.failures++, DELAYS.length - 1)]!;
		const local = base + (this.time.random() * 2 - 1) * (base * 0.2);
		const delay = Math.max(local, serverWait(headers, this.time.now()));
		onWait(delay, this.time.now() + delay);
		await sleep(this.time, Math.min(delay, Math.max(0, deadline - this.time.now())), signal);
		if (this.time.now() >= deadline) {
			this.expire();
			throw this.expiry.signal.reason;
		}
		// Native retries resume the same stream. Outer retries start a new attempt.
		if (this.attempt) this.awaitOutput();
	}

	close(): void {
		this.endAttempt();
		if (this.deadlineTimer !== undefined) this.time.clearTimeout(this.deadlineTimer);
	}
}
