export const PAYLOAD_ROUTE = "__cn_llm_helper_route";

export type RequestRoute = {
	sessionId: string;
	agentId: string;
	kind: "main" | "sub";
	compactionId?: string;
};

type ModelState = {
	route: RequestRoute;
	enabled: boolean;
	turnEnabled: boolean;
};

type SessionState = ModelState & {
	turns?: number;
	pendingRefresh?: boolean;
	compacting?: "snapcompact" | "soft" | false;
};

type RequestProgress = {
	phase: "enabled" | "waiting" | "requesting";
	attempt?: number;
	nextRetryAt?: number;
	deadline?: number;
	buffering?: { elapsedMs: number; bytes: number };
};

export type SessionUpdate =
	| { type: "session" | "fallback"; session: SessionState }
	| { type: "native"; route: RequestRoute }
	| { type: "shutdown"; sessionId: string };

type Entry = { session: SessionState; state: SessionState & RequestProgress; request?: RequestStatus };
const states = new Map<string, Entry>();
const listeners = new Set<() => void>();

function notify(): void {
	for (const listener of listeners) listener();
}

function replace(session: SessionState, request?: RequestStatus): void {
	states.set(session.route.sessionId, { session, state: { ...session, phase: "enabled" }, request });
	notify();
}

export function publishState(update: SessionUpdate): void {
	if (update.type === "shutdown") {
		if (states.delete(update.sessionId)) notify();
		return;
	}
	if (update.type === "native") {
		replace({ route: update.route, enabled: false, turnEnabled: false });
		return;
	}
	const { session } = update;
	const entry = states.get(session.route.sessionId);
	// A worker's turn_end can arrive after the next request has started on main.
	if (!entry || update.type === "fallback") return replace(session);
	entry.session = session;
	entry.state = { ...entry.state, ...session };
	notify();
}

export class RequestStatus {
	private sessionId?: string;

	start(route: RequestRoute, enabled: boolean, turnEnabled: boolean): void {
		// Payload preparation can repeat on retries, even after fallback retired this request.
		if (this.sessionId !== undefined) return;
		this.sessionId = route.sessionId;
		replace({ ...states.get(route.sessionId)?.session, route, enabled, turnEnabled }, this);
	}

	private get current(): Entry | undefined {
		const entry = this.sessionId === undefined ? undefined : states.get(this.sessionId);
		return entry?.request === this ? entry : undefined;
	}

	progress(progress: RequestProgress): void {
		const entry = this.current;
		if (!entry) return;
		entry.state = { ...entry.session, ...progress };
		notify();
	}

	finish(): void {
		const entry = this.current;
		if (!entry) return;
		entry.request = undefined;
		entry.state = { ...entry.session, phase: "enabled" };
		notify();
	}
}

export function subscribeState(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

export function getState(sessionId: string): Entry["state"] | undefined {
	return states.get(sessionId)?.state;
}
