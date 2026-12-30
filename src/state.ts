export const PAYLOAD_ROUTE = "__cn_llm_helper_route";

export type RequestRoute = {
	sessionId: string;
	agentId: string;
	kind: "main" | "sub";
};

type ModelState = {
	route: RequestRoute;
	enabled: boolean;
	turnEnabled: boolean;
};

export type SessionState = ModelState & {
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

export type RequestPublisher = (progress?: RequestProgress) => void;
type Entry = { session: SessionState; state: SessionState & RequestProgress };
const states = new Map<string, Entry>();
const listeners = new Set<() => void>();

function notify(): void {
	for (const listener of listeners) listener();
}

function replace(session: SessionState): Entry {
	const entry: Entry = { session, state: { ...session, phase: "enabled" } };
	states.set(session.route.sessionId, entry);
	notify();
	return entry;
}

export function publishState(session: SessionState, resetRequest = false): void {
	const entry = states.get(session.route.sessionId);
	if (!entry || resetRequest) {
		replace(session);
		return;
	}
	entry.session = session;
	entry.state = { ...entry.state, ...session };
	notify();
}

export function createStatePublisher(model: ModelState): RequestPublisher {
	const id = model.route.sessionId;
	const entry = replace({ ...states.get(id)?.session, ...model });
	return progress => {
		// A newer request, fallback or shutdown retires the previous publisher.
		if (states.get(id) !== entry) return;
		entry.state = progress ? { ...entry.session, ...progress } : { ...entry.session, phase: "enabled" };
		notify();
	};
}

export function forgetState(sessionId: string): void {
	if (states.delete(sessionId)) notify();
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
