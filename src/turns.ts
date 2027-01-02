import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { assistantTurnProducedOutput } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { CompactionEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { EMERGENCY_LIMIT, TURN_THRESHOLD } from "./protection";

export function successful(message: AgentMessage): message is AssistantMessage {
	return message.role === "assistant" && assistantTurnProducedOutput(message);
}

export class RetainedHistory {
	readonly turns: number = 0;
	providerEpoch?: string;
	pendingRefresh = false;
	private blocked = false;
	private readonly responseId?: string;
	private compactionId?: string;
	private emergencies = 0;

	constructor(branch: readonly SessionEntry[]) {
		let reset = -1;
		let compaction = -1;
		for (let index = 0; index < branch.length; index++) {
			const entry = branch[index]!;
			if (entry.type === "reset_boundary") {
				reset = index;
				this.providerEpoch = undefined;
			}
			if (entry.type !== "compaction") continue;
			compaction = index;
			if (entry.method === "soft") this.providerEpoch = entry.id;
		}
		let start = reset + 1;
		if (compaction > reset) {
			const entry = branch[compaction]!;
			this.compactionId = entry.id;
			const kept = entry.type === "compaction"
				? branch.findIndex(candidate => candidate.id === entry.firstKeptEntryId) : -1;
			// A recorded compaction supersedes earlier reset boundaries and can retain pre-record entries.
			start = kept >= 0 && kept < compaction ? kept : compaction + 1;
		}
		for (let index = start; index < branch.length; index++) {
			const entry = branch[index]!;
			if (entry.type !== "message" || !successful(entry.message)) continue;
			this.turns++;
			this.responseId = entry.id;
		}
	}

	compacted(entry?: CompactionEntry): boolean {
		if (entry) {
			if (entry.id === this.compactionId) return false;
			this.compactionId = entry.id;
			if (entry.method === "soft") this.providerEpoch = entry.id;
		}
		this.pendingRefresh = true;
		this.blocked = false;
		return true;
	}

	afterResponse(branch: readonly SessionEntry[]): RetainedHistory | undefined {
		const next = new RetainedHistory(branch);
		// A duplicate turn_end must not clear pending refresh or renew emergency recovery.
		if (next.responseId && next.responseId !== this.responseId) return next;
	}

	beginCompaction(trigger: "threshold" | "emergency"): boolean {
		if (this.blocked) return false;
		if (trigger === "emergency") {
			if (this.emergencies >= EMERGENCY_LIMIT) return false;
			this.emergencies++;
		} else if (this.pendingRefresh || this.turns < TURN_THRESHOLD) return false;
		return true;
	}

	failed(): void {
		this.blocked = true;
	}
}
