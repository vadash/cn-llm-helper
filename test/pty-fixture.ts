import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionActions, ExtensionAgentIdentity } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { initTheme } from "@oh-my-pi/pi-coding-agent/ui/theme/service";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import cnLlmHelper from "../src/index";
import { createRetryStream } from "../src/retry";
import { Clock } from "./clock";
import { context, http, silent, Upstream } from "./upstream";

const root = mkdtempSync(path.join(tmpdir(), "cn-helper-pty-"));
process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
await Settings.init({ inMemory: true, cwd: root });
initTheme();
const settings = Settings.isolated({ "startup.quiet": true, "compaction.enabled": false, "git.enabled": false });
const auth = await AuthStorage.create(path.join(root, "auth.db"));
const registry = new ModelRegistry(auth, path.join(root, "models.yml"), { ignoreLocalModelConfig: true });
registry.registerProvider("pty-local", {
  api: "openai-responses", baseUrl: "http://127.0.0.1:1/v1", apiKey: "local-only",
  models: ["Protected [Retry]", "Plain"].map((name, index) => ({
    id: `model-${index}`, name, reasoning: false, input: ["text"], contextWindow: 8192, maxTokens: 256,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  })),
});
const tagged = registry.find("pty-local", "model-0")!;
const plain = registry.find("pty-local", "model-1")!;
const sessions: AgentSession[] = [];
const clock = new Clock(new Date(2026, 0, 1, 14, 31, 50).getTime());
const active = new AbortController();
let mode: InteractiveMode;
let retryDone: Promise<unknown> | undefined;

const actions: ExtensionActions = {
  sendMessage() {}, async sendUserMessage() {}, appendEntry() {}, setLabel() {},
  getActiveTools: () => [], getAllTools: () => [], async setActiveTools() {}, getCommands: () => [],
  setModel: async () => false, getThinkingLevel: () => undefined, setThinkingLevel() {},
  getSessionName: () => undefined, async setSessionName() {},
};

async function makeSession(id: string, child: boolean, taggedModel = true, withPlugin = true) {
  const model = taggedModel ? tagged : plain;
  const manager = SessionManager.inMemory(root);
  const runtime = new ExtensionRuntime();
  const events = new EventBus();
  const extension = await loadExtensionFromFactory(pi => {
    if (withPlugin) cnLlmHelper(pi);
    if (child) return;
    for (const target of ["ChildA", "ChildB", "Unknown"]) {
      pi.registerCommand(`cn-focus-${target.toLowerCase()}`, {
        description: "Focus a local test session", handler: async () => { await mode.focusAgentSession(target); },
      });
    }
    pi.registerCommand("cn-hidden", { description: "Hide extension status", handler: async () => {
      mode.statusLine.previewSettings({ showHookStatus: false });
    } });
    pi.registerCommand("cn-retry", { description: "Start a local scripted retry", handler: async () => {
      const childSession = sessions.find(item => item.agentKind === "sub" && item.model === tagged)!;
      const quiet = silent(clock);
      const upstream = new Upstream(clock, [http(503), quiet.step]);
      registry.registerProvider("pty-local", { stream: createRetryStream(pi.logger, clock) });
      const hook = getProviderHooks("pty-local")!.stream!;
      retryDone = hook(tagged, context, {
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
    pi.registerCommand("cn-cancel", { description: "Cancel local test retry", handler: async () => {
      active.abort();
      await retryDone;
      await mode.focusAgentSession("ChildA");
    } });
    pi.registerCommand("cn-done", { description: "Close local test terminal", handler: async () => {
      active.abort();
      await retryDone;
      mode.stop();
      await mode.shell.stop();
      for (const session of sessions) await session.dispose();
      auth.close();
      rmSync(root, { recursive: true, force: true });
      process.exit(0);
    } });
  }, root, events, runtime, `pty-${id}`);
  const identity: ExtensionAgentIdentity = { kind: child ? "sub" : "main", id, name: child ? "task" : "main", depth: child ? 1 : 0 };
  const runner = new ExtensionRunner([extension], runtime, root, manager, registry, undefined, undefined, undefined, undefined, identity);
  const session = new AgentSession({
    agent: new Agent({ initialState: { model, systemPrompt: ["Local terminal proof"], messages: [], tools: [] } }),
    sessionManager: manager, settings, modelRegistry: registry, extensionRunner: runner,
    agentKind: child ? "sub" : "main", agentId: id,
  });
  sessions.push(session);
  if (child) {
    runner.initialize(actions, {
      getModel: () => model, isIdle: () => true, abort() {}, hasPendingMessages: () => false, shutdown() {},
      getContextUsage: () => undefined, compact: async () => {}, getSystemPrompt: () => [],
      getSkills: () => [], setSkillHidden: async () => {},
    });
    await runner.emit({ type: "session_start" });
    AgentRegistry.global().register({ id, displayName: id, kind: "sub", parentId: "Main", status: "idle", session });
  }
  return session;
}

const main = await makeSession("Main", false);
await makeSession("ChildA", true);
await makeSession("ChildB", true, false);
await makeSession("Unknown", true, true, false);
mode = new InteractiveMode(main, "test");
await mode.init({ suppressWelcomeIntro: true });
await mode.renderInitialMessages();
