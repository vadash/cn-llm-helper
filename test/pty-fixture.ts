import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { streamSimple, type StreamOptions } from "@oh-my-pi/pi-ai";
import { getProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionAgentIdentity } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { getPluginSettings, PluginManager } from "@oh-my-pi/pi-coding-agent/extensibility/plugins";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { initTheme } from "@oh-my-pi/pi-coding-agent/ui/theme/service";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import cnLlmHelper from "../src/index";
import { createRetryStream } from "../src/retry";
import { Clock } from "./clock";
import { context, frame, http, streaming, success, textEvents, Upstream } from "./upstream";
import { seedHistory } from "./history";

const root = mkdtempSync(path.join(tmpdir(), "cn-helper-pty-"));
process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
if (process.argv.includes("--settings")) {
  process.chdir(root);
  await new PluginManager(root).link(path.resolve(import.meta.dir, ".."));
}
await Settings.init({ inMemory: true, cwd: root });
initTheme();
const settings = Settings.isolated({ "startup.quiet": true, "compaction.enabled": false, "compaction.keepRecentTokens": 1, "git.enabled": false });
const auth = await AuthStorage.create(path.join(root, "auth.db"));
auth.keys.setRuntime("pty-local", "local-only");
const registry = new ModelRegistry(auth, path.join(root, "models.yml"), { ignoreLocalModelConfig: true });
registry.registerProvider("pty-local", {
  api: "openai-responses", baseUrl: "http://127.0.0.1:1/v1", apiKey: "local-only",
  models: ["Protected [Retry] [Turn100]", "Plain", "Retry [Retry]", "Turn [Turn100]", "Untagged summary"].map((name, index) => ({
    id: `model-${index}`, name, reasoning: false, input: ["text"], contextWindow: 128_000, maxTokens: index === 4 ? 8192 : 256,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  })),
});
const tagged = { ...registry.find("pty-local", "model-0")!, compactionModel: "pty-local/model-4" };
const plain = registry.find("pty-local", "model-1")!;
const retryOnly = registry.find("pty-local", "model-2")!;
const turnOnly = { ...registry.find("pty-local", "model-3")!, compactionModel: "pty-local/model-4" };
const sessions: AgentSession[] = [];
const sessionsById = new Map<string, AgentSession>();
const clock = new Clock(new Date(2026, 0, 1, 14, 31, 50).getTime());
const active = new AbortController();
let mode: InteractiveMode;
let retryDone: Promise<unknown> | undefined;
let compactDone: Promise<unknown> | undefined;
let releaseSummary: (() => void) | undefined;
let summaryGate: Promise<void> | undefined;
let summaryFailure = false;

async function makeSession(id: string, child: boolean, taggedModel = true, withPlugin = true) {
  const model = id === "RetryChild" ? retryOnly : id === "TurnChild" ? turnOnly : taggedModel ? tagged : plain;
  const manager = SessionManager.inMemory(root);
  seedHistory(manager, model, 24);
  const runtime = new ExtensionRuntime();
  const events = new EventBus();
  const extension = await loadExtensionFromFactory(pi => {
    if (withPlugin) cnLlmHelper(pi);
    if (child) return;
    for (const target of ["ChildA", "ChildB", "RetryChild", "TurnChild", "Unknown"]) {
      pi.registerCommand(`cn-focus-${target.toLowerCase()}`, {
        description: "Focus a local test session", handler: async () => { await mode.focusAgentSession(target); },
      });
    }
    pi.registerCommand("cn-read-settings", { description: "Read persisted native plugin settings", handler: async (_args, ctx) => {
      const persisted = await getPluginSettings("cn-llm-helper", ctx.cwd);
      ctx.ui.notify(`Native snapcompact: ${JSON.stringify(persisted.snapcompact)}`, "info");
    } });
    pi.registerCommand("cn-hidden", { description: "Hide extension status", handler: async () => {
      mode.statusLine.previewSettings({ showHookStatus: false });
    } });
    pi.registerCommand("cn-retry", { description: "Start a local scripted retry", handler: async () => {
      const childSession = sessions.find(item => item.agentKind === "sub" && item.model === tagged)!;
      const live = streaming(clock, [
        { after: 2_000, data: textEvents("secret").slice(0, 4).map(frame).join("") },
        ...[3_994, 4_000, 3_000].map(bytes => ({
          after: 2_000, data: frame({ type: "response.output_text.delta", delta: "x".repeat(bytes) }),
        })),
      ]);
      const upstream = new Upstream(clock, [http(503), live.step]);
      registry.registerProvider("pty-local", { stream: createRetryStream(pi.logger, clock) });
      const hook = getProviderHooks("pty-local")!.stream!;
      retryDone = hook({ ...tagged, name: `${tagged.name} [Buffer]` }, context, {
        apiKey: "local-only", fetch: upstream.fetch, signal: active.signal,
        onPayload: (payload, model, signal) => childSession.extensionRunner!.emitBeforeProviderRequest(payload, model, signal),
      }).result();
      await clock.flush();
      await mode.focusAgentSession("ChildA");
    } });
    pi.registerCommand("cn-advance", { description: "Advance local test time", handler: async () => {
      await clock.advance(10_000);
      await mode.focusAgentSession("ChildA");
    } });
    pi.registerCommand("cn-buffer", { description: "Receive local buffered output", handler: async () => {
      await clock.advance(2_000);
      await mode.focusAgentSession("ChildA");
    } });
    pi.registerCommand("cn-cancel", { description: "Cancel local test retry", handler: async () => {
      active.abort();
      await retryDone;
      await mode.focusAgentSession("ChildA");
    } });
    pi.registerCommand("cn-compact", { description: "Start native Soft compaction", handler: async () => {
      const target = sessionsById.get("ChildA")!;
      const gate = Promise.withResolvers<void>();
      releaseSummary = gate.resolve;
      summaryGate = gate.promise;
      const completed = Promise.withResolvers<void>();
      const unsubscribe = target.subscribe(event => {
        if (event.type === "manual_compaction_end" && event.result) { unsubscribe(); completed.resolve(); }
      });
      compactDone = completed.promise;
      seedHistory(target.sessionManager, target.model!, 70);
      void target.prompt("Finish the next retained response").catch(error => { target.extensionRunner!.getUIContext().notify(String(error), "error"); });
      await mode.focusAgentSession("ChildA");
    } });
    pi.registerCommand("cn-compact-release", { description: "Complete native compaction", handler: async () => {
      releaseSummary?.();
      await compactDone;
      summaryGate = undefined;
      await mode.focusAgentSession("ChildA");
    } });
    pi.registerCommand("cn-compact-fail", { description: "Reject a native summary", handler: async () => {
      const target = sessionsById.get("ChildA")!;
      summaryFailure = true;
      const count = target.sessionManager.buildSessionContext().messages.filter(message => message.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted").length;
      seedHistory(target.sessionManager, target.model!, 94 - count);
      const failed = Promise.withResolvers<void>();
      const unsubscribe = target.subscribe(event => {
        if (event.type === "manual_compaction_end" && event.errorMessage?.includes("Local summary rejected")) { unsubscribe(); failed.resolve(); }
      });
      await target.prompt("Finish the next retained response");
      await failed.promise;
      await mode.focusAgentSession("ChildA");
    } });
    pi.registerCommand("cn-refresh", { description: "Run the next successful response", handler: async () => {
      const target = sessionsById.get("ChildA")!;
      await target.prompt("Continue locally");
      await target.waitForIdle();
      await mode.focusAgentSession("ChildA");
    } });
    pi.registerCommand("cn-done", { description: "Close local test terminal", handler: async () => {
      active.abort();
      releaseSummary?.();
      await retryDone;
      await compactDone;
      mode.stop();
      await mode.shell.stop();
      for (const session of sessions) await session.dispose();
      auth.close();
      process.chdir(path.resolve(import.meta.dir, ".."));
      rmSync(root, { recursive: true, force: true });
      process.exit(0);
    } });
  }, root, events, runtime, `pty-${id}`);
  const identity: ExtensionAgentIdentity = { kind: child ? "sub" : "main", id, name: child ? "task" : "main", depth: child ? 1 : 0 };
  const runner = new ExtensionRunner([extension], runtime, root, manager, registry, undefined, undefined, undefined, undefined, identity);
  const onPayload: NonNullable<StreamOptions["onPayload"]> = (payload, actual, signal) => runner.emitBeforeProviderRequest(payload, actual, signal);
  const responses = new Upstream(clock, [], success("Refreshed child answer"));
  const session = new AgentSession({
    agent: new Agent({ initialState: { model, systemPrompt: ["Local terminal proof"], messages: manager.buildSessionContext().messages, tools: [] },
      getApiKey: () => "local-only", onPayload,
      streamFn: (actual, context, options) => streamSimple(actual, context, { ...options, fetch: responses.fetch }) }),
    sessionManager: manager, settings, modelRegistry: registry, extensionRunner: runner, onPayload,
    sideStreamFn: (actual, context, options) => streamSimple(actual, context, { ...options, parentSessionId: manager.getSessionId(),
      fetch: async () => {
        await summaryGate;
        if (summaryFailure) return Response.json({ error: { message: "Local summary rejected" } }, { status: 400 });
        return success("Local retained summary")({ at: 0, body: {}, headers: new Headers(), signal: options?.signal ?? new AbortController().signal });
      } }),
    agentKind: child ? "sub" : "main", agentId: id,
  });
  sessions.push(session);
  sessionsById.set(id, session);
  if (child) {
    await initializeExtensions(session, {
      reportSendError: (_action, error) => { throw error; },
      reportRuntimeError: error => { throw new Error(error.error); },
    });
    AgentRegistry.global().register({ id, displayName: id, kind: "sub", parentId: "Main", status: "idle", session });
  }
  return session;
}

const main = await makeSession("Main", false);
await makeSession("ChildA", true);
await makeSession("ChildB", true, false);
await makeSession("RetryChild", true);
await makeSession("TurnChild", true);
await makeSession("Unknown", true, true, false);
mode = new InteractiveMode(main, "test");
await mode.init({ suppressWelcomeIntro: true });
await mode.renderInitialMessages();
