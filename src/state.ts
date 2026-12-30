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
};

const states = new Map<string, { state: RetryState }>();
const listeners = new Set<() => void>();

export function publishState(state: RetryState): void {
	const entry = states.get(state.route.sessionId);
	if (entry) entry.state = state;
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
