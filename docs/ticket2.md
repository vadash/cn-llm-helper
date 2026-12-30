# 02: Turn-limit compaction, lazy recount, and the combined focused-agent tracker

**Blocked by**: [01: Bounded retries with native fallback and a focused-agent retry tracker](./ticket1.md)  
**Label**: `ready-for-agent`  
**Source specification**: [CN LLM Helper Specification](./spec.md)

## What to build

Extend the working plugin from Ticket 1 with independent case-insensitive `[Turn100]` activation, retained assistant-response counting, automatic compaction at 95 turns, Snapcompact/Soft alternation, lazy recount, and one emergency compaction recovery for the provider's known turn-limit error. Extend the existing single-line focused-agent tracker to explain turn protection and combined retry/compaction activity.

This is a complete vertical slice: real session history to counting, compaction and continuation, error precedence over the existing retry wrapper, main/worker-child state isolation, readable focused status, tests, and complete user documentation. Do not create a second plugin, a separate counter framework, or a later UI/integration cleanup ticket.

Ticket 1 must already have proved native adapter delegation, correct main/child role routing including workers and `/fresh`, bounded retries, native fallback handoff, cancellation, and the retry tracker. Reuse those seams and keep their behavior green. Read the full specification; the contract below preserves the interview decisions needed for a fresh implementing session.

### Product constraints and independent tags

- KISS is an explicit requirement. Assume successful native compaction normally creates headroom. Do not add immediate retained-count validation, a payload parser, forced retained-message limits, or a complex compaction scheduler.
- `[Turn100]` matches the literal bracketed display-name tag case-insensitively. It does not depend on provider name or `[Retry]`.
- Preserve Ticket 1's independent `[Retry]` behavior. Both tags, either tag, or neither are valid configurations.
- Supported protected transport remains OpenAI Responses. Do not expand transport scope or activate from the old `[INF]` marker.
- A selected model change or native fallback re-evaluates enabled protections on the next request, but must not reset the session's retained conversation history.
- The harness and both previous helper repositories are reference material, not edit targets. No model-config rewrite, native retry setting change, or fallback-chain management.

### What a turn means and where to count

A model turn is one retained successful assistant response. Count a text-only response once. Count a response containing one, three, or ten parallel tool calls once. Do not count individual tool invocations, typed user prompts, failed requests, aborted responses, or transport attempts as turns.

- Derive the number from active retained conversation history, not total file length, an increment-only lifetime counter, or entries merely following a compaction record.
- Respect the active branch and reset boundary. Native compaction can retain original entries whose IDs occur before the compaction record; use the retained-history boundary.
- Count on initial session load/resume and after successful assistant responses. A text response and an automatic tool-loop response use the same rule.
- Display and compaction scheduling share the same cached count. Do not maintain separate counters for UI and control flow.
- Reconstruct state from existing history instead of inventing a persistent counter ledger. Resuming a session alone must not send provider requests.
- Deliberately do not emulate the provider's hidden wire counter. Retained successful assistant responses plus a threshold margin and one emergency recovery is the accepted approach.

### Automatic compaction at 95 and method selection

- On `[Turn100]` models, reaching 95 or more retained model turns schedules the next compaction after the current tool batch, never inside execution of an individual tool.
- Use OMP's public foreground compaction interface and established controlled abort/resume behavior. Keep one in-progress guard; do not create a generic maintenance scheduler.
- The extension's turn-end listener is not an awaited native mid-run barrier. Do not compact while holding a request callback that the loop itself awaits: foreground abort can wait for that loop and deadlock. The existing extension approach plus known-limit recovery is the intended basis; do not promise that every next request is prevented from racing the trigger.
- First method is Snapcompact. Next is Soft. Continue alternating based on actual recorded compaction history.
- On resume/branch change, find the latest recorded Snapcompact or Soft method in the active branch and choose the other. With neither recorded, choose Snapcompact.
- Manual Snapcompact/Soft operations advance the same sequence. Other methods do not advance it. An attempt that fails without recording a compaction does not advance it.
- Snapcompact failure tries Soft once. Soft failure is visible and must not restart the same automatic attempt repeatedly against unchanged history. Manual compaction remains available.
- Keep native token-based compaction available; do not disable it or take over all maintenance policy.

### Lazy recount: the accepted compaction lifecycle

The user explicitly accepts one assistant-response delay in the refreshed counter. This is required behavior, not an optimization to replace with eager validation:

1. Cached retained count reaches 95; start the selected compaction once.
2. Successful compaction marks the cached count as awaiting refresh. Do not recount immediately, validate reduction, or force another compaction because of the old count.
3. Show `Context compacted · waiting for next response` rather than treating stale 95 or an invented zero as the current count.
4. The next successful assistant response, including an automatic tool-loop response, causes a fresh retained-history count including that response.
5. Display that result and use it for later threshold decisions. No new typed user prompt is necessary.
6. If that fresh count is 95 or more, ordinary next-compaction logic applies. Do not add a second insufficient-headroom policy.

Recorded successful manual/native compaction also invalidates the displayed count until the next normal recount. Restart/resume performs the normal initial recount rather than restoring a stale pending number.

Both Snapcompact and Soft retain a token-budgeted tail; neither guarantees fewer than ten messages. The design intentionally assumes normal successful reduction instead of validating a below-threshold postcondition immediately. Do not blindly reset to zero, count only newly added turns, or let the cached pre-compaction 95 trigger a second compaction before refresh.

### One emergency turn-limit recovery

- Recognize `session_turn_limit_exceeded` in an upstream error diagnostic for a `[Turn100]` model. Do not build a catalogue of speculative phrases.
- This narrow enabled case takes precedence over Ticket 1's generic upstream retry loop. Repeating an unchanged over-limit request for ten minutes does not fix it.
- Permit one automatic compaction recovery for that failed conversation request/failure episode. Use the currently selected alternating method, including one Snapcompact-to-Soft failure fallback when needed.
- Successful emergency compaction resumes through the supported continuation mechanism. Coordinate with OMP's automatic continuation so only one continuation is scheduled.
- Do not replenish the emergency allowance simply because continuation re-enters the provider wrapper or creates another failed request object.
- If compaction fails, or the recovery is rejected again with the same limit error, stop plugin recovery and return control to native policy. Do not fall into another compaction attempt or restart generic plugin patience for that same known-limit episode.
- A later successful assistant response ends the episode and permits one emergency recovery for a future limit incident.
- Without `[Turn100]`, this error remains an ordinary upstream failure for `[Retry]`, or fully native behavior if neither tag applies.
- Native cancellation and replay safety still win. Do not transform a user abort into emergency maintenance or replay text/tools already committed.

### Integrate with the retry slice without enlarging it

Retain Ticket 1's behavior: all eligible upstream errors before committed output, ten-minute main/five-minute child windows from first failure, ten/twenty/thirty/sixty/120-second capped waits with twenty-percent jitter, server wait minimums without extending the deadline, a three-minute first-output watchdog, and native `RetriesExhausted` handoff preserving real status.

Changes in this ticket are the narrow enabled limit-error override, turn-related session state, compaction, and combined status. Do not replace the working wrapper with a general error-policy engine or add a plugin-wide circuit breaker.

Cancellation takes precedence over maintenance/retry. Check activation/transport support before protecting a request. An enabled recognized turn-limit rejection goes to its one recovery before generic retries. Committed output prevents plugin replay. Exhausted ordinary retries go to native fallback. Native special-error handling and candidate eligibility are not bypassed.

### Many agents, workers, and model changes

- Own count, next method, compaction-in-progress guard, pending refresh, and emergency allowance per actual agent/session. An ordinary or worker-thread child's state must not overwrite the main or a sibling.
- Reuse the identity routing proved in Ticket 1. Persisted session IDs and provider-request IDs can diverge after `/fresh`; unknown IDs are not evidence of a child role.
- Provider hooks are shared across sessions. Do not capture a mutable single current-session compaction state in the last registered hook closure.
- Worker lifecycle handlers run in their own realm while their provider hooks run on main. Prove enabled known-limit error recovery and tracker updates cross the existing routing correctly; a main-thread-only fake session test is insufficient.
- A model switch affects activation, not the retained history count. An untagged model hides this plugin's protection fields; returning to a tagged model counts existing retained history instead of starting from zero.
- Do not add a plugin-wide outage lock. Native shared credential blocks/cooldowns remain native; plugin cancellation and mutable turn state remain independent.
- Each tagged model is assumed to use the separate untagged `compactionModel: opencode-go/deepseek-v4.1-flash:high`. Document it, do not create a runtime validator or summarizer selection scheme.

### Combined one-line focused tracker

Extend Ticket 1's one main-owned status key. Use actual plain language, not abbreviated control codes. Show the selected agent's state; never overlay main's count on a child.

| Enabled protection/activity | Example status |
| --- | --- |
| Both tags, normal main state | `Turns 24/100 · Auto-compact at 95 · Retries enabled (10 min)` |
| Turn protection only | `Turns 24/100 · Auto-compact at 95` |
| Retry protection only | `Retries enabled · 10 min limit` |
| Both tags, waiting for retry | `Turns 24/100 · Retry 3 at 14:32 · Retry window ends 14:37` |
| Both tags, active retry request | `Turns 24/100 · Retry 3 requesting · Retry window ends 14:37` |
| Compacting | `Turns 95/100 · Compacting with Snapcompact` or Soft |
| Successful compaction before lazy refresh | `Context compacted · waiting for next response` |
| Neither tag | Hide plugin status |

- Use five minutes for focused children, including nested/worker children. Omit turn fields for retry-only models. Preserve a readable retry-enabled field in the pending-refresh state when applicable.
- Main interactive instance renders on view changes using the viewed session's known state. Children remain headless and report activity through native retry reports/logs even when not focused.
- Native focus does not automatically replace extension hook text. Explicitly clear stale state if the newly viewed agent is unknown, rather than displaying another session's count.
- Focus updates immediately from known state. Model/tag changes refresh at the next request; no polling or per-second countdown.
- Do not duplicate native agent names, add a dashboard, or write maintenance/retry status into model conversation context. Respect native extension-status visibility settings.
- Compaction start, success, fallback from Snapcompact to Soft, failure, and emergency recovery/exhaustion must be observable through existing logs and appropriate warnings. The completion tracker makes success visible without a chat message.
- Correlate diagnostics with agent/session and sanitized failure information; no credentials, sensitive URLs, raw payloads, or prompt text.

### State and precedence checklist

| Situation | Required behavior |
| --- | --- |
| `[Turn100]` only | Count/compact/recover known limit; no generic long retry loop |
| `[Retry]` only | Existing bounded retries; known limit is generic upstream failure |
| Both tags and ordinary upstream error | Existing role-specific bounded retry |
| Both tags and first known-limit rejection | Emergency compaction before generic retry |
| Count changes 94 to 95 | One selected automatic compaction after current batch |
| Compaction in progress and more notifications arrive | No concurrent compaction |
| Snapcompact fails | Try Soft once |
| Soft fails | Visible failure; no unchanged-history maintenance loop |
| Successful automatic/manual/native compaction | Await lazy refresh; do not re-trigger from cached threshold |
| Next successful automatic or text response | Recount retained history including that response |
| Resumed/forked active branch | Derive actual retained count and recorded alternating method |
| Recovery rejects same limit again | Stop plugin recovery; no second compaction allowance |
| Later successful assistant response | Renew allowance for a future independent limit failure |
| Cancellation during maintenance/recovery | Cancel according to native signals; no unwanted continuation |
| Main and children compact or retry concurrently | Independent plugin state; native shared policy remains native |
| Focus/model/tag changes | Correct selected-agent fields or hidden/unknown state, never another session's count |

### Tests and verification owned by this ticket

Use the two agreed seams: extension lifecycle plus provider wrapper/native adapter. Extend behavior tests from Ticket 1 instead of re-pinning private implementation details. Use controlled time and scripted local upstreams for retry/limit integration; use isolated real host/worker coverage where the seam itself matters.

Required coverage:

- All four tag combinations, case-insensitive tags, supported/unsupported transport, and model/tag changes without resetting retained history.
- Text-only responses; one and multiple parallel tool calls counted once; failed/aborted responses and transport retries counted zero.
- Active branches, reset boundary, retained entries preceding a compaction entry, resume, and subsequent model switches.
- 94-to-95 and already-95+ startup histories; no compaction inside tool execution; a single in-progress compaction under overlapping lifecycle events; continuation without duplicated tool effects.
- First Snapcompact, next Soft, restoration from recorded manual/automatic history, other methods ignored for alternation, failed attempt not advancing it, Snapcompact failure followed by exactly one Soft fallback.
- Soft failure reported without repeated attempts on unchanged history; manual compaction still available; cancellation does not create an unwanted resume.
- Successful compaction leaves the count awaiting refresh without an immediate headroom count; no invented zero and no retrigger from stale 95.
- The next automatic tool-loop response, without a typed user prompt, refreshes the actual retained count including itself. That refreshed count controls the next threshold decision.
- Manual/native recorded compaction uses the same pending-refresh display and normal recount; resume performs initial recount.
- First known-limit rejection with `[Turn100]` invokes one recovery before generic retry; Snapcompact failure fallback; repeated rejection stops; no double continuation; later successful response renews the allowance.
- Known limit with `[Retry]` alone still follows Ticket 1's generic policy. Ordinary mixed upstream errors with both tags retain the existing deadline behavior.
- Main and simultaneous ordinary/nested/worker-thread children; correct role-specific retry windows with combined protection; `/fresh`; one child's cancellation without sibling/main corruption.
- Real native fallback after retry exhaustion still works without a new same-model plugin window; limit recovery does not mask genuine caller cancellation or bypass native replay-safety vetoes.
- Focus main/child/child/main for all tag combinations, known/unknown state, retry wait/request, compaction start/failure/completion, pending recount, and a native fallback to differently tagged models.
- Actual combined TUI line and focus switching verified in a PTY, not only mocked UI method calls. Separate untagged summarizer remains native.

Run the project's static check and the changed lifecycle/provider tests plus directly affected caller tests after the final edit. Run the bounded real worker/native-fallback and PTY checks needed to prove combined behavior. Do not run the whole external harness suite, send paid requests, or wait real minutes. Update any Ticket 1 assertion whose visible status now includes turn fields when both tags are enabled; keep retry-only contracts unchanged.

### README, cutover, and local references

Finish the practical README in this ticket: local install/update usage, disabling both old helpers, exact case-insensitive independent tags, supported Sol/Astra transport, the untagged summarizer prerequisite, retry/timeout/fallback caveats, turn definition, 95 threshold, alternation, lazy refresh, emergency recovery cap, native cancellation, and readable tracker states. Document that the first-output wait precedes the first-failure retry window; do not market ten/five minutes as a total request-duration cap.

No automatic edits to the user's models, installed plugins, credentials, or native fallback chains. Keep the accepted behavior in the spec and README, not in ADRs or a new glossary.

| Reference | Local location | Use |
| --- | --- | --- |
| Plugin project | `C:/projects/_llm/cn-llm-helper` | Ticket 1 implementation is here; extend it rather than replacing it |
| Full spec | `C:/projects/_llm/cn-llm-helper/docs/spec.md` | Complete source of truth and evidence |
| Blocking ticket | `C:/projects/_llm/cn-llm-helper/docs/ticket1.md` | Existing identity, retry, native adapter/fallback, status, and test contracts |
| OMP harness | `C:/projects/_llm/oh-my-pi` | Strictly read-only and sufficiently fresh; no external update research |
| Previous Xingchi plugin | `C:/projects/_llm/xingchi-helper` | Active retained-history counting, compaction alternation, emergency recovery, and lifecycle tests |
| Previous Anyrouter plugin | `C:/projects/_llm/anyrouter-helper` | Native adapter delegation, cancellation, reports, and provider tests |
| Model list | `C:/Users/vadash/.omp/agent/models.yml` | Existing model/compaction configuration; do not copy credentials |
| Session transcripts | `C:/Users/vadash/.omp/agent/sessions` | Real limit errors, branch history, compaction, fallback, and child behavior |
| Captured bad requests | `C:/Users/vadash/.omp/logs/http-400-requests` | Structural evidence only; do not publish raw contents |

Historical evidence: Xingchi Astra returned `This conversation has reached 100 model turns` and `session_turn_limit_exceeded` with HTTP 400. Captured payloads have varying individual-call totals and approximately 100/101 model-response segments. The old spec's exact 144-call example was not corroborated. Use successful retained assistant-response counting and one emergency backstop; do not implement a payload parser to chase exact server parity.

Useful harness behaviors to inspect locally: active branch/context construction and retained boundaries; native compaction preparation and token tail selection; Snapcompact and Soft engines; public foreground compaction and continuation semantics; non-awaited extension turn-end delivery; worker lifecycle/provider hook routing; focused-agent status events. A native token cut does not guarantee a sub-ten-message tail. Do not "fix" that by changing harness settings behind the user.

## Acceptance criteria

- [ ] Ticket 1 is complete and green; this ticket extends its implementation and preserves retry-only behavior.
- [ ] `[Turn100]` activates independently and case-insensitively on supported models; all four tag combinations behave as specified.
- [ ] One successful retained assistant response counts once regardless of tool-call count, text-only responses count, and failed/aborted requests do not.
- [ ] Active retained history, branches, reset boundaries, retained pre-compaction entries, resume, and model switches produce correct cached counts without a wire-payload parser.
- [ ] At 95+, one compaction runs after the current batch, using recorded Snapcompact/Soft alternation and the native continuation mechanism without duplicated tool effects.
- [ ] Manual compactions affect alternation; other methods do not; Snapcompact failure tries Soft once; Soft failure cannot churn on unchanged history.
- [ ] Successful compaction does not immediately validate/recount headroom: it marks pending refresh, cannot retrigger from stale 95, and shows the completion state instead of a fabricated number.
- [ ] The next successful assistant response, including one in the automatic tool loop, lazily recounts retained history including itself and drives later threshold decisions.
- [ ] A recognized enabled turn-limit rejection gets one emergency compaction recovery before generic retry; repeated rejection/failure stops plugin recovery, no double continuation occurs, and later success renews the allowance.
- [ ] Cancellation and committed-output safety retain precedence; native fallback policy remains authoritative.
- [ ] Main, nested, concurrent, and worker-thread children have independent turn/maintenance state, including across `/fresh`; no main-thread-only shortcut is used.
- [ ] The single readable tracker follows the viewed agent for both/one/no tags, retry, compaction, pending refresh, failure, unknown state, and model/fallback changes; actual TUI behavior has PTY proof.
- [ ] Untagged summarization remains native; no runtime compaction-model validation, custom selection, or immediate reduction policy is added.
- [ ] Static checks, focused extension/provider tests, directly affected caller tests, native fallback/worker integration checks, and combined tracker PTY checks pass after the final edit.
- [ ] README covers installation/cutover, both tags, summarizer setup, complete timing and cancellation semantics, turn counting, alternation, lazy recount, one-shot recovery, and tracker wording.
- [ ] No changes to the read-only harness, previous plugins, user model configuration, credentials, or fallback chains; no postponed cleanup, UI, or integration ticket remains.
