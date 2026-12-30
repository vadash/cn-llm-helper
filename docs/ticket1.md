# 01: Bounded retries with native fallback and a focused-agent retry tracker

**Blocked by**: None (can start immediately)  
**Label**: `ready-for-agent`  
**Source specification**: [CN LLM Helper Specification](./spec.md)  
**Next ticket**: [02: Turn-limit compaction and combined tracker](./ticket2.md)

## What to build

Deliver an installable local OMP plugin that enables bounded upstream retries through the case-insensitive `[Retry]` model display-name tag. It must work for main agents, ordinary and nested subagents, and worker-thread children; preserve streaming and cancellation; hand exhausted requests back to native fallback; and show readable retry state for the agent currently in view.

This is a complete vertical slice: plugin installation, provider interception, role/session routing, retry behavior, native recovery integration, visible status, tests, and the relevant README instructions. Do not leave role propagation, worker coverage, native fallback proof, or status rendering for the second ticket.

The project currently contains documentation, not an implementation. Create only the package and checks needed for this slice. There is no prefactoring phase and no need to modify the two reference plugins.

### Product constraints

- Simplicity is a primary requirement: no speculative validation, permanent-error taxonomy, compatibility framework, global outage controller, or custom scheduler.
- Correctness at real harness seams matters more than imitating the previous plugins' internal structure. Reuse their useful patterns, not their infinite-retry policies.
- Protect only OpenAI Responses models explicitly tagged `[Retry]`. The initial targets are Sol and Astra on Anyrouter and Xingchi, but provider names must not control activation.
- Keep the harness read-only. Do not upgrade it, fetch a newer checkout, or solve missing plugin behavior with a harness patch.
- Keep credentials, model definitions, fallback chains, and native retry settings owned by the user. Installation instructions must explain disabling the old plugins, not automatically edit the user's setup.

### Activation and native adapter delegation

- Match the exact bracketed display-name tag `[Retry]` case-insensitively. `[retry]` activates the same protection.
- Do not activate from `xingchi`, `anyrouter`, a model identifier, or the old `[INF]` tag. Preserve untagged behavior, including models sharing an intercepted provider.
- Supported protected transport is `openai-responses`. A tagged unsupported transport remains native and receives a useful diagnostic; do not route it through an incompatible adapter.
- Delegate directly to the exported native Responses adapter, preserving prepared options, authentication, context, and streaming behavior. Re-entering the top-level provider-hook dispatcher would recurse.
- Suppress the native HTTP attempt budget to one where supported so the plugin owns retry timing. Native Responses has additional replay-safe recovery behavior: the outer deadline must still bound the entire retry window, not merely plugin sleeps.
- `[Turn100]` is implemented by Ticket 2. In this ticket it must not accidentally enable retries. Ticket 2 will add a narrow turn-limit recovery override before generic retry handling.

### Retry behavior and timing

An eligible upstream failure before committed output starts or advances one fixed recovery episode:

- Main agent: ten minutes from the first upstream failure.
- Every subagent, including nested and worker-thread children: five minutes from the first upstream failure.
- Initial attempt time is separate. A stalled initial request can spend its three-minute first-output budget before the recovery clock starts.
- The deadline includes all subsequent attempts, transport time, and waits. Changing from 429 to 503 to a connection reset does not reset it. Native re-entry for the same failed request must not start another window.
- Wait ten, twenty, thirty, then sixty seconds, then 120 seconds repeatedly. Apply uniform plus-or-minus-twenty-percent jitter to each local delay.
- Honor a valid longer `Retry-After` or `retry-after-ms` as the minimum wait. It cannot extend the deadline. If the next allowed retry is past the deadline, remain cancellable until the deadline rather than retrying early.
- Abort an in-flight retry at deadline. Do not let a native watchdog or nested retry budget extend the plugin's recovery episode.
- Success ends the episode. A later failed conversation request gets a new window. A different model chosen by native fallback gets a new window according to the owning agent's role.
- Do not persist retry timers or resume requests merely because the user opens or resumes a session.

Treat all upstream HTTP failures, network failures, malformed/empty responses, and pre-commit upstream stream failures as retryable. This deliberately includes authentication and billing responses; a bad key can use the whole window. Do not maintain a permanent-versus-transient classifier.

Local plugin bugs, unsupported transport, and genuine cancellation are not upstream retry cases. In Ticket 2, recognized enabled turn-limit recovery will also take precedence over this generic rule.

### Three-minute first-output watchdog and replay safety

- Apply a three-minute watchdog to each attempt's wait for first meaningful output. HTTP headers and keepalives alone do not satisfy it.
- It is not a total generation timeout. A response that begins in time may continue past three minutes.
- Preserve live streaming. Do not buffer an entire answer merely to make it replayable.
- Once text or tool-call output has been forwarded, stop plugin-level replay. Preserve the partial response and let OMP enforce its own replay-safety rules.
- A start/metadata event alone does not constitute committed output. Do not tighten or rewrite native recovery policy for other output categories without evidence from the adapter contract.
- Combine request cancellation with plugin deadline/watchdog cancellation without confusing their causes. A user or parent abort remains cancellation; a watchdog failure before output is an eligible upstream failure.
- Cancelling during a request or sleep must stop promptly. Do not leave retry producers, timers, or transports running after the caller has stopped waiting.

### Exhaustion and native fallback

- At recovery expiry before committed output, return a terminal error with native `RetriesExhausted` classification and the real upstream status when available.
- Preserve the useful original failure diagnostic. Do not fabricate a 429, strip meaningful diagnostics just to force routing, or replace a user abort with an error.
- Use the public error-classification interface rather than hardcoded flag numbers. The harness exports error helpers through its error subpath.
- Native fallback, not the plugin, chooses the next model. Native code controls candidate order, tried candidates, credentials, context fit, shared cooldowns, and enabled settings.
- Prove that ordinary exhausted transport handling consults eligible fallback without reopening the same model's plugin window.
- No usable candidate or disabled fallback means the request stops with a useful error. There is no plugin-side chain traversal, wraparound, or infinite retry.
- Do not claim all errors guarantee fallback. Cancellation, committed output, and special native error categories can veto or reroute recovery; preserve native semantics.

### Identity, roles, and many agents: solve this in this ticket

This is the main integration risk. A provider hook is not a per-agent closure:

- Provider hooks are process-wide. Their most recent registration must still serve all active sessions correctly.
- Worker-child provider hooks execute on the main thread; the worker's session lifecycle handlers and module-local maps live in the worker realm.
- Supported extension context contains the actual `main`/`sub` identity, but the provider hook does not directly receive that owning context.
- Request options cross the worker link as supported data/functions/signals. A plain module-level map populated only by main-thread lifecycle handlers is not enough for worker children.
- Do not classify an unknown request ID as a subagent. That misclassifies auxiliary requests and main requests after provider-session changes.
- Do not assume persisted session identity always equals the provider request's session identity. `/fresh` can rotate the latter while the former remains stable.
- Establish the smallest plugin-only route preserving actual role and the identities needed for request ownership and viewed-agent status. If using composed payload callbacks to convey internal data, remove it before the native adapter sends the wire payload; no internal role fields or secrets may leak upstream.
- Direct delegation to the exported native adapter is available; do not mistake the lack of a chainable top-level provider hook for the lack of any composable callback seam.
- Demonstrate the chosen route through the real worker bridge and `/fresh`, not solely through a fake context. Do not solve it by disabling workers, assuming low concurrency, changing all budgets to ten minutes, or editing the harness.
- Keep deadlines/controllers request-local where possible. One child's cancellation must not clear a sibling's state or unregister its provider hook.
- Native credential blocks and selector cooldowns can be shared. Plugin-state isolation does not mean suppressing native shared policy.

Recognizable side requests and native compaction requests bypass the long conversation retry loop. Use existing routing signals, not prompt inspection. Setup assumes a separate untagged compaction model; there is no requirement to invent a universal purpose classifier or custom summarizer selection.

### One-line focused-agent tracker

Use the existing extension status surface. The main interactive extension owns one status entry; subagent extensions are headless and cannot write the footer themselves.

- Normal retry-only state: `Retries enabled · 10 min limit`, or five minutes for a child.
- Waiting: `Retry 3 at 14:32 · Retry window ends 14:37`.
- Attempt in progress: `Retry 3 requesting · Retry window ends 14:37`.
- Restore enabled status after success. Surface exhaustion/failure through native reporting and logs rather than leaving a stale next-retry time.
- No `[Retry]`: hide the retry status. Do not display a turn counter yet.
- Use the public `agent_view_changed` event to replace the line when focus moves main to child to another child and back. The event is emitted on the main runner and carries viewed session identity.
- Native focus retargets core facts, not extension hook text. Explicitly render the selected agent's known state or clear the old line when no state is known. Never guess zero or show the main agent's state over a child.
- Re-evaluate model/tag activation on the next request after model selection or native fallback. No polling or per-second countdown. A focus change uses known state immediately.
- Respect native settings hiding extension status. Do not duplicate agent names already shown in the native focus UI, create a dashboard, or insert status into model context.
- Emit attempt, recovery, exhaustion, and cancellation diagnostics using native retry reporting and the plugin logger. Correlate by agent/session/request as appropriate; include attempts, genuine status when available, sanitized reason, next retry time, and deadline.
- Do not log credentials, sensitive URLs, prompts, or raw request bodies. Unfocused children still have native retry reports and logs.

### State and precedence checklist

| Situation | Required behavior |
| --- | --- |
| Untagged or unsupported transport | Native behavior; no retry window |
| First eligible upstream failure before committed output | Start the correct role-specific window |
| Different upstream error during that episode | Same deadline; next backoff step |
| Server delay beyond remaining window | No early retry and no extension of deadline |
| Request succeeds | Clear episode; show enabled state |
| Output committed, then failure | Pass partial failure through; no local replay |
| Caller/parent/task cancellation | Cancel transport and waits; no fallback conversion |
| Three-minute first-output watchdog expires | Eligible failure unless caller cancelled first |
| Recovery deadline expires during request or wait | Stop and emit exhausted-budget error |
| Native fallback picks another tagged model | Fresh window with the same actual role |
| No fallback, or disabled fallback | Terminal error; no repeated same-model plugin episode |
| Concurrent main/children, including workers | Independent plugin state and cancellation |
| Focused identity has no known state | Clear previous status rather than display another agent's data |

### Tests and verification owned by this ticket

The approved seams are the OMP extension lifecycle and the provider wrapper using the real native Responses adapter. Use controlled time, deterministic jitter, scripted local upstreams, and isolated fixtures. Assert consumer-visible behavior, not private map shapes or source-text patterns.

Required cases:

- Case-insensitive tag activation; untagged models sharing the provider; provider name alone; `[INF]`; `[Turn100]` alone; unsupported tagged transport.
- HTTP 400, 401, 403, 429, 500, 502, 503, 504; network reset; malformed/empty upstream response; mixed errors within one unchanged deadline.
- Main ten-minute and child five-minute windows; nested and worker children; deadline during sleep and during a live request; new episode after success; fresh window on native fallback.
- Full delay schedule, jitter bounds, valid server minimum wait, server delay beyond deadline, and cancellation while respecting that delay.
- Three-minute wait with no headers; headers without output; keepalives only; output before timeout; continuing generation after first output; no orphaned producer after timeout/cancel.
- Cancellation during wait and during an attempt, parent cancellation, shorter native task timeout, sibling survival.
- Partial text and partial tool-call output followed by failure: no plugin replay or duplicated tool effects.
- Real native fallback integration: exhausted primary to eligible fallback without a second ordinary same-model attempt; absent/disabled fallback terminates; actual status preserved; genuine abort does not trigger fallback.
- Worker-thread request ownership and role, simultaneous agents, `/fresh`, recognizable side-request bypass, and an untagged compaction summarizer left native.
- Focus main/child/child/main, unknown state, tagged-to-untagged fallback, retry attempt versus retry wait, and correct child limit.
- Actual TUI status rendering/focus through a PTY, not only assertions that `setStatus` was called. Do not use paid upstream requests or real multi-minute waits.

Create the project's minimal static-check and focused-test commands. Verify this slice after its final edit with those checks and the relevant real host/PTY integration cases. Do not run the reference harness's whole test suite or require edits there. Keep tests for this ticket green before Ticket 2 starts.

### README and local handoff

Document local installation, disabling both old plugins at cutover, `[Retry]`, supported transport, timing, cancellation, native fallback prerequisites, status wording, and the untagged compaction-model prerequisite. Do not automatically change the user's installed plugins or configuration just to demonstrate the slice.

Each protected model is assumed to specify `compactionModel: opencode-go/deepseek-v4.1-flash:high`, with that summarizer untagged. State this in the README; no runtime configuration validator or summarizer router.

Read the local full spec before implementation. Reference locations are recorded here because a fresh implementing session will not have the interview:

| Reference | Local location | Use |
| --- | --- | --- |
| New plugin project | `C:/projects/_llm/cn-llm-helper` | All production changes and new tests belong here |
| Full spec | `C:/projects/_llm/cn-llm-helper/docs/spec.md` | Complete behavior, reference evidence, and scope |
| OMP harness | `C:/projects/_llm/oh-my-pi` | Strictly read-only; sufficiently fresh; no external update research |
| Previous Anyrouter plugin | `C:/projects/_llm/anyrouter-helper` | Direct native adapter delegation, stream cancellation, retry reports, sanitization, and tests |
| Previous Xingchi plugin | `C:/projects/_llm/xingchi-helper` | Extension lifecycle, subagent behavior, tests, and later compaction patterns |
| Model list | `C:/Users/vadash/.omp/agent/models.yml` | Confirm configured Sol/Astra transports and summarizer; never reproduce credentials |
| Sessions | `C:/Users/vadash/.omp/agent/sessions` | Real structured upstream errors, retries, native fallback, and child transcripts |
| Rejected request captures | `C:/Users/vadash/.omp/logs/http-400-requests` | Structural error evidence only; protect sensitive contents |

Useful harness areas to locate by behavior: provider-hook registration; exported built-in adapters; Responses payload replacement; error classification and `RetriesExhausted`; native retry/fallback; worker registry mirror; session/provider identity rotation; agent-view changes; extension status rendering. Native tests already cover exhausted transport walking fallback. Reuse that contract rather than introducing a different one.

No issue-tracker publication, harness patch, legacy-tag compatibility, global retry controller, full-answer buffering, turn compaction implementation, or separate cleanup ticket belongs in this slice.

## Acceptance criteria

- [ ] The local plugin installs and loads against the supplied read-only harness; project checks and focused test commands exist and pass.
- [ ] Only case-insensitive `[Retry]` on supported OpenAI Responses models enables retry; untagged/other-transport models keep native behavior.
- [ ] All specified upstream errors retry within one fixed ten-minute main or five-minute child window; changing errors cannot renew it.
- [ ] Backoff, jitter, server minimum waits, deadline during sleep, and deadline during a request obey the contract under deterministic time.
- [ ] Three-minute first-output protection covers silent/keepalive-only attempts without imposing a total generation timeout.
- [ ] Cancellation stops waits and transport promptly, preserves native abort semantics, and leaves siblings unaffected.
- [ ] Committed text/tool-call output is never replayed by the plugin.
- [ ] Exhaustion preserves real status and diagnostics, uses native `RetriesExhausted`, and reaches eligible native fallback without another ordinary same-model plugin episode; no/disabled fallback stops.
- [ ] Correct roles and identities are demonstrated for main, nested children, real worker-thread children, concurrency, and `/fresh`, without unknown-ID guesses or harness changes.
- [ ] Recognizable side requests bypass the long loop; the configured untagged summarizer remains native.
- [ ] A readable single-line retry tracker follows the focused agent, shows its real window/activity, hides for untagged state, and never leaks another agent's status.
- [ ] Native retry reports and sanitized logs make unfocused child retries and terminal outcomes observable without model-visible chatter.
- [ ] Real native adapter/fallback and worker-bridge integration checks pass; the actual TUI tracker/focus has PTY proof.
- [ ] README setup, old-plugin disable instructions, compaction-model prerequisite, retry limits, fallback conditions, and cancellation/status behavior are documented.
- [ ] The harness, both old plugin repositories, user model list, and fallback configuration remain unmodified; no feature is deferred to Ticket 2 except turn protection and its combined tracker fields.
