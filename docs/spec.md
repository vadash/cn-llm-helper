# CN LLM Helper Specification

**Label:** `ready-for-agent`  
**Delivery:** Local specification; do not publish an issue.

## Problem Statement

Long-running OMP work on Xingchi and Anyrouter Sol/Astra models is interrupted by upstream errors and a provider conversation limit. Existing helpers retry indefinitely or cover only selected errors. That prevents OMP's configured fallback chain from taking over in a predictable time.

The provider limit is expressed as 100 model turns, not 100 individual tool calls. Parallel tools in one assistant response must not consume several turns in the plugin's counter. Main agents and many simultaneous subagents need independent protection, cancellation, and accurate status.

The replacement must be small, efficient, and easy to maintain. Avoid speculative validation, compatibility layers, elaborate state machines, and a general-purpose retry or monitoring framework.

## Solution

Build one local OMP plugin replacing both previous helpers. Enable bounded upstream retries with a case-insensitive `[Retry]` model display-name tag, and proactive conversation-limit compaction with an independent `[Turn100]` tag.

Retry all upstream failures before committed output, for up to ten minutes on a main agent or five minutes on a subagent after the first failure. At exhaustion, hand control back to OMP using its native transport-budget-exhausted classification, preserving the real error rather than inventing a 429. OMP remains responsible for fallback selection.

For turn protection, compact at 95 retained assistant responses, alternating Snapcompact and Soft. Recount lazily after the next assistant response rather than immediately validating compaction headroom. Show one readable status line for the agent the user is currently viewing.

## User Stories

1. As a user, I want one replacement plugin, so that two helpers cannot compete over the same provider hook.
2. As a user, I want `[Retry]` to enable bounded retries, so that I can opt models in without relying on provider names.
3. As a user, I want `[Turn100]` to enable turn-limit protection independently, so that either protection can be used alone.
4. As a user, I want tag matching to ignore case, so that `[retry]` and `[Retry]` behave identically.
5. As a user, I want untagged models to keep native OMP behavior, so that unrelated models are unaffected.
6. As a user, I want both Sol and Astra on Xingchi and Anyrouter supported through their OpenAI Responses transport, so that switching providers does not remove protection.
7. As a user, I want every upstream error eligible for bounded retry before committed output, so that inconsistent proxy error codes do not require a growing classifier.
8. As a user, I want the main agent to retry for ten minutes and subagents for five minutes, so that main work gets more patience while failing children release their task slots sooner.
9. As a user, I want changing upstream errors not to restart the deadline, so that recovery remains finite.
10. As a user, I want waits to back off and respect upstream retry timing, so that the plugin does not hammer an overloaded provider.
11. As a user, I want silent requests to fail after three minutes without first output, so that a stalled request does not wait for the native fifteen-minute watchdog.
12. As a user, I want exhausted retries to return control to native fallback, so that OMP can use my existing chain without another plugin recovery window on the same failed request.
13. As a user, I want an exhausted chain to end with a useful error, so that there is no infinite retry or provider-rotation loop.
14. As a user, I want native cancellation to stop requests and waits promptly, so that cancelled work does not continue in the background.
15. As a user, I want failures after committed text or tool output left to OMP, so that retries cannot duplicate output or tool effects.
16. As a user, I want each retained assistant response to count once, so that a response containing several parallel tools does not inflate the counter.
17. As a user, I want text-only assistant responses to count too, so that the count reflects the conversation rather than only tool use.
18. As a user, I want failed requests and transport retries not to add turns, so that an outage does not consume the displayed conversation allowance.
19. As a user, I want automatic compaction at 95 retained model turns, so that work has headroom before the provider's limit.
20. As a user, I want Snapcompact followed by Soft repeatedly, so that the existing compaction approach is preserved.
21. As a user, I want actual manual and automatic Snapcompact/Soft records to determine the next method, so that resume and manual maintenance preserve the sequence.
22. As a user, I want a failed Snapcompact attempt to try Soft once, so that a local archival failure does not immediately end recovery.
23. As a user, I want a lazy recount after compaction, so that the next assistant response refreshes the true retained count without an extra validation pass.
24. As a user, I want a restored count when opening or resuming a session, so that restarting does not reset protection to zero.
25. As a user, I want one emergency compaction attempt for a recognized turn-limit rejection, so that an unexpectedly long conversation can recover without a loop.
26. As a user, I want each main agent and subagent to own its state, so that one agent's retries, compaction, or cancellation cannot overwrite a sibling's state.
27. As a user, I want worker-thread and nested subagents covered too, so that protection does not disappear when concurrency increases.
28. As a user, I want a readable one-line tracker showing active protections and current activity, so that I can tell at a glance what the plugin is doing.
29. As a user, I want that tracker to follow the focused agent, so that I never see the main agent's count while viewing a child.
30. As a user, I want switching models or falling back to update the enabled protections, so that the tracker follows the selected model's tags without resetting retained history.
31. As a user, I want the README to explain the separate, untagged compaction model requirement, so that summarization does not acquire the protected model's retry behavior.
32. As a maintainer, I want native adapters, fallback, UI, and cancellation reused, so that the plugin does not duplicate OMP machinery.

## Implementation Decisions

### Scope and activation

- Implement one local plugin. Disable both old plugins at cutover; do not modify their repositories as part of this feature.
- Match the literal bracketed tags `[Retry]` and `[Turn100]` case-insensitively in the model display name. Tags are independent and provider-agnostic.
- Do not infer activation from provider identifiers, model identifiers, or the old `[INF]` tag.
- Supported protected transport is `openai-responses`, covering the configured Sol/Astra models. Leave other transports native; report an unsupported tagged transport without applying incompatible protection.
- Do not rewrite model definitions, credentials, native retry settings, fallback chains, or harness code.
- Keep constants for the retry windows, wait schedule, first-output watchdog, turn threshold, and emergency recovery cap together. Do not introduce a broad configuration framework.
- Use a small extension-lifecycle module and a provider-stream wrapper, with only helpers that simplify those interfaces. No hard line-count target, but no monolithic feature framework or speculative abstractions.

### Retry contract

- The protected request initially runs through the native Responses adapter, preserving prepared model options, authentication, streaming, and transport behavior.
- Use the exported native adapter directly when delegating from the provider hook. Calling the top-level hook-dispatching stream entry again would recurse.
- The plugin owns bounded retry for an eligible request. Set the native HTTP attempt budget to one where supported to avoid stacking independent HTTP retry budgets. Account for the adapter's replay-safe recovery when enforcing the outer deadline.
- Membership rule: all upstream HTTP failures, network failures, malformed or empty upstream responses, and upstream stream errors before committed output are retryable. Do not maintain a permanent-versus-transient status classifier. Authentication and billing failures may therefore consume the full window; this is deliberate.
- Local cancellation, unsupported transport, local plugin errors, and recognized turn-limit recovery are not generic upstream retry cases.
- Main-agent window: ten minutes. Every subagent, including nested and worker-thread children: five minutes.
- Start the recovery deadline at the first upstream failure. The initial attempt's duration is separate. Include every subsequent attempt and wait in the same window. Error-code changes and native re-entry must not reset it.
- Wait ten, twenty, thirty, then sixty seconds, then 120 seconds repeatedly. Apply uniform jitter of plus or minus twenty percent to the local delay. A valid longer `Retry-After` or `retry-after-ms` sets the minimum wait; it never extends the recovery deadline.
- Stop when the window expires, including during an in-flight retry. If the next permitted attempt would be after the deadline, do not send an early request; finish at deadline or cancellation, whichever occurs first.
- A successful response ends this recovery episode. A later failed conversation request gets a new window. A different model selected by native fallback gets its own window according to that agent's role.
- Use a three-minute first-output watchdog on each attempt. It covers waiting for the first meaningful response output, not merely HTTP headers or keepalive traffic. This is not a total generation timeout. The initial three-minute wait can precede the ten- or five-minute recovery window.
- Preserve streaming; do not buffer entire answers to make them replayable. Once text or tool-call output has been forwarded, stop plugin-level replay and preserve the partial result for OMP's own safety rules. Starting metadata alone is not committed output.
- Do not retry work cancelled by the user, parent task, session lifecycle, or native task deadline. Cancel waits and transport promptly using the request signal; never convert genuine cancellation into a fallback-triggering error.

### Exhaustion and native fallback

- On plugin deadline exhaustion before committed output, return a terminal error carrying OMP's `RetriesExhausted` classification. Preserve the actual upstream status when one exists and the useful original failure diagnostic. Do not synthesize status 429.
- This flag tells native recovery that the transport budget is spent. It must not open another ordinary same-model plugin retry window for that failed request.
- Fallback selection, tried-candidate tracking, credentials, context-fit checks, cooldowns, and enabled/disabled retry policy remain native OMP responsibilities.
- Native fallback is conditional, not guaranteed: disabled settings, no usable candidate, replay-unsafe output, cancellation, and special native error handling can prevent a switch. Preserve those rules rather than forging error evidence to bypass them.
- With no eligible fallback, stop and surface the terminal error. Do not implement provider rotation, an extra chain traversal, or infinite recovery.

### Turn counting and compaction

- A **model turn** is one retained successful assistant response, including text-only output or a response containing any number of parallel tool calls. It is not an individual tool invocation or a typed user prompt.
- Derive the count from the active retained conversation history, respecting the active branch, reset boundary, and the latest compaction's retained-history boundary. Do not count the entire transcript or simply count entries after the compaction record; retained entries may precede it.
- Failed or aborted assistant responses and transport retry attempts add zero. Do not build an outgoing-payload parser to reconcile uncommon provider-history differences.
- Count on session start/resume and after completed successful assistant responses. Model switches do not reset retained history. Display and scheduling use the same cached count.
- At 95 or more retained turns on a `[Turn100]` model, request foreground compaction through OMP's supported extension interface. Initiate it after the current tool batch, not inside individual tool execution. Use a single in-progress guard rather than a custom scheduling engine.
- Extension turn-end notifications are not a native awaited mid-run maintenance barrier. Reuse the established extension approach and OMP's controlled abort/resume behavior; do not promise that no next request can ever race the trigger. Emergency turn-limit recovery is the backstop.
- Choose Snapcompact first, then Soft, repeating. Reconstruct the next choice from the active branch's latest recorded Snapcompact or Soft compaction. Manual compactions count; other methods do not advance this sequence. A failed attempt alone does not advance it.
- If Snapcompact fails, try Soft once. If Soft fails, surface the failure; do not loop compaction on unchanged history. Manual compaction remains available.
- Assume a successful compaction creates headroom. No immediate recount, reduction test, second compaction because of a retained-count check, or outgoing-payload validation.
- After success, mark the cached count as awaiting refresh and show a completion state. The old cached 95 must not trigger compaction again while awaiting refresh.
- After the next successful assistant response, recount the current retained history, including that response, then update the tracker and use the fresh count for future scheduling. This includes automatic tool-loop responses; no new typed user prompt is required.
- If the refreshed count is again 95 or more, the normal next compaction decision applies. Do not add an insufficient-headroom policy beyond the agreed lazy count and ordinary threshold.
- Native token-based and manual compaction remain available. Recorded successful compactions also invalidate the displayed count until the next normal recount.

### Known turn-limit rejection

- For a `[Turn100]` model, recognize the upstream `session_turn_limit_exceeded` token in the provider error diagnostic. Do not build a catalogue of speculative text variants.
- This narrow case runs before generic `[Retry]` error handling. Request one emergency compaction recovery for that failed conversation request, using the current alternating method and Snapcompact-to-Soft failure fallback.
- Resume through the native extension continuation mechanism after successful emergency compaction. Do not schedule a second continuation in addition to OMP's own continuation.
- If compaction fails, or the provider rejects the recovery with the same limit error, stop plugin recovery and return control to OMP. Do not grant another compaction allowance merely because the resumed request was re-entered.
- A later successful assistant response ends the failure episode and permits one recovery for a future limit incident.
- Without `[Turn100]`, the limit rejection is an ordinary upstream error for `[Retry]`, or native behavior when neither tag applies.

### Session identity, roles, and request purpose

- Counts, selected compaction method, pending recount, in-progress compaction, emergency allowance, retry window, and cancellation belong to the individual agent/session or request as appropriate. Never store a single current-agent counter or retry controller in a process-wide provider-hook closure.
- Provider hooks are shared and worker-child streams execute through the main-thread hook. Route actual session identity and role correctly across that seam; coverage must not depend on children staying in the main thread.
- Use the supported agent identity at session lifecycle handlers. Do not classify unknown request IDs as subagents or assume a provider-session ID always equals the persisted session ID; `/fresh` can change the former.
- Keep retry state request-local wherever possible. Shared state exists only for routing and the currently viewed agent's tracker, not for a plugin-wide circuit breaker or coordinated provider rotation.
- Native credential blocks and selector cooldowns may affect several agents; the plugin must not promise isolation from native shared policy. Cancellation and plugin-owned mutable state must remain isolated.
- Setup requires each protected model to specify the untagged `compactionModel: opencode-go/deepseek-v4.1-flash:high`. Document this prerequisite in the README; do not add custom compaction-model selection or runtime configuration validation.
- Conversation retries apply to main and child conversation requests. Recognizable side requests and native compaction requests bypass the long plugin retry loop. Do not infer purpose from prompt text.
- The separate untagged compaction model removes the need to distinguish an ordinary summary call to a tagged model. Existing native role selection and side-request signals remain authoritative for titles, predictions, and probes; do not build a universal request-purpose classifier.

### Precedence and terminal states

Cancellation wins over every other action. Transport/tag eligibility is checked before protection. Recognized enabled turn-limit recovery precedes generic retry. Committed output prevents plugin replay. Retry exhaustion delegates to native recovery rather than restarting local recovery.

| Condition | Plugin action |
| --- | --- |
| Neither tag, or unprotected transport | Keep native behavior; no protected counter or retry window |
| Eligible `[Retry]` upstream failure before committed output | Start or continue the role-specific fixed recovery window |
| Error changes during the same window | Preserve deadline and advance the same backoff schedule |
| Valid longer server wait exceeds remaining window | Do not retry early or extend the deadline; remain cancellable |
| Successful response | End retry episode; update the normal turn count if enabled |
| Committed partial output followed by error | No plugin replay; pass partial failure to native handling |
| Request or parent cancelled | Abort transport/wait; preserve cancellation semantics |
| Recovery deadline expires | Return exhausted-budget error; let native policy consult fallback |
| Native fallback chooses another model | Re-evaluate tags and give that model a fresh role-specific window |
| No usable native fallback | Surface terminal failure; stop |
| Enabled count reaches 95+ | Start the next alternating compaction once |
| Successful compaction, before next assistant response | Mark count awaiting refresh; do not re-trigger from cached 95 |
| Next successful assistant response after compaction | Recount retained history; display and schedule from that result |
| Snapcompact fails | Try Soft once |
| Soft fails | Report failure; no repeated automatic attempt on unchanged history |
| First recognized enabled turn-limit rejection | One emergency compaction recovery |
| Same rejection after that recovery | Stop plugin recovery; return control to native policy |
| Main and children fail concurrently | Independent windows, counters, and cancellation; jitter spreads traffic |

### Tracker and observability

- Render one existing OMP status line, owned by the interactive main-session extension instance. Do not create a dashboard, widget collection, or per-second timer.
- Follow the currently viewed agent using the public view-change event. Subagent extensions are headless and cannot directly write the footer. Switching focus must replace or clear the old agent's status, never leave another agent's numbers visible.
- Re-render on relevant lifecycle, response, retry, compaction, and focus events. Focus changes use the selected agent's known state immediately. Model/tag changes refresh at the next request; do not poll or reset retained history.
- Before a selected agent's state is known, clear the previous tracker rather than invent a count or display zero as fact. Resume reconstructs the count through the normal session-start path.
- Both tags: `Turns 24/100 · Auto-compact at 95 · Retries enabled (10 min)`.
- Turn protection only: `Turns 24/100 · Auto-compact at 95`.
- Retry protection only: `Retries enabled · 10 min limit`.
- Retry wait with both tags: `Turns 24/100 · Retry 3 at 14:32 · Retry window ends 14:37`. Omit the turn field for retry-only models. Use a five-minute limit for subagents.
- During an actual retry attempt, say `Retry 3 requesting` rather than showing a past next-attempt time.
- During compaction: `Turns 95/100 · Compacting with Snapcompact`, or name Soft when selected.
- After successful compaction and before recount: `Context compacted · waiting for next response`; retain a readable retry-enabled field when applicable.
- Neither tag: hide the plugin status. Do not duplicate the agent name already shown by native focus UI.
- Emit retry attempts, recovery, exhaustion, compaction success/failure, and emergency recovery through existing native retry reporting and the plugin logger. Include agent/session correlation, attempt, real status when available, sanitized reason, and next retry/deadline when relevant. Do not log credentials, sensitive URLs, or prompt content.
- Compaction failures and unrecovered turn-limit rejections must be visible as warnings/errors through the existing notification/log surface. Successful compaction is observable through the completion status and log, not a chat message.
- Children report through the native retry observer and logs even when not focused. Status must never enter model context. Respect native settings that hide extension status lines.

## Testing Decisions

Use the two seams approved in the interview. Test externally observable behavior through those interfaces, not private maps, helper call counts, source text, or incidental layout.

1. **OMP extension lifecycle:** load the extension with controlled session histories and public lifecycle/compaction interfaces. Assert activation, turn counts, compaction selection, continuations, status, and cancellation. Include real host/worker-bridge coverage for behavior a fake context cannot establish.
2. **Provider stream wrapper with the native Responses adapter:** supply scripted upstream responses and streams, a controlled clock, deterministic jitter, and abort signals. Assert request attempts, timing bounds, native error classification, retained partial output, and fallback outcomes.

Required coverage:

- All four tag combinations, case-insensitive tags, untagged models, and tagged unsupported transport.
- Text-only responses, one tool, several parallel tools in one response, failed requests, active branches, retained pre-compaction entries, and resume.
- The 94-to-95 transition; Snapcompact then Soft; recorded manual compaction; Snapcompact failure followed by one Soft attempt; Soft failure without unchanged-history churn.
- Lazy recount: successful compaction does not scan immediately; stale 95 cannot re-trigger; the next automatic assistant response refreshes the retained count and determines the next threshold decision.
- Generic retry for 400, 401, 403, 429, 500, 502, 503, 504, transport reset, and malformed/empty upstream output; changing errors must not reset the deadline.
- Ten-minute main and five-minute child windows, nested children, jitter bounds, server delay, a server delay longer than the remaining window, expiry during a wait, and expiry during a request.
- Three-minute initial first-output failure, keepalive-only traffic, HTTP headers without output, a legitimate first output before expiry, and no conversion into a total response timeout.
- Cancellation during an attempt and during a wait; parent cancellation; shorter native task timeout; no surviving retry after cancellation.
- Failure after committed text and after tool-call output: no plugin replay or duplicated side effects.
- Native `RetriesExhausted` integration: eligible fallback happens without a second ordinary same-model retry, no candidate stops, disabled fallback stops, and real status is preserved rather than changed to 429.
- One emergency limit recovery, repeated rejection stopping recovery, compaction failure, no double continuation, and allowance renewed by later successful output.
- Concurrent main and children, worker-thread children, `/fresh` provider-session ID changes, and cancellation of one child without cancelling siblings. Do not substitute unknown-ID heuristics for role coverage.
- Focus main to child to another child and back; counts, retry windows, both/one/no tags, unknown state, native fallback model changes, compacting, and pending recount. Verify the actual TUI surface with a PTY, not only calls to `setStatus`.
- Separate untagged summarizer remains native; recognizable side requests bypass the long retry window.

Prior art: the previous Xingchi helper's extension-host tests, retained-history counting, and alternating-compaction helpers; the previous Anyrouter helper's direct native-adapter delegation, stream retry/cancellation tests, and retry diagnostics; OMP's native exhausted-transport fallback tests. Reuse useful patterns, not their infinite-retry policies or unsupported session-ID assumptions.

Use fake time and scripted local upstreams rather than waiting real minutes or sending paid requests. At cutover, tests in this project must assert the new contract; do not import obsolete infinite-retry expectations or edit unrelated tests in the reference repositories.

## Out of Scope

- Modifying or upgrading the OMP harness.
- Publishing an issue, package, or marketplace entry as part of this specification task.
- Editing either previous plugin repository, model configuration, credentials, or fallback chains.
- Infinite retry, plugin-side provider rotation, a shared circuit breaker, or a retry coordination scheduler.
- General support for protected transports other than OpenAI Responses.
- Automatic configuration repair, legacy tag aliases, or compatibility shims for older harness versions.
- A permanent-error classifier or speculative provider-error catalogue.
- An outgoing-payload parser, exact emulation of the provider's hidden turn counter, or immediate compaction headroom validation.
- A custom compaction strategy, forced below-ten-message retention, or a promise that successful native compaction always reduces the retained count below 95.
- Guaranteed fallback after committed output or in conflict with native special-error policy.
- A new dashboard, background polling, per-second countdown, custom cancellation command, or model-visible progress messages.
- Persisting or resuming pending retry timers across restarts. Opening a session alone must not send provider requests.
- New ADR files or a duplicate glossary for this feature. Behavior belongs in this specification; use the existing model-turn distinction.

## Further Notes

### Local reference locations

These paths are intentionally recorded for implementation handoff. The harness is read-only and sufficiently fresh: use this checkout rather than fetching newer source or doing external harness research.

| Reference | Local path | Purpose |
| --- | --- | --- |
| Current project | `C:/projects/_llm/cn-llm-helper` | Implement the replacement here |
| OMP harness | `C:/projects/_llm/oh-my-pi` | Read-only extension, adapter, worker, focus, compaction, and fallback contracts |
| Previous plugin 1 | `C:/projects/_llm/anyrouter-helper` | Retry wrapper, native adapter delegation, diagnostics, and tests |
| Previous plugin 2 | `C:/projects/_llm/xingchi-helper` | Retained-turn count, compaction sequence, lifecycle, and tests |
| User model list | `C:/Users/vadash/.omp/agent/models.yml` | Existing providers, models, compaction model, and transport compatibility; do not reproduce secrets |
| Session transcripts | `C:/Users/vadash/.omp/agent/sessions` | Historical upstream errors and main/child behavior |
| Captured HTTP 400 requests | `C:/Users/vadash/.omp/logs/http-400-requests` | Structural evidence about rejected Responses payloads; avoid copying request content or secrets |

### Evidence and implementation constraints

- A captured Xingchi Astra error says: `This conversation has reached 100 model turns` with `param=session_turn_limit_exceeded`. Rejected requests contain widely varying numbers of individual tool calls, supporting response-group counting rather than individual-call counting. Do not rely on the previous spec's uncorroborated 144-call example.
- Exact wire-segment counting is approximate: inspected rejected payloads include cases at 100 and 101 segments. The plugin deliberately uses retained successful assistant responses, a 95-turn trigger, and one emergency recovery instead of emulating the server.
- Both native Snapcompact and Soft preserve a token-budgeted recent tail. Neither promises fewer than ten messages. The accepted design assumes normal successful reduction and updates its counter lazily.
- Returning a plain 429 is not an immediate-fallback contract. Native `RetriesExhausted` handling is the intended handoff, subject to native classification, credential, and replay-safety policy.
- Provider hooks are process-wide; worker-subagent hooks execute on the main thread, while extension lifecycle state belongs to each session's realm. The exported native Responses adapter supports composing the provider payload callback, but the provider hook does not directly receive the owning extension's agent role. Implementation must prove correct identity/role propagation without a harness patch or silently excluding worker children.
- Extension footer text is not automatically rebound when focusing a child. The main extension must explicitly switch its one status entry on the view-change event. Matching viewed persisted identity to provider-request identity must account for `/fresh`; do not show another agent's cached data on a failed lookup.
- Native task/runtime and provider in-flight limits still apply. A retrying child occupies its task slot; an explicitly configured provider concurrency cap may also keep its slot occupied across waits. Do not introduce a second scheduler to change this.
- Keep the README practical: install/cutover instructions, the two tags and supported transport, the untagged compaction-model prerequisite, retry timing and cancellation, native fallback prerequisites, and the meaning of the one-line tracker.
