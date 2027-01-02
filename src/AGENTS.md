# Extension contracts

[protection.ts](protection.ts) owns model tags and retry limits. Match `[Retry]`, `[Turn100]`, `[Buffer]` and `[Codex]` independently in the display name, ignoring case. Never infer them from IDs, providers or `[INF]`. Untagged models stay native, even on a hooked provider. Warn on tagged non-Responses transports and leave them native.

`[Codex]` supports generation headers on custom Anyrouter and Xingchi Responses providers; built-in OpenAI/Copilot identity overrides are outside its scope. Remote compaction stays native. Preserve valid supplied identity and OMP parent-cache affinity. Generate missing turn metadata once per stream invocation, reuse it across retries, and keep installation identity per extension instance without persistence. Share one cancellably awaited, two-second local CLI version probe; cache success or `0.156.1` fallback. Windows process-tree cleanup has a separate one-second bound and reports sanitized failures without delaying generation. Missing owning session ID stays native with one warning per model. Never log CLI output or credential-bearing diagnostics.

## Request ownership

Provider hooks run on main, even for workers. Route by the owning session’s persisted ID and actual agent role, not the last hook registration or provider session ID (`/fresh` can rotate it). Unknown routes stay native. Strip `PAYLOAD_ROUTE` before transmission. Use native signals, not prompt text, to bypass side requests and compaction.

Keep deadlines and cancellation per request, turn state per session. Share only routing and status. User, parent, shutdown and task cancellation take priority: stop transport, waits and maintenance without fallback or unwanted continuation. Never cancel siblings.

## Delivery and replay

In [retry.ts](retry.ts), call the native adapter directly; the top-level dispatcher would recurse. Preserve auth and prepared payload callbacks. With `[Retry]`, limit HTTP attempts to one per try and retry all upstream failures before committed output, including auth, billing, malformed or empty responses, but not local errors. Without `[Retry]`, keep native retries for ordinary failures, even with `[Turn100]` or `[Buffer]`.

- Stream immediately by default. Never replay committed text or tool calls; pass live partial failures to OMP.
- With `[Buffer]`, [buffer.ts](buffer.ts) holds one response until the terminal status, content and completed calls validate. Drop failed output, not its usage. Never replay possible hosted effects, truncated output or local capacity failures. Update focused progress on incoming events, not a polling timer.

## Retry timing

[Timing](timing.ts) applies one `[Retry]` window to both native recovery and extension retries. Native polling consumes time but must not advance backoff.

- Allow three minutes per attempt to first meaningful output. Headers, keepalives and start metadata don’t qualify. This is not a generation timeout. The initial wait can precede the retry window.
- The first failure starts one deadline: ten minutes for main, five for any child. Include waits, native recovery and in-flight retries. Changing errors or re-entering the same failed request cannot renew it. Success ends the episode; a different fallback model gets its own window.
- Wait 10, 20, 30, 60, then 120 seconds repeatedly, with uniform ±20% jitter. Longer valid `Retry-After` or `retry-after-ms` values are floors. If too long, wait cancellably until expiry; never retry early or extend the deadline.
- At expiry abort outstanding work. Before committed output, return `RetriesExhausted` with the real status and diagnostic, never a synthetic 429. OMP alone decides fallback, including eligibility, shared cooldowns and replay safety. Disabled or unusable fallback means stop.

## Turns and recovery

[RetainedHistory](turns.ts) counts successful assistant responses retained on the active branch, not prompts, attempts or tool calls. Text and parallel tools each count as one response. Respect resets and `firstKeptEntryId`, which can precede the compaction record. Rebuild on resume without sending requests or restoring timers. Model changes affect tags, not history.

In [index.ts](index.ts), trigger one foreground compaction at 65+ after the tool batch. Never await it inside a callback that blocks the loop: native abort can wait for that same loop. A request can race `turn_end`.

- Read native plugin settings on session start/switch and before each agent run. With `snapcompact` disabled (default), use only Soft for threshold and emergency compaction. With it enabled, start with Snapcompact, then alternate with Soft based on the latest recorded method on this branch, including manual compactions. Ignore unrelated methods and failed attempts. If Snapcompact fails, try Soft once. Warn on Soft failure and block automatic repeats on unchanged history. Keep manual and native token compaction available.
- After any recorded compaction, show pending refresh. Neither method guarantees headroom. Don’t recount, infer zero or retrigger from stale data. The next successful response, even in a tool loop, counts itself in the refreshed history. Use that count for both display and the normal threshold.
- With `[Turn100]`, handle the upstream `session_turn_limit_exceeded` token before generic retries, subject to cancellation and replay safety. Start emergency foreground compaction at `turn_end`, before native `agent_end` retry/fallback routing; never await it in the notification. Allow one emergency compaction using the same method rules and exactly one continuation. Failure or repeat rejection returns control to OMP, not another retry window. Only a later successful response renews the allowance. Without this tag, use ordinary policy.

## Focus and diagnostics

[Session status](state.ts) must preserve in-flight retry and buffering progress across a late worker `turn_end`. A newer request, fallback or shutdown retires the old request: its updates and completion must not change the new status. Finishing the current request clears progress, not turn history.

Only interactive main writes the native status line. On `agent_view_changed`, immediately show the viewed session or clear unknown/untagged state. Refresh tags on the next request. Distinguish retry wait time from requesting, show the deadline, and replace stale counts with the compaction method or pending refresh. Respect hidden status; no polling or chat updates.

Report retries through OMP even for unfocused children. Log recovery, cancellation, exhaustion and compaction outcomes with session/agent IDs, attempt, timing, real status and sanitized reasons where applicable. Warn on unrecovered limits. Never log prompts, payloads, credentials or sensitive URLs.
