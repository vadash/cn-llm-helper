import { expect, test } from "bun:test";
import path from "node:path";
import { PtySession } from "@oh-my-pi/pi-natives";
import { KittyTerminal, loadModuleSync } from "kitty-vt-wasm";

const wasm = loadModuleSync(Bun.resolveSync("kitty-vt-wasm/kitty-vt.wasm", import.meta.dir));

function startTerminal(fixtureArgs: string[] = []) {
  const terminal = KittyTerminal.createSync({ columns: 160, rows: 40, scrollback: 100, wasm, onEvent() {} });
  const pty = new PtySession();
  let changed = Promise.withResolvers<void>();
  let stopped = false;
  let raw = "";
  const done = pty.startArgv({
    application: process.execPath,
    args: ["--preload", path.join(import.meta.dir, "host-resolver.ts"), path.join(import.meta.dir, "pty-fixture.ts"), ...fixtureArgs],
    cwd: path.resolve(import.meta.dir, ".."),
    env: { ...process.env, TERM: "xterm-256color", PI_TEST_RUNTIME: "", NO_COLOR: "1" },
    cols: 160, rows: 40, timeoutMs: 30_000,
  }, (error, chunk) => {
    if (error) changed.reject(error);
    else { raw += chunk; terminal.write(chunk); changed.resolve(); }
  }).finally(() => { stopped = true; changed.resolve(); });
  const screen = () => Array.from({ length: terminal.rows }, (_, row) => terminal.line(row).trimEnd()).join("\n");
  async function waitFor(predicate: (screen: string) => boolean): Promise<void> {
    const timeout = Promise.withResolvers<never>();
    // The child and ConPTY use platform time; this is only a failure guard, while progress waits for output events.
    const timer = setTimeout(() => timeout.reject(new Error(`PTY screen did not match:\n${screen()}\nLast bytes:\n${Bun.stripANSI(raw).slice(-2000)}`)), 8_000);
    try {
      while (!predicate(screen())) {
        if (stopped) throw new Error(`PTY exited before expected frame:\n${Bun.stripANSI(raw)}`);
        await Promise.race([changed.promise, timeout.promise]);
        changed = Promise.withResolvers<void>();
      }
    } finally { clearTimeout(timer); }
  }
  return {
    pty, done, screen, waitFor,
    close: async () => {
      if (!stopped) pty.kill();
      await done;
      terminal.dispose();
    },
  };
}

test("native ConPTY persists the snapcompact plugin toggle and reopens it disabled", async () => {
  const { pty, done, screen, waitFor, close } = startTerminal(["--settings"]);
  const openPlugin = async () => {
    pty.write("/settings\r");
    await waitFor(text => text.includes("Appearance") && text.includes("Plugins"));
    pty.write("\x1b[D");
    await waitFor(text => text.includes("cn-llm-helper") && text.includes("[npm]"));
    pty.write("\r");
  };
  const closeSettings = async () => {
    pty.write("\x1b");
    await waitFor(text => text.includes("cn-llm-helper") && text.includes("[npm]"));
    pty.write("\x1b");
    await waitFor(text => text.includes("Turns 24/100") && !/snapcompact\s+(true|false)/.test(text));
  };
  try {
    await waitFor(text => text.includes("Turns 24/100") && !/snapcompact\s+(true|false)/.test(text));
    await openPlugin();
    await waitFor(text => /snapcompact\s+false/.test(text));
    expect(screen()).toMatch(/snapcompact\s+false/);
    pty.write("\x1b[B");
    pty.write(" ");
    await waitFor(text => /snapcompact\s+true/.test(text));
    expect(screen()).toMatch(/snapcompact\s+true/);
    pty.write(" ");
    await waitFor(text => /snapcompact\s+false/.test(text));
    expect(screen()).toMatch(/snapcompact\s+false/);
    await closeSettings();
    pty.write("/cn-read-settings\r");
    await waitFor(text => text.includes("Native snapcompact: false"));
    expect(screen()).toContain("Native snapcompact: false");
    await openPlugin();
    await waitFor(text => /snapcompact\s+false/.test(text));
    expect(screen()).toMatch(/snapcompact\s+false/);
    await closeSettings();
    pty.write("/cn-done\r");
    expect(await done).toMatchObject({ cancelled: false, timedOut: false, exitCode: 0 });
  } finally {
    await close();
  }
}, 35_000);

test("native ConPTY renders combined focused protections, compaction and lazy refresh with native visibility", async () => {
  const { pty, done, screen, waitFor, close } = startTerminal();
  const returnToMain = async () => {
    pty.write("\x1b");
    await waitFor(text => text.includes("Turns 24/100 · Auto-compact at 95 · Retries enabled (10 min)"));
  };
  const snapshots: string[] = [];
  const capture = (label: string) => {
    const status = screen().split("\n").find(row => /Turns \d|Retries enabled|Retry \d|Context compacted/.test(row));
    snapshots.push(`${label}: ${status?.trim() ?? "(protection status hidden)"}`);
  };
  try {
    await waitFor(text => text.includes("Turns 24/100 · Auto-compact at 95 · Retries enabled (10 min)"));
    capture("main");
    pty.write("/cn-focus-childa\r");
    await waitFor(text => text.includes("Turns 24/100 · Auto-compact at 95 · Retries enabled (5 min)"));
    capture("child-a");
    await returnToMain();
    pty.write("/cn-focus-childb\r");
    await waitFor(text => text.includes("ChildB") && !/Turns \d|Retries enabled|Retry \d|Context compacted/.test(text));
    capture("child-b");
    await returnToMain();
    pty.write("/cn-focus-retrychild\r");
    await waitFor(text => text.includes("Retries enabled · 5 min limit") && !/Turns \d/.test(text));
    capture("retry-only");
    await returnToMain();
    pty.write("/cn-focus-turnchild\r");
    await waitFor(text => text.includes("Turns 24/100 · Auto-compact at 95") && !text.includes("Retries enabled"));
    capture("turn-only");
    await returnToMain();
    pty.write("/cn-focus-unknown\r");
    await waitFor(text => text.includes("Unknown") && !/Turns \d|Retries enabled|Retry \d|Context compacted/.test(text));
    capture("unknown");
    await returnToMain();
    capture("main-return");
    pty.write("/cn-retry\r");
    await waitFor(text => text.includes("Retry 1 at 14:32") && text.includes("Retry window ends 14:36"));
    capture("waiting");
    await returnToMain();
    pty.write("/cn-advance\r");
    await waitFor(text => text.includes("Retry 1 requesting") && text.includes("Retry window ends 14:36"));
    capture("requesting");
    await returnToMain();
    for (const [seconds, estimate] of [[2, "<1K"], [4, "~1K"], [6, "~2K"], [8, "~3K"]] as const) {
      pty.write("/cn-buffer\r");
      await waitFor(text => text.includes(`Buffering ${seconds}s · ${estimate} tokens`) && text.includes("Retry window ends 14:36"));
      capture(`buffering-${seconds}s`);
      await returnToMain();
      expect(screen()).not.toContain("Buffering");
    }
    pty.write("/cn-cancel\r");
    await waitFor(text => text.includes("Turns 24/100 · Auto-compact at 95 · Retries enabled (5 min)"));
    capture("cancelled");
    await returnToMain();
    pty.write("/cn-compact\r");
    await waitFor(text => text.includes("Turns 95/100 · Compacting with Soft"));
    capture("compacting");
    await returnToMain();
    pty.write("/cn-focus-childa\r");
    await waitFor(text => text.includes("Compacting with Soft"));
    await returnToMain();
    pty.write("/cn-compact-release\r");
    await waitFor(text => text.includes("Context compacted · waiting for next response") && text.includes("Retries enabled (5 min)"));
    capture("pending-refresh");
    await returnToMain();
    pty.write("/cn-refresh\r");
    await waitFor(text => /Turns \d+\/100 · Auto-compact at 95 · Retries enabled \(5 min\)/.test(text) && !text.includes("Context compacted") && !text.includes("Turns 24/100"));
    capture("refreshed");
    await returnToMain();
    pty.write("/cn-compact-fail\r");
    await waitFor(text => text.includes("Turns 95/100 · Auto-compact at 95 · Retries enabled (5 min)"));
    capture("compaction-failed");
    await returnToMain();
    pty.write("/cn-hidden\r");
    await waitFor(text => !/Turns \d|Retries enabled|Retry \d|Context compacted/.test(text) && !text.includes("/cn-hidden"));
    capture("native-hidden-setting");
    pty.write("/cn-done\r");
    const result = await done;
    expect(result).toMatchObject({ cancelled: false, timedOut: false, exitCode: 0 });
    console.log(snapshots.join("\n"));
  } finally {
    await close();
  }
}, 35_000);
