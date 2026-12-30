import { hostRoot } from "./host-resolver.ts";
import { parentPort } from "node:worker_threads";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { WorkerThreadLink } from "@oh-my-pi/pi-coding-agent/thread/protocol";
import type { RpcFrame } from "@oh-my-pi/pi-coding-agent/thread/rpc";
import type { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import type { WorkerRequest, WorkerResult, WorkerSession } from "./worker-support.ts";
import type * as RpcModule from "@oh-my-pi/pi-coding-agent/thread/rpc";
import type * as AuthModule from "@oh-my-pi/pi-coding-agent/thread/services/auth";
import type * as RuntimeModule from "@oh-my-pi/pi-coding-agent/thread/services/runtime";
import type * as LogModule from "@oh-my-pi/pi-coding-agent/thread/worker-log";
import type * as ExecutorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import type * as SettingsModule from "@oh-my-pi/pi-coding-agent/config/settings";
import type * as PluginModule from "../src/index.ts";
import type * as SupportModule from "./worker-support.ts";
import type * as NativeWorkerModule from "./worker-native.ts";
import type { NativeSnapshot, NativeWorker } from "./worker-native.ts";

export interface WorkerTaskResult {
	aborted?: boolean;
	abortReason?: string;
	exitCode: number;
}

export interface WorkerProbe {
	open(registry: ModelRegistry, bus: EventBus, cwd: string, agentId: string, depth: number, provider: string, modelId: string): Promise<string>;
	request(agentId: string, provider: string, modelId: string, options: WorkerRequest): Promise<WorkerResult>;
	endTurn(agentId: string, message: AssistantMessage): Promise<void>;
	fallback(agentId: string, provider: string, modelId: string): Promise<void>;
	runTask(registry: ModelRegistry, bus: EventBus, cwd: string, agentId: string, provider: string, modelId: string, maxRuntimeMs: number): Promise<WorkerTaskResult>;
	openNative(registry: ModelRegistry, bus: EventBus, cwd: string, agentId: string, depth: number, provider: string, modelId: string): Promise<string>;
	runNative(agentId: string): Promise<void>;
	abortNative(agentId: string): Promise<void>;
	nativeSnapshot(agentId: string): Promise<NativeSnapshot>;
	shutdown(): Promise<void>;
}

const port = parentPort;
if (!port) throw new Error("Worker fixture requires a worker thread");
const { promise: initialized, resolve: onInitialized } = Promise.withResolvers<{ sync: MessagePort; counter: SharedArrayBuffer }>();
port.once("message", onInitialized);

// Bun resolves literal entry imports before executing the resolver; runtime host URLs keep the worker on one source checkout.
const hostSource = (relative: string) => pathToFileURL(join(hostRoot, "packages/coding-agent/src", relative)).href;
const [{ RpcLink }, { authService }, { runtimeThreadService }, { openSession }, { installWorkerLogPort }]: [
	typeof RpcModule,
	typeof AuthModule,
	typeof RuntimeModule,
	typeof SupportModule,
	typeof LogModule,
] = await Promise.all([
	import(hostSource("thread/rpc.ts")),
	import(hostSource("thread/services/auth.ts")),
	import(hostSource("thread/services/runtime.ts")),
	import("./worker-support.ts"),
	import(hostSource("thread/worker-log.ts")),
]);
installWorkerLogPort(port);
const sessions = new Map<string, { owner: WorkerSession; registry: ModelRegistry }>();
const nativeSessions = new Map<string, NativeWorker>();

function session(agentId: string) {
	const entry = sessions.get(agentId);
	if (!entry) throw new Error(`Missing worker session ${agentId}`);
	return entry;
}

function find(registry: ModelRegistry, provider: string, id: string): Model {
	const model = registry.find(provider, id);
	if (!model) throw new Error(`Worker mirror is missing ${provider}/${id}`);
	return model;
}

const probe: WorkerProbe = {
	async openNative(registry, bus, cwd, agentId, depth, provider, modelId) {
		// Load after the resolver is installed so native host modules stay in the worker's source realm.
		const { openNativeWorker }: typeof NativeWorkerModule = await import("./worker-native.ts");
		const owner = await openNativeWorker(registry, bus, cwd, agentId, depth, find(registry, provider, modelId));
		nativeSessions.set(agentId, owner);
		return owner.snapshot().sessionId;
	},
	async runNative(agentId) {
		const owner = nativeSessions.get(agentId);
		if (!owner) throw new Error(`Missing native worker ${agentId}`);
		await owner.run();
	},
	async abortNative(agentId) {
		const owner = nativeSessions.get(agentId);
		if (!owner) throw new Error(`Missing native worker ${agentId}`);
		await owner.session.abort();
	},
	async nativeSnapshot(agentId) {
		const owner = nativeSessions.get(agentId);
		if (!owner) throw new Error(`Missing native worker ${agentId}`);
		return owner.snapshot();
	},
	async open(registry, bus, cwd, agentId, depth, provider, modelId) {
		const owner = await openSession(registry, bus, cwd, {
			kind: "sub", id: agentId, name: "task", depth, parentId: depth > 1 ? "worker-a" : "Main",
		}, find(registry, provider, modelId));
		sessions.set(agentId, { owner, registry });
		return owner.manager.getSessionId();
	},
	async request(agentId, provider, modelId, options) {
		const { owner, registry } = session(agentId);
		return owner.request(find(registry, provider, modelId), options);
	},
	async endTurn(agentId, message) {
		const { owner } = session(agentId);
		owner.manager.appendMessage(message);
		await owner.runner.emit({ type: "turn_end", turnIndex: 0, message, toolResults: [] });
	},
	async fallback(agentId, provider, modelId) {
		const { owner, registry } = session(agentId);
		await owner.fallback(find(registry, provider, modelId));
	},
	async runTask(registry, bus, cwd, agentId, provider, modelId, maxRuntimeMs) {
		const [{ runSubprocess }, { Settings }, { default: cnLlmHelper }]: [
			typeof ExecutorModule,
			typeof SettingsModule,
			typeof PluginModule,
		] = await Promise.all([
			import(hostSource("task/executor.ts")),
			import(hostSource("config/settings.ts")),
			import("../src/index.ts"),
		]);
		const result = await runSubprocess({
			cwd, id: agentId, index: 0, task: "Return a brief local test result", description: "Local runtime deadline test",
			agent: { name: "cn-worker-test", description: "Local test", systemPrompt: "Answer briefly.", tools: [], source: "bundled", memory: false },
			modelOverride: `${provider}/${modelId}`, thinkingLevel: "off", taskDepth: 1,
			settings: Settings.isolated({ "retry.enabled": false, "compaction.enabled": false }),
			modelRegistry: registry, authStorage: registry.authStorage,
			eventBus: bus, subagentEventBus: bus, maxRuntimeMs, persistArtifacts: false, keepAlive: false,
			enableLsp: false, enableIrc: false, enableMCP: false, restrictToolNames: true,
			noContextFiles: true, contextFiles: [], rules: [], skills: [], promptTemplates: [],
			preloadedExtensionPaths: [], preloadedCustomToolPaths: [],
			preloadedPreparedExtensions: [{ path: "cn-worker-plugin", resolvedPath: "cn-worker-plugin", factory: cnLlmHelper, error: null }],
		});
		return { aborted: result.aborted, abortReason: result.abortReason, exitCode: result.exitCode };
	},
	async shutdown() {
		for (const owner of nativeSessions.values()) await owner.session.dispose();
		nativeSessions.clear();
		for (const { owner } of sessions.values()) await owner.close();
		sessions.clear();
	},
};

const init = await initialized;
{
	const link: WorkerThreadLink = new RpcLink({
		send: frame => port.postMessage(frame),
		listen: handler => {
			const listener = (frame: RpcFrame) => handler(frame);
			port.on("message", listener);
			return () => port.off("message", listener);
		},
	}, { name: "cn-helper-worker", sync: { port: init.sync, counter: new Int32Array(init.counter) } });
	const services = [authService, runtimeThreadService];
	for (const service of services) service.installWorker?.(link);
	link.handle("ping", nonce => nonce);
	link.handle("boot", async globals => {
		for (const service of services) await service.boot?.(globals[service.name], link);
		const test = globals.test;
		if (typeof test !== "object" || test === null || !("ready" in test) || typeof test.ready !== "function") {
			throw new Error("Worker fixture requires ready callback");
		}
		await test.ready(probe);
	});
	port.postMessage({ ready: true });
}
