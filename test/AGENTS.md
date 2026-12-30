# Choosing checks

Run from the repo root. [bunfig.toml](../bunfig.toml) preloads [host-resolver.ts](host-resolver.ts) even for focused tests. It needs the read-only `../oh-my-pi` source checkout, or `OMP_TEST_HOST` set to its root. Installed dependencies supply generated assets and native binaries. Don’t install into or patch the host.

Run one file with `bun test ./test/retry.test.ts`, substituting the relevant file below. Use the [package scripts](../package.json) when a change spans a group.

| Change | Test files | Group |
| --- | --- | --- |
| Streaming, timing, cancellation, replay safety | [retry](retry.test.ts), [recovery](recovery.test.ts) for native retries, WebSocket recovery and polling | `bun run test:focused` |
| Tags, retained history, compaction, status | [extension](extension.test.ts) | `bun run test:focused` |
| Installation, native fallback, `/fresh`, tool effects or continuation | [install](install.test.ts), [host](host.test.ts) | `bun run test:host` |
| Worker routing, nested agents, sibling isolation | [worker](worker.test.ts) | `bun run test:host` |
| Visible footer, focus switching or hiding status | [pty](pty.test.ts) | `bun run test:pty` |

Exercise the extension lifecycle or the real Responses adapter with [Clock](clock.ts) and [Upstream](upstream.ts). Control jitter and advance fake time; never use paid requests or wait real minutes. Assert observable outcomes, not private maps or helper calls.

For cross-session changes, prove ownership across the real worker bridge. For UI changes, check the rendered PTY while switching main → child → sibling → main, including unknown state. A `setStatus` assertion alone cannot prove what the user sees.
