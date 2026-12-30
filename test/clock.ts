import type { RetryRuntime } from "../src/retry";

type Timer = ReturnType<typeof setTimeout>;

export class Clock implements RetryRuntime {
	private time: number;
	private sequence = 0;
	private timers = new Map<Timer, { at: number; callback: () => void }>();
	readonly random: () => number;

	constructor(now = 0, random: () => number = () => 0.5) {
		this.time = now;
		this.random = random;
	}

	now = (): number => this.time;

	setTimeout = (callback: () => void, delayMs: number): Timer => {
		const id = ++this.sequence as unknown as Timer;
		this.timers.set(id, { at: this.time + Math.max(0, delayMs), callback });
		return id;
	};

	clearTimeout = (timer: Timer): void => {
		this.timers.delete(timer);
	};

	get pending(): number {
		return this.timers.size;
	}

	async flush(): Promise<void> {
		for (let i = 0; i < 80; i++) await Promise.resolve();
		const turn = Promise.withResolvers<void>();
		setImmediate(turn.resolve);
		await turn.promise;
		for (let i = 0; i < 80; i++) await Promise.resolve();
	}

	async advance(ms: number): Promise<void> {
		await this.flush();
		const end = this.time + ms;
		while (true) {
			let next: [Timer, { at: number; callback: () => void }] | undefined;
			for (const timer of this.timers) {
				if (timer[1].at <= end && (!next || timer[1].at < next[1].at)) next = timer;
			}
			if (!next) break;
			this.time = next[1].at;
			this.timers.delete(next[0]);
			next[1].callback();
			await this.flush();
		}
		this.time = end;
		await this.flush();
	}
}
