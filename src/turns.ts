import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { assistantTurnProducedOutput } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";

export type CompactMethod = "snapcompact" | "soft";
export type RetainedHistory = {
	turns: number;
	method: CompactMethod;
	responseId: string | undefined;
	compactionId: string | undefined;
};

export function successful(message: AgentMessage): message is AssistantMessage {
	return message.role === "assistant" && assistantTurnProducedOutput(message);
}

export function retainedHistory(branch: readonly SessionEntry[]): RetainedHistory {
	let reset = -1;
	let compaction = -1;
	let method: CompactMethod = "snapcompact";
	for (let index = 0; index < branch.length; index++) {
		const entry = branch[index]!;
		if (entry.type === "reset_boundary") reset = index;
		if (entry.type !== "compaction") continue;
		compaction = index;
		if (entry.method === "snapcompact") method = "soft";
		else if (entry.method === "soft") method = "snapcompact";
	}
	let start = reset + 1;
	if (compaction > reset) {
		const entry = branch[compaction]!;
		const kept = entry.type === "compaction"
			? branch.findIndex(candidate => candidate.id === entry.firstKeptEntryId) : -1;
		// A recorded compaction supersedes earlier reset boundaries and can retain pre-record entries.
		start = kept >= 0 && kept < compaction ? kept : compaction + 1;
	}
	let turns = 0;
	let responseId: string | undefined;
	for (let index = start; index < branch.length; index++) {
		const entry = branch[index]!;
		if (entry.type !== "message" || !successful(entry.message)) continue;
		turns++;
		responseId = entry.id;
	}
	return { turns, method, responseId, compactionId: compaction > reset ? branch[compaction]!.id : undefined };
}
