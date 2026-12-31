import { describe, expect, test } from "bun:test";

const script = `
import { mock } from "bun:test";
import * as childProcess from "node:child_process";
import { Clock } from "./test/clock.ts";
const original = childProcess.execFile;
const failure = JSON.parse(process.env.CLEANUP_FAILURE);
mock.module("node:child_process", () => ({
  ...childProcess,
  execFile(file, args, options, callback) {
    if (file === "cmd.exe") return {
      pid: 12345, stdout: { destroy() {} }, stderr: { destroy() {} }, kill() {},
    };
    if (file === "taskkill") {
      setImmediate(() => callback(Object.assign(new Error("private stderr Bearer top-secret"), failure)));
      return {};
    }
    return original(file, args, options, callback);
  },
}));
// Load after mocking the subprocess boundary to prevent a real CLI launch.
const { createCodexHeaders } = await import("./src/codex.ts");
const clock = new Clock();
const warnings = [];
const headersFor = createCodexHeaders({
  debug() {}, error() {}, warn(action, fields) { warnings.push({ action, fields }); },
}, undefined, clock);
const model = { name: "Sol [Codex]", api: "openai-responses", provider: "xingchi-1", id: "gpt-6.1-sol" };
const pending = headersFor(model, { sessionId: "11111111-1111-4111-8111-111111111111" });
await clock.advance(2000);
const headers = await pending;
await clock.flush();
const cached = await headersFor(model, { sessionId: "11111111-1111-4111-8111-111111111111" });
console.log(JSON.stringify({ headers, cached, warnings }));
`;

describe.skipIf(process.platform !== "win32")("Windows Codex probe cleanup diagnostics", () => {
  test.each([
    ["nonzero exit", { code: 1, killed: false }, "taskkill failed"],
    ["cleanup timeout", { code: null, killed: true }, "timeout"],
  ] as const)("reports %s without delaying fallback or exposing subprocess output", async (_kind, failure, reason) => {
    const child = Bun.spawn([process.execPath, "--preload", "./test/host-resolver.ts", "--eval", script], {
      cwd: process.cwd(), env: { ...process.env, CLEANUP_FAILURE: JSON.stringify(failure) },
      stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
    const result = JSON.parse(stdout);
    expect(result.headers["user-agent"]).toContain("codex-tui/0.156.1");
    expect(result.cached["user-agent"]).toBe(result.headers["user-agent"]);
    expect(result.warnings).toEqual([
      { action: "cn-llm-helper: Codex CLI version fallback", fields: { reason: "timeout" } },
      { action: "cn-llm-helper: Codex CLI probe cleanup failed", fields: { reason } },
    ]);
    expect(stdout).not.toMatch(/private|Bearer|top-secret/);
  });
});
