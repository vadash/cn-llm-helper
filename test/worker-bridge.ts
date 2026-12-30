import { MessageChannel } from "node:worker_threads";
import type { MainThreadLink } from "@oh-my-pi/pi-coding-agent/thread/protocol";
import { RpcLink, type RpcFrame } from "@oh-my-pi/pi-coding-agent/thread/rpc";
import type { ThreadService, WorkerPeer } from "@oh-my-pi/pi-coding-agent/thread/services";
import { isSubagentWorkerLog, receiveWorkerLog } from "@oh-my-pi/pi-coding-agent/thread/worker-log";

export interface WorkerBridge<Probe> {
	probe: Probe;
	stop(): Promise<void>;
}

export async function startWorkerBridge<Probe>(url: URL, services: ThreadService[]): Promise<WorkerBridge<Probe>> {
	const worker = new Worker(url.href, { type: "module" });
	const channel = new MessageChannel();
	const counter = new SharedArrayBuffer(4);
	const ready = Promise.withResolvers<void>();
	const failed = Promise.withResolvers<never>();
	const probed = Promise.withResolvers<Probe>();
	let link: MainThreadLink | undefined;
	let peer: WorkerPeer | undefined;
	let stopped = false;
	const installed: ThreadService[] = [];
	const fail = (error: Error) => {
		if (stopped) return;
		link?.close(error.message);
		failed.reject(error);
	};
	const onError = (event: ErrorEvent) => fail(event.error instanceof Error ? event.error : new Error(event.message || "Worker fixture failed"));
	const onMessageError = () => fail(new Error("Worker fixture message could not be deserialized"));
	const onClose = () => fail(new Error("Worker fixture exited before stop"));
	const onMessage = (event: MessageEvent) => {
		if (isSubagentWorkerLog(event.data)) receiveWorkerLog("w1", event.data);
		else if (event.data?.ready) ready.resolve();
	};
	worker.addEventListener("error", onError);
	worker.addEventListener("messageerror", onMessageError);
	worker.addEventListener("close", onClose);
	worker.addEventListener("message", onMessage);
	const stop = async () => {
		if (stopped) return;
		stopped = true;
		worker.removeEventListener("error", onError);
		worker.removeEventListener("messageerror", onMessageError);
		worker.removeEventListener("close", onClose);
		worker.removeEventListener("message", onMessage);
		link?.close("test done");
		if (peer) for (const service of installed) service.onWorkerExit?.(peer, "test done");
		channel.port1.close();
		channel.port2.close();
		await worker.terminate();
	};
	try {
		worker.postMessage({ sync: channel.port2, counter }, [channel.port2]);
		await Promise.race([ready.promise, failed.promise]);
		// The published RpcLink declaration uses the DOM port type; Bun transfers the same native MessagePort here.
		const replyPort = channel.port1 as unknown as MessagePort;
		link = new RpcLink({
			send: frame => worker.postMessage(frame),
			listen: handler => {
				const listener = (event: MessageEvent<RpcFrame>) => {
					if (!isSubagentWorkerLog(event.data)) handler(event.data);
				};
				worker.addEventListener("message", listener);
				return () => worker.removeEventListener("message", listener);
			},
		}, { name: "main↔fixture", syncReplies: { port: replyPort, counter: new Int32Array(counter) } });
		link.handle("ping", nonce => nonce);
		peer = { threadId: "w1", link };
		for (const service of services) {
			installed.push(service);
			service.installMain?.(peer);
		}
		const globals: Record<string, unknown> = { test: { ready: (probe: Probe) => probed.resolve(probe) } };
		for (const service of services) globals[service.name] = service.globals?.(peer);
		await Promise.race([link.call("boot", globals), failed.promise]);
		const probe = await Promise.race([probed.promise, failed.promise]);
		return { probe, stop };
	} catch (error) {
		await stop();
		throw error;
	}
}
