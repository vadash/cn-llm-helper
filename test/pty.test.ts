import { expect, test } from "bun:test";
import path from "node:path";
import { PtySession } from "@oh-my-pi/pi-natives";
import { KittyTerminal, loadModuleSync } from "kitty-vt-wasm";

const wasm = loadModuleSync(Bun.resolveSync("kitty-vt-wasm/kitty-vt.wasm", import.meta.dir));

test("native ConPTY renders focused retry state, clears unknown/plain views and honors hidden status", async () => {
  const terminal = KittyTerminal.createSync({ columns: 160, rows: 40, scrollback: 100, wasm, onEvent() {} });
  const pty = new PtySession();
  let changed = Promise.withResolvers<void>();
  let stopped = false;
  let raw = "";
  const done = pty.startArgv({
    application: process.execPath,
    args: ["--preload", path.join(import.meta.dir, "host-resolver.ts"), path.join(import.meta.dir, "pty-fixture.ts")],
    cwd: path.resolve(import.meta.dir, ".."),
    env: { ...process.env, TERM: "xterm-256color", PI_TEST_RUNTIME: "", NO_COLOR: "1" },
    cols: 160, rows: 40, timeoutMs: 20_000,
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
  const returnToMain = async () => {
    pty.write("\x1b");
    await waitFor(text => text.includes("Retries enabled · 10 min limit"));
  };
  const snapshots: string[] = [];
  const capture = (label: string) => {
    const status = screen().split("\n").find(row => /Retries enabled|Retry \d/.test(row));
    snapshots.push(`${label}: ${status?.trim() ?? "(retry status hidden)"}`);
  };
  try {
    await waitFor(text => text.includes("Retries enabled · 10 min limit"));
    capture("main");
    pty.write("/cn-focus-childa\r");
    await waitFor(text => text.includes("Retries enabled · 5 min limit"));
    capture("child-a");
    await returnToMain();
    pty.write("/cn-focus-childb\r");
    await waitFor(text => text.includes("ChildB") && !/Retries enabled|Retry \d/.test(text));
    capture("child-b");
    await returnToMain();
    pty.write("/cn-focus-unknown\r");
    await waitFor(text => text.includes("Unknown") && !/Retries enabled|Retry \d/.test(text));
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
    pty.write("/cn-cancel\r");
    await waitFor(text => text.includes("Retries enabled · 5 min limit"));
    capture("cancelled");
    await returnToMain();
    pty.write("/cn-hidden\r");
    await waitFor(text => !/Retries enabled|Retry \d/.test(text) && !text.includes("/cn-hidden"));
    capture("native-hidden-setting");
    pty.write("/cn-done\r");
    const result = await done;
    expect(result).toMatchObject({ cancelled: false, timedOut: false, exitCode: 0 });
    console.log(snapshots.join("\n"));
  } finally {
    if (!stopped) pty.kill();
    await done;
    terminal.dispose();
  }
}, 25_000);
