# CN LLM Helper

One local OMP extension for independent **`[Retry]`** bounded retries and **`[Turn100]`** conversation-limit protection. Tags match literal bracketed **display-name** text case-insensitively. Only `openai-responses` is protected, including Sol and Astra on Anyrouter, Xingchi, or another Responses provider; provider names do not activate anything.

## Install, update, and cut over

Use the supplied OMP installation; no harness update is required:

```sh
omp plugin disable anyrouter-helper
omp plugin disable xingchi-helper
omp install C:/projects/_llm/cn-llm-helper
```

Disable **both** previous helpers before loading this plugin. Their process-wide provider hooks must not compete. If a helper is loaded through a direct extension path instead of the plugin manager, remove its old extension entry yourself. Restart OMP after cutover.

The manifest loads `src/index.ts`. Local installation links this checkout: update the checkout with `git pull --ff-only`, then reload/restart OMP to apply source changes. This repository never automatically edits your installed plugins, models, credentials, native retry settings, fallback chains, or either old helper repository. To disable this extension:

```sh
omp plugin disable cn-llm-helper
```

## Model setup and independent tags

In your own model configuration, choose the protections through the display name and specify the separate summarizer:

```yaml
models:
  - id: your-responses-model
    name: "Sol [Retry] [Turn100]"
    api: openai-responses
    compactionModel: opencode-go/deepseek-v4.1-flash:high
```

This is a fragment, not a replacement provider definition. Keep your existing provider, endpoint, credentials, and model options. **Every protected model must use the separate, untagged `opencode-go/deepseek-v4.1-flash:high` compaction model.** The extension does not validate configuration or select summarizers at runtime; summarization remains native.

| Display name | Protection |
| --- | --- |
| `Sol [Retry] [Turn100]` | Bounded retry and turn protection |
| `Astra [turn100]` | Turn protection only; ordinary upstream errors remain native |
| `Sol [rEtRy]` | Bounded retry only; limit errors use the ordinary retry policy |
| `Sol` | Native behavior; no plugin tracker |

`[RETRY]` and `[TURN100]` work too. Identifiers, provider names, `[INF]`, and spaced variants such as `[ Retry ]` do not activate protection. Tagged unsupported transports stay native with a diagnostic, not an incompatible adapter. Model selection and native fallback re-evaluate tags at the next request without resetting retained history. Returning to a tagged model counts existing history, not a new zero.

## Retry timing, timeout, and native fallback

For `[Retry]` conversation requests:

- Each attempt has **three minutes to first meaningful output**. Headers, keepalives, and response-start metadata do not satisfy the watchdog. This is not a total generation timeout: output beginning in time can continue past three minutes.
- The recovery window starts at the **first upstream failure**, after the initial attempt. Main agents get ten minutes; all ordinary, nested, and worker-thread children get five minutes according to their actual role. These are **not total request-duration caps**: the initial first-output wait can precede the recovery window.
- One fixed deadline includes subsequent transport time and waits. Changing HTTP/error codes cannot renew it. Backoff is 10, 20, 30, 60, then 120 seconds repeatedly, with uniform ±20% jitter.
- Valid longer `Retry-After` or `retry-after-ms` values set a minimum wait, never extend the deadline or permit an early retry. An overlong wait stays cancellable until expiry; an in-flight retry aborts at the deadline.
- All eligible upstream failures before committed output qualify, including authentication/billing errors, network resets, malformed/empty output, and early stream errors. A bad credential can consume the full window deliberately; fix it rather than expecting a permanent-error classifier.
- The native Responses adapter still owns authentication, prepared options, and streaming. The plugin bounds its retry episode rather than stacking another HTTP retry budget.

Exhaustion returns OMP's public `RetriesExhausted` classification with the **real status and original useful diagnostic**, not a fabricated 429. Native OMP owns fallback selection, tried candidates, credential policy, context fit, shared cooldowns, and enabled/disabled retry settings. Configure an eligible native fallback chain yourself. No usable candidate or disabled fallback stops with the terminal error; there is no plugin rotation, wraparound, or renewed ordinary same-model window.

Fallback is **conditional**, not guaranteed: committed output, cancellation, credentials, and native special-error policy can veto or reroute it. Text or tool-call output already streamed is never replayed by this plugin. Native replay safety remains authoritative, including thinking/image categories.

## Retained model turns and automatic compaction

A model turn is **one retained successful assistant response**, whether text-only or containing one, three, or ten parallel tool calls. Individual tool executions, typed user prompts, failed/aborted responses, and transport attempts add no turns.

The count comes from active retained conversation history, respecting branch selection, reset boundaries, and native retained-history compaction boundaries. Retained entries before a compaction record still count when native history keeps them. Session opening/resume reconstructs the count without sending a provider request; no persistent counter ledger or wire-payload parser is used.

For `[Turn100]`, **95 or more retained turns** triggers one foreground compaction after the current tool batch, not inside an individual tool execution. An already-long resumed history is protected at the next active safe boundary, not by an unsolicited request on opening. Display and scheduling use the same cached count.

The first method is **Snapcompact**, then **Soft**, alternating according to actual recorded history. Recorded manual Snapcompact/Soft operations advance the same sequence; other methods and failed attempts do not. Resume and branch changes restore the sequence. Snapcompact failure tries Soft once. Soft failure is visible and cannot churn against unchanged history; manual compaction remains available.

Native token-based compaction stays enabled according to your own settings. Foreground maintenance uses native controlled abort/resume. Extension turn-end delivery is not an awaited mid-run barrier: a subsequent request can race the trigger, so the emergency recovery below remains the backstop. No extra maintenance scheduler or hidden forced-retention limit is added.

### Lazy refresh after compaction

Successful automatic, manual, or native recorded compaction marks the counter **awaiting refresh**. The tracker shows `Context compacted · waiting for next response`, not stale 95 or an invented zero. There is **no immediate recount or headroom validation**, and stale count cannot trigger a second compaction.

The **next successful assistant response**, including an automatic tool-loop response with no new typed prompt, recounts active retained history including itself. The refreshed result drives display and future threshold decisions. If it is still 95+, normal compaction logic applies; there is no second insufficient-headroom policy. Restart/resume performs a normal initial recount rather than restoring pending state.

Both Snapcompact and Soft keep a token-budgeted tail; neither promises fewer than ten messages or an immediate count below 95. The accepted design assumes successful native compaction normally creates headroom.

### One emergency limit recovery

An enabled `[Turn100]` request rejected with the upstream diagnostic token **`session_turn_limit_exceeded`** takes one emergency compaction recovery **before generic plugin retries**. It uses the current alternating method, including one Snapcompact-to-Soft fallback, and resumes through native continuation without scheduling a duplicate continuation.

The allowance belongs to the session's failure episode, not a provider request object: re-entry or `/fresh` does not grant another attempt. If compaction fails or continuation is rejected with the same limit again, plugin recovery stops and returns control to native policy, without another compaction or generic plugin patience window for that known-limit episode. A later successful assistant response renews the allowance for a future independent incident.

Without `[Turn100]`, the token is an ordinary upstream failure for `[Retry]`, or fully native when neither tag applies. The counter deliberately does not emulate the provider's hidden wire counter.

## Cancellation and many agents

Escape, parent cancellation, and native task deadlines take precedence over retry and maintenance. Cancellation stops transport/waits, cancels compaction through native signals, and does not create an unwanted continuation or fallback-triggering exhausted error. Committed output is not replayed to recover a limit error.

Main, ordinary, nested, and worker-thread sessions own independent counts, pending refresh, maintenance guards, failure episodes, and cancellation. `/fresh` can rotate provider identity without changing persisted session identity; routing uses the actual owning agent, not unknown-ID guesses. One child's cancellation does not cancel a sibling. Native credential blocks and model cooldowns can still affect several agents; the plugin adds no outage lock.

Recognizable side requests and native compaction calls bypass the long conversation retry loop. Keep the summarizer untagged.

## Focused-agent tracker

The interactive main extension owns **one native status entry**, showing the viewed agent's known state. Focus updates immediately; an unknown session clears the previous line rather than displaying somebody else's count. Children stay headless and still report activity through native reports/logs.

| State | Example |
| --- | --- |
| Both tags, main | `Turns 24/100 · Auto-compact at 95 · Retries enabled (10 min)` |
| Turn only | `Turns 24/100 · Auto-compact at 95` |
| Retry only, main | `Retries enabled · 10 min limit` |
| Both tags, retry wait | `Turns 24/100 · Retry 3 at 14:32 · Retry window ends 14:37` |
| Both tags, retry request | `Turns 24/100 · Retry 3 requesting · Retry window ends 14:37` |
| Compaction | `Turns 95/100 · Compacting with Snapcompact` (or Soft) |
| Compacted, pending refresh | `Context compacted · waiting for next response` |

Children use five minutes. Retry-only activity omits turn fields; pending-refresh state keeps a readable retry-enabled field when applicable. Success/terminal retry completion removes stale wait times. Neither tag hides the entry. Native extension-status visibility settings remain respected; there is no polling, per-second countdown, dashboard, duplicated native agent name, or status written into conversation context.

Compaction start, success, Snapcompact-to-Soft fallback, failure, emergency recovery/exhaustion, retries, and cancellation are observable in native reports/logs and appropriate warnings. Compaction success uses the completion tracker, not a chat message. Plugin diagnostics correlate session/agent/request with safe reason categories and real status where available; they do not log credentials, sensitive URLs, prompts, or raw payloads. Original failures remain available to native error reporting.

## Development and verification

Requires Bun ≥1.4.4. Install only this project's pinned development prerequisites:

```sh
bun install --frozen-lockfile
bun run check
bun run test:focused
bun run test:host
bun run test:pty
```

Tests resolve the adjacent **read-only** `../oh-my-pi` source checkout; set `OMP_TEST_HOST` for another local location of that supplied checkout. Installed packages supply development types, third-party dependencies, generated assets, and the native platform binary. Tests do not install or upgrade the harness.

Focused tests exercise lifecycle and native Responses behavior with controlled time, jitter, and scripted upstreams. Host tests cover native compaction/fallback, `/fresh`, installation/loading, and real worker-thread recovery. The terminal test uses native `PtySession` (ConPTY on Windows) and a VT screen parser to observe the actual combined footer while switching focus, retrying, compacting, and refreshing. No paid provider requests, real-minute waits, or whole external harness suite are required.
