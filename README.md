# CN LLM Helper

Local OMP extension for bounded upstream retries on models whose **display name** contains `[Retry]` (case-insensitive). Only `openai-responses` is protected. Provider names do not matter; Sol and Astra can use the same plugin on Anyrouter, Xingchi, or another Responses provider.

## Install and cut over

Use the supplied OMP installation; no harness update is required. From a terminal:

```sh
omp plugin disable anyrouter-helper
omp plugin disable xingchi-helper
omp install C:/projects/_llm/cn-llm-helper
```

Disable **both** previous helpers before loading this plugin: their process-wide provider hooks must not compete. If either helper is loaded directly through an extension path rather than the plugin manager, remove that old extension entry yourself. Restart OMP after cutover. This repository does not install itself or change your credentials, models, fallback chains, native retry settings, or old plugin files.

The manifest declares `src/index.ts` as its extension. Local installation links this checkout, so subsequent source edits apply when OMP reloads the extension. To disable it:

```sh
omp plugin disable cn-llm-helper
```

## Model setup

In your own model configuration, opt in through the display name and specify the separate compaction model:

```yaml
models:
  - id: your-responses-model
    name: "Sol [Retry]"
    api: openai-responses
    compactionModel: opencode-go/deepseek-v4.1-flash:high
```

This is a fragment, not a replacement provider definition. Keep your existing provider, credentials, endpoint, and model options. The summarizer `opencode-go/deepseek-v4.1-flash:high` must remain **untagged**. The extension neither validates nor selects a summarizer at runtime.

`[retry]` and `[RETRY]` also work. A provider/model identifier, `[INF]`, or `[Turn100]` alone does not activate retries. Tagged unsupported transports stay native and produce a warning; the extension does not convert them into Responses requests. Untagged models keep native behavior even when sharing an intercepted provider. Turn protection and turn counters are not implemented in this ticket.

## Timing and cancellation

- Initial request: three minutes to first meaningful output. Headers, keepalives, and response-start metadata do not satisfy this watchdog. It is **not** a total generation timeout: output beginning in time may continue beyond three minutes.
- Recovery starts at the **first upstream failure**, not the initial request's start. Main agents get ten minutes; every child, nested child, and worker-thread child gets five minutes according to its actual owning role.
- One fixed recovery deadline includes subsequent transport time and waits. Changing error codes does not renew it. A silent initial request can therefore spend three minutes before recovery begins.
- Waits are 10, 20, 30, 60, then 120 seconds repeatedly, each with uniform ±20% jitter. Valid longer `Retry-After` / `retry-after-ms` values set a minimum. They cannot extend the deadline or cause an early retry; an overlong server wait remains cancellable until expiry.
- In-flight retries are aborted at the recovery deadline. Native replay-safe adapter recovery stays inside the same outer deadline.
- All upstream failures before committed output qualify, including authentication/billing HTTP errors, network resets, malformed or empty output, and early stream failures. A bad key can intentionally consume the whole window; fix credentials rather than relying on a permanent-error classifier.
- Text or tool-call output already streamed is never replayed by this plugin. Native replay-safety and special-error handling remain authoritative. Thinking/image categories retain the native adapter's commitment policy.

Escape, parent cancellation, and native task deadlines stop transport and retry waits promptly. Genuine cancellation stays cancellation, not an exhausted error that forces fallback. Cancelling one agent does not cancel siblings. Native shared credential blocks and model cooldowns can still affect several agents.

Success ends the episode. A later conversation request or a different model selected by native fallback gets a new role-specific recovery window. Opening/resuming a session never resumes timers or sends a request. Recognizable side requests and native compaction calls bypass the long conversation retry loop.

## Native fallback

At exhaustion before committed output, the extension returns OMP's public `RetriesExhausted` classification with the real upstream status and useful original error diagnostic. It does not invent a 429 or choose another model itself.

Configure and enable your native retry/fallback settings and an eligible fallback chain in OMP. Native OMP owns candidate order, already-tried models, context fit, credentials, cooldowns, and whether a switch is allowed. Ordinary exhausted transport handling can consult that chain without starting a second ordinary recovery window on the failed model. With no usable candidate or disabled fallback, the request stops with its terminal error.

Fallback is **not guaranteed**: cancellation, committed output, credential policy, and special native error categories can veto or reroute recovery. The plugin preserves those semantics; it has no chain traversal, wraparound, or infinite retry.

## Focused-agent tracker

The main interactive extension owns one native status entry. Focus changes replace it with the viewed agent's known state; an unknown session clears it rather than showing somebody else's numbers.

| State | Example |
| --- | --- |
| Enabled, main | `Retries enabled · 10 min limit` |
| Enabled, child | `Retries enabled · 5 min limit` |
| Waiting | `Retry 3 at 14:32 · Retry window ends 14:37` |
| Attempt in flight | `Retry 3 requesting · Retry window ends 14:37` |

Success or terminal completion clears the pending retry time. Untagged state hides the entry. Native settings hiding extension status are respected. There is no polling, per-second countdown, turn counter, dashboard, or model-visible status message.

Unfocused/headless children still emit native provider-retry reports and plugin logs. Diagnostics carry session/agent/request correlation, attempt, genuine status when known, and retry/deadline timing. Log reasons are reduced to safe categories; original useful failures remain available through native error reporting. Credentials, sensitive URLs, prompts, and raw request bodies are not logged by the plugin.

## Development and verification

Requires Bun ≥1.4.4. Install only this project's pinned development prerequisites:

```sh
bun install --frozen-lockfile
bun run check
bun run test:focused
bun run test:host
bun run test:pty
```

Tests resolve the adjacent, **read-only** `../oh-my-pi` checkout; set `OMP_TEST_HOST` to use another local location of that supplied checkout. Installed packages provide development types, third-party dependencies, and the native platform binary; host integration executes the supplied checkout's source. Nothing installs or upgrades dependencies inside the harness.

Focused tests use controlled clocks/jitter and scripted local Responses upstreams. Host tests exercise native fallback, `/fresh`, installation/loading, and the real worker bridge. The terminal test uses native `PtySession` (ConPTY on Windows) and a VT screen parser to observe the real interactive footer while changing focus. No test requires paid upstream access or real multi-minute retry waits. The harness's full suite is not part of these commands.
