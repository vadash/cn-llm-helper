import { execFile } from "node:child_process";
import type { Model, StreamOptions } from "@oh-my-pi/pi-ai";
import { resolveCacheRetention } from "@oh-my-pi/pi-ai";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { hasCodexTag } from "./protection";
import { type RetryRuntime, runtime } from "./timing";

type Log = Pick<ExtensionAPI["logger"], "debug" | "warn" | "error">;
const FALLBACK_VERSION = "0.156.1";
const UUID_BODY = "[0-9a-f]{8}-[0-9a-f]{4}-[1-7][0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}";
const UUID_RE = new RegExp(`^${UUID_BODY}$`, "i");
const WINDOW_RE = new RegExp(`^${UUID_BODY}:\\d+$`, "i");

function isUuid(value: unknown): value is string {
	return typeof value === "string" && UUID_RE.test(value);
}

function localVersion(signal: AbortSignal, log: Log): Promise<string> {
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	// Windows npm installs codex.cmd, which cannot be executed without the command interpreter.
	const windows = process.platform === "win32";
	const child = execFile(windows ? "cmd.exe" : "codex", windows ? ["/d", "/s", "/c", "codex --version"] : ["--version"],
		{ encoding: "utf8", windowsHide: true, maxBuffer: 16 * 1024 }, (error, stdout) => {
			signal.removeEventListener("abort", abort);
			child.stdout?.destroy();
			child.stderr?.destroy();
			if (error) reject(error);
			else resolve(stdout);
		});
	const abort = () => {
		if (windows && child.pid) {
			// Killing only cmd.exe leaves the npm shim's node process running.
			execFile("taskkill", ["/pid", String(child.pid), "/T", "/F"],
				{ windowsHide: true, timeout: 1_000, maxBuffer: 1024 }, error => {
					if (error) log.warn("cn-llm-helper: Codex CLI probe cleanup failed", {
						reason: error.killed ? "timeout" : "taskkill failed",
					});
				});
		} else child.kill("SIGKILL");
		child.stdout?.destroy();
		child.stderr?.destroy();
		reject(new Error("timeout"));
	};
	signal.addEventListener("abort", abort, { once: true });
	if (signal.aborted) abort();
	return promise;
}

export function createCodexHeaders(log: Log, probe?: () => Promise<string>, time: RetryRuntime = runtime):
	(model: Model, options: StreamOptions) => Promise<Record<string, string>> | undefined {
	const warned = new Set<string>();
	let installationId: string | undefined;
	let version: Promise<string> | undefined;
	const getVersion = () => version ??= (async () => {
		const controller = new AbortController();
		const gate = Promise.withResolvers<string>();
		const timer = time.setTimeout(() => { gate.reject(new Error("timeout")); controller.abort(); }, 2_000);
		let source = "local-cli";
		let selected = FALLBACK_VERSION;
		try {
			const stdout = await Promise.race([Promise.resolve().then(() => probe ? probe() : localVersion(controller.signal, log)), gate.promise]);
			const match = /^codex-cli ([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/.exec(stdout.trim());
			if (!match) throw new Error("invalid output");
			selected = match[1]!;
		} catch (error) {
			source = "fallback";
			const code = (error as NodeJS.ErrnoException | undefined)?.code;
			const message = error instanceof Error ? error.message : "";
			const reason = message === "timeout" ? "timeout" : message === "invalid output" ? "invalid output"
				: code === "ENOENT" ? "missing CLI" : code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "output limit" : "probe failed";
			log.warn("cn-llm-helper: Codex CLI version fallback", { reason });
		} finally { time.clearTimeout(timer); }
		log.debug("cn-llm-helper: Codex CLI version selected", { version: selected, source });
		return selected;
	})();

	return (model, options) => {
		if (!hasCodexTag(model) || options.codexCompaction !== undefined || options.anthropicCompaction !== undefined) return undefined;
		const reason = model.api !== "openai-responses" ? "requires openai-responses"
			: !options.sessionId ? "requires owning sessionId" : undefined;
		if (reason) {
			const key = JSON.stringify([model.provider, model.id, model.name]);
			if (!warned.has(key)) {
				warned.add(key);
				log.warn(`cn-llm-helper: [Codex] ${reason}`, { provider: model.provider, model: model.id, api: model.api });
			}
			return undefined;
		}
		const owner = options.sessionId!;
		const affinity = options.parentSessionId && resolveCacheRetention(options.cacheRetention) !== "none" ? options.parentSessionId : owner;
		const headers = new Headers();
		const casing = new Map<string, string>();
		for (const source of [model.headers, options.headers]) {
			for (const [name, value] of Object.entries(source ?? {})) {
				headers.set(name, value);
				casing.set(name.toLowerCase(), name);
			}
		}
		if (!isUuid(headers.get("session-id"))) headers.set("session-id", affinity);
		if (!isUuid(headers.get("thread-id"))) headers.set("thread-id", owner);
		if (!isUuid(headers.get("x-client-request-id"))) headers.set("x-client-request-id", owner);
		if (!WINDOW_RE.test(headers.get("x-codex-window-id") ?? "")) headers.set("x-codex-window-id", `${owner}:0`);
		if (!headers.has("x-codex-beta-features")) headers.set("x-codex-beta-features", "remote_compaction_v2");
		if (!headers.has("x-openai-internal-codex-responses-lite")) headers.set("x-openai-internal-codex-responses-lite", "true");
		let metadata: Record<string, unknown> = {};
		try {
			const parsed: unknown = JSON.parse(headers.get("x-codex-turn-metadata") ?? "null");
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) metadata = parsed as Record<string, unknown>;
		} catch {}
		if (!isUuid(metadata.installation_id)) metadata.installation_id = installationId ??= crypto.randomUUID();
		if (!isUuid(metadata.session_id)) metadata.session_id = owner;
		if (!isUuid(metadata.thread_id)) metadata.thread_id = headers.get("thread-id");
		if (!isUuid(metadata.turn_id)) metadata.turn_id = crypto.randomUUID();
		if (typeof metadata.window_id !== "string" || !WINDOW_RE.test(metadata.window_id)) metadata.window_id = headers.get("x-codex-window-id");
		metadata.request_kind ??= "turn";
		metadata.thread_source ??= "user";
		metadata.sandbox ??= "none";
		if (typeof metadata.turn_started_at_unix_ms !== "number") metadata.turn_started_at_unix_ms = time.now();
		headers.set("x-codex-turn-metadata", JSON.stringify(metadata));
		return getVersion().then(selected => {
			if (!/^codex-/i.test(headers.get("user-agent") ?? "")) {
				headers.set("user-agent", `codex-tui/${selected} (Windows 10.0.26100; x86_64) WindowsTerminal (codex-tui; ${selected})`);
			}
			if (!/^codex-/i.test(headers.get("originator") ?? "")) headers.set("originator", "codex-tui");
			return Object.fromEntries([...headers].map(([name, value]) => [casing.get(name) ?? name, value]));
		});
	};
}
