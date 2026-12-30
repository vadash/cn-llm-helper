export const PAYLOAD_ROUTE = "__cn_llm_helper_route";

export type RequestRoute = {
	sessionId: string;
	agentId: string;
	kind: "main" | "sub";
};

export type RetryState = {
	route: RequestRoute;
	enabled: boolean;
	phase: "enabled" | "waiting" | "requesting";
	attempt?: number;
	nextRetryAt?: number;
	deadline?: number;
	buffering?: { elapsedMs: number; bytes: number };
	turnEnabled?: boolean;
	turns?: number;
	pendingRefresh?: boolean;
	compacting?: "snapcompact" | "soft" | false;
};

const states = new Map<string, { state: RetryState }>();
const listeners = new Set<() => void>();

export function publishState(state: RetryState): void {
	const entry = states.get(state.route.sessionId);
	if (entry) entry.state = { ...state,
		turnEnabled: state.turnEnabled ?? entry.state.turnEnabled,
		turns: state.turns ?? entry.state.turns,
		pendingRefresh: state.pendingRefresh ?? entry.state.pendingRefresh,
		compacting: state.compacting ?? entry.state.compacting,
	};
	else states.set(state.route.sessionId, { state });
	for (const listener of listeners) listener();
}

export function createStatePublisher(initial: RetryState): (state: RetryState) => void {
	publishState(initial);
	const entry = states.get(initial.route.sessionId)!;
	return state => {
		if (states.get(initial.route.sessionId) === entry) publishState(state);
	};
}

export function forgetState(sessionId: string): void {
	if (states.delete(sessionId)) for (const listener of listeners) listener();
}

export function subscribeState(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

export function getState(sessionId: string): RetryState | undefined {
	return states.get(sessionId)?.state;
}
