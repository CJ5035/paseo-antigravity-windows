# Better Paseo Antigravity validation

## Unreleased: merge upstream v0.8.0 into Windows-support `main`

- Merge context: upstream `246d399` (v0.8.0, Windows support via Job Object process cleanup, PR #5) merged into local `main` (`b647048`); merge base `397fcdb`. No commit was made by this verification pass — `MERGE_HEAD` is left intact for human confirmation.
- Environment: Windows 11 (`Microsoft Windows NT 10.0.26300.0`, `x64`), Node.js `v22.23.4`, pnpm `11.3.0`, gcc `16.1.0` (compiles the native CLI test fixture), root SDK `@getpaseo/plugin` pinned at `0.17.3`; `tests/sdk-current` pins `0.18.2`.
- Measured commands and results in this environment, at this merge state:
  - `pnpm install`: pass (already up to date).
  - `pnpm --dir tests/sdk-current install --ignore-workspace --frozen-lockfile --ignore-scripts`: pass (already up to date).
  - `pnpm typecheck`: pass, exit 0.
  - `pnpm test` (SDK `0.17.3`, preloaded via `tests/windows-helper.setup.ts`; includes 2 final-review no-preload first-use tests): `559` tests, `552` passed, `0` failed, `7` skipped, exit 0.
  - `pnpm test:questions` (SDK `0.18.2`): `33` tests, `32` passed, `0` failed, `1` skipped, exit 0.
  - `pnpm test:current` (SDK `0.18.2` full suite, includes the 2 final-review no-preload first-use tests): `584` tests, `576` passed, `0` failed, `8` skipped, exit 0.
  - `git diff --check`: failed before this resolution (leftover conflict markers in `VALIDATION.md` at lines 3, 21, 39); clean after this edit.
  - `git diff --cached --check`: pass, exit 0.
- The 7 skipped tests in `pnpm test`, by name — all platform-boundary skips, none are failures:
  1. `equivalent targets coalesce real SDK mock discovery, including subsequent refresh` — POSIX-only: coalescing needs a directly executable command named `agy`.
  2. `SDK delivers specific runtime and turn failure: signal-term` — POSIX-only: Windows has no signal exit status.
  3. `open failure retains transport root cause (signal, restore=false)` — POSIX-only: Windows has no signal exit status.
  4. `open failure retains transport root cause (signal, restore=true)` — POSIX-only: Windows has no signal exit status.
  5. `stdin EPIPE cannot discard a final stdout reply` — Node on Windows cannot close its own fd 0 (libuv makes `fs.closeSync(0)` a no-op).
  6. `cleanup owns descendants even after the launcher exits` — Windows: the Job Object kills the grandchild when the launcher exits instead; see `windows-job.test.ts`.
  7. `missing execute permission has a distinct diagnostic` — POSIX-only: Windows has no execute permission bit.
  (`test:current` skips 8: the same 7 platform-boundary cases plus the SDK-`0.18.2`-specific `SDK 0.18.2 Stop behind a 4MiB form answer (cross-turn)`; that same case is the `test:questions` skip.)
- Timing note: the README's `~1 s` cold compile and `~60 ms` reuse figures for the Windows Job Object helper are upstream's numbers, not measured in this local verification pass. Both the `pnpm test` and `pnpm test:current` rows above were re-measured after the 2 final-review first-use tests were added.
- 3× repeat of the sensitive suites (`node --import tsx --import ./tests/windows-helper.setup.ts --test --test-concurrency=4 <files>`); all three runs were identical per suite:
  - `tests/transport.test.ts tests/transport-regression.test.ts tests/stream-pressure.test.ts`: `14` tests, `12` passed, `0` failed, `2` skipped (×3).
  - `tests/usage.test.ts tests/usage-windows.test.ts`: `68` tests, `67` passed, `0` failed, `1` skipped (×3).
  - `tests/process-group.test.ts`: `8` tests, `8` passed, `0` failed, `0` skipped (×3).
  - `tests/catalog-cache-key.test.ts tests/catalog-discovery.test.ts tests/catalog-windows.test.ts`: `32` tests, `31` passed, `0` failed, `1` skipped (×3).
  - `tests/stall-recovery.test.ts`: `47` tests, `47` passed, `0` failed, `0` skipped (×3).
  - `tests/windows-job.test.ts`: `14` tests, `14` passed, `0` failed, `0` skipped (×3).
- Windows support after the merge: upstream's Job Object (`KILL_ON_JOB_CLOSE`) helper in `server/windows-job.ts`, launched via PowerShell `Add-Type` and compiled once per source hash (single-flight, 60s timeout), replaced the old three-phase `taskkill`/CIM process-tree cleanup path; Windows now signals through `windowsSignal(pid, treeExited)` in `server/process-group.ts` with no `taskkill` fallback. Pipe ownership matches POSIX: CLI stdio travels on fds 3–5 with the helper dropping its own copies immediately after `CreateProcessW`; an fd 6 sentinel pipe makes `stopProcessGroup` wait for the CLI process tree to actually exit rather than resolving while the Job Object is still tearing down.
- Behavior boundary: on Windows, the Job Object reaps all descendants on Stop/CLI exit; POSIX process-group semantics on macOS/Linux are unchanged.
- Explicit unverified items (not run in this environment/pass; stated here rather than assumed passing): a real `agy` ACP session's Stop/residue check against a live process tree; the Paseo client settings page (usage + recovery) rendering; catalog discovery against a real `agy` CLI; quota reporting against a real account; physical sleep/wake; background-task survival across a real daemon restart.

## 0.8.0 release: Windows support via Job Object process cleanup (PR #5)

- Added Windows support by launching `agy acp` inside a `KILL_ON_JOB_CLOSE` Job Object helper (`server/windows-job.ts`) compiled asynchronously once per source hash with PowerShell `Add-Type` (single-flight, 60s timeout, safe diagnostics). macOS and Linux paths remain unchanged behind `process.platform === "win32"`.
- Pipe ownership and shutdown semantics match POSIX: CLI stdio travels on fds 3–5 with the helper dropping its own copies immediately after `CreateProcessW` (verified with a native C fixture `tests/windows-cli-fixture.c`), and an fd 6 sentinel pipe ensures `stopProcessGroup` waits until the CLI process tree has actually exited rather than resolving while the kernel is still tearing down the Job Object.
- Added `.github/workflows/windows.yml` running full `pnpm typecheck`, `pnpm test` and `pnpm test:current` on `windows-latest`, with POSIX-only tests marked individually via `posixOnly(reason)` in `tests/platform.ts`.
- Verification on `main`:
  - macOS local run: `pnpm typecheck` and `git diff --check` pass; baseline SDK `0.17.3`: 516 passed / 10 Windows-only skipped / 0 failed; pinned SDK `0.18.2`: 541 passed / 10 Windows-only skipped / 0 failed.
  - Windows CI on `main` (`e6501e7`, GitHub Actions run `47027840129`): passed on `windows-latest` across both SDK suites.

## 0.7.2 release: inline skill completion (Issue #10)

- Restored the official Antigravity adapter's fallback classification: preserve explicit `kind`; otherwise classify known built-in names as `command` and other names as `skill`. This prevents the host's default-to-command behavior from removing all unclassified skills from inline `/` completion. No dependency, minimum-host-version, transport or permission changes.
- Failing-first regression: the non-built-in skill test failed against the old implementation (`undefined` instead of `skill`) and passes after the fix. Tests cover all known built-in names, non-built-in fallbacks, explicit kinds overriding name-based defaults, preservation of descriptions/argument hints, and input non-mutation. The targeted modern ACP suite passes 16/16.
- `pnpm typecheck` and `git diff --check` pass. Baseline SDK `0.17.3`: 509/509 tests pass; pinned SDK `0.18.2`: 534/534 pass, with zero failures, skips or cancellations.
- Reloaded the local directory plugin on Paseo `0.18.2`; status returned `running` with no load error. A separate real `agy` session through the updated provider and SDK `0.18.2` returned 29 entries: 19 classified as skills and 10 as commands. No prompt was sent by this probe, and its connection was closed afterward.
- The maintainer then confirmed the composer behavior was fixed in manual testing. This is maintainer-reported UI acceptance, separate from the agent's CLI classification check; no independent code review or mobile-specific acceptance is claimed.
- Updated README and both overview translations to describe the fallback accurately.

## 0.7.1 release: shared catalog discovery (Issue #4)

- Added the public `getCatalogCacheKey` callback to the outer provider registration. Standard absolute `agy` launches with supported bare ACP switches share a versioned SHA-256 identity across global/workspace targets; every environment entry participates in the digest. Custom argv/wrappers and known relative configuration paths retain per-target discovery. No launch cwd, permission, session, transport, dependency or refresh-policy changes.
- Typecheck and `git diff --check` pass. Baseline SDK `0.17.3`: 507/507 tests pass; pinned SDK `0.18.2`: 532/532 pass, with zero skips/cancellations. The previous baseline was 479/504 respectively; 28 tests were added plus a contribution-wiring assertion.
- Key tests cover equivalent scope/cwd/force variants, stable environment ordering without mutation, all launch dimensions, opaque output and conservative argument/environment fallback.
- Real public-SDK integration with a disposable local mock CLI and a small host-policy fixture verifies concurrent global + three workspace requests create one probe session, two subsequent refresh rounds each add one, model-specific thinking choices are preserved, and a custom relative-settings launch retains separate process/wire cwd for every target. Both SDKs pass; 0.17.3 has one additional connection-level initialization handshake, whereas steady-state refresh adds one status and one catalog process on both SDKs. No real account/model calls were made.
- Pre-release scope: implementation verification used source/mocks, not the full daemon; the loaded plugin was not changed during code review. All three requested independent reviewers (小白领, 小白领 · 深思, 老法师) explicitly approved implementation commit `22e472b51ba6ee32d434d96293a29af821bf3e3c` with no blocking findings. Release metadata changes do not alter that reviewed runtime code.
- Release verification (2026-12-01): after the authorized merge, both full suites and typecheck passed again on main. Reloaded the local directory plugin on Paseo Desktop `0.18.2` with official `agy 1.5.20`; status was `running` with no load error. The model catalog returned 8 models, 5 with thinking options. In the bounded reload/read verification window, ACP logs recorded 3 initialization-only-or-probe processes in total, exactly 1 `session/new`, 8 `session/set_config_option`, 1 `session/close`, and no `session/prompt`; exactly 1 new conversation DB appeared. Three subsequent catalog reads returned the same model counts without additional processes or conversations. This verifies reload and immediate cache reuse, not a full 30-minute background cycle or all workspace launch variants.
- Background refresh and its remaining probe session per round are not disabled; historical conversations are not removed. See [design and boundaries](./docs/catalog-discovery.md).

## 0.7.0 release: plan-quota usage source with live toggle

- Restored `server.registerUsageSource(...)` (`better-paseo-antigravity`) following Google's December 1, 2026 update to the Antigravity Additional Terms of Service explicitly permitting running the unmodified official Antigravity harness through supported interfaces including CLI headless mode (`agy -p`).
- Added an independent host-scoped `usage-quota` settings document (`enabled` defaults to `true`), keeping `stall-recovery` unchanged. Both sections render on the plugin settings screen with isolated loading, error, invalid, and revision-conflict states.
- Hardened `server/usage.ts` and `server/settings-store.ts` based on multi-round independent code review (`程序员`, `pi/openai-codex/gpt-6-astra`, high, agent `29862e11-2343-4b64-89a6-966e569b7846`, final verdict `APPROVE`):
  - Fail-closed settings store (`ready | invalid | error`): never runs `agy -p /usage` when saved settings are corrupted or unreadable; retries automatically on subsequent `ready()` calls once transient read errors clear while preventing stale reads from overwriting newer `subscribe()` pushes via `subscribeEpoch`.
  - Zero-gap synchronous pre-spawn state check and generation capture after `ensureSettingsLoaded()`, preventing microtask close races between await resumption and CLI spawn.
  - Live cancellation of in-flight queries on disable or plugin disposal via POSIX process-group cleanup (`SIGTERM` → 500ms grace → `SIGKILL` via `stopProcessGroup`), plus generation gating to discard late results across `enable -> disable -> re-enable` races.
  - Input generation bump on enable/disable transitions so re-enabling bypasses Paseo's input-keyed 5-minute report cache for any disabled-state `unavailable` entry; documentation and UI copy accurately note that previously cached host reports may persist until refreshed or the 5-minute cache expires.
  - Bounded 18-second timeout backed by POSIX process-group force-kill (verified against `SIGTERM`-ignoring parent and grandchild processes) and LRU-capped (`64`) launch locator cache.
- Verification:
  - `pnpm typecheck`, `git diff --check`, and client React Native UI audit pass with zero DOM/HTML leaks.
  - `pnpm test` (SDK `0.17.3` baseline): 479/479 pass; `pnpm test:current` (SDK `0.18.2`): 504/504 pass (zero skips/cancellations).
  - Local live verification after `paseo plugin reload better-paseo-antigravity` against `agy 1.5.20`: `agy -p /usage --output-format json` completed in ~8.6s with `conversation_id: ""`, `num_turns: 0`, `total_tokens: 0`, and zero new saved conversations; `paseo usage` and Paseo desktop UI displayed `Better Paseo Antigravity` with `Gemini · Weekly`, `Gemini · 5h`, `Claude and GPT · Weekly`, and `Claude and GPT · 5h` windows alongside Codex; plugin settings screen verified on desktop by maintainer. Mobile UI verification remains pending.

## 0.6.1 release: native ACP question-card compatibility

- Session-scoped `elicitation/create` requests join Watch's existing pending-input map, cancellation target snapshots and response cleanup. SDK-owned parsing, validation, UI, Full access behavior and answer mapping are unchanged. Question payloads cannot create background-task guards and are not retained/logged by Watch. Review also required a bounded Stop delivery fix in `server/watch.ts`, `server/activity.ts`, `server/provider.ts` and `server/transport.ts` (details below).
- Failing-first evidence: the targeted Watch/cancellation suites had 17 failures before the fix; all 26 cases pass after it (7 existing tool-approval cases plus 19 new form cases). Coverage includes indefinite user wait, fresh post-answer silence windows, accept/decline/cancel/RPC-error cleanup, numeric-zero wire IDs, concurrent forms sharing toolCallId, mixed approvals, wrong-direction/unrelated replies, pending forms after turn completion, session/replay isolation, repeated Stop deadlines, clock rebasing and content-free diagnostics.
- `pnpm typecheck`, `pnpm test` (413/413, no skips/cancellations), and `git diff --check` pass with the unchanged SDK `0.17.3` baseline and original root lockfile. `pnpm test:current` runs all regression tests plus the question integration suites against SDK `0.18.2`: 438/438 pass, no skips/cancellations.
- `pnpm test:questions` passes 33/33 tests with separately pinned SDK `0.18.2` in `tests/sdk-current/`. Install with `pnpm --dir tests/sdk-current install --ignore-workspace --frozen-lockfile --ignore-scripts`. A test-only public-module resolver injects that SDK into the actual provider. The mock ACP process deliberately emits no tool rows, preventing a foreground-tool guard from masking the defect. Tests cover capability advertisement; single/multi/free-text/Other answer round trips in normal and Full access modes; 450ms waits beyond the injected 150ms stall threshold without auto-answer/cancel/continuation; concurrent same-tool reverse-order replies; deny/invalid mandatory answer/Stop/close; unsupported number, wrong-session, request-scoped and URL requests. Follow-up scenarios prove same-turn renewed silence detection, recovery eligibility in later turns after declines, completed wire-ID reuse, and pending-form transport failure/reopen. Stop/reopen checks exceed the injected cancellation deadline.
- SDK `0.18.2` session close sends form cancellation on the wire and emits `session.closed`, but does not emit a separate `session.permission_resolved` for each canceled form. The integration test asserts that actual cleanup contract, not per-card dismissal in the app.

### Review-driven Stop delivery correction

The first independent review blocked delivery: SDK `0.18.2` can emit `request.completed` after native turn end while a large approval response still blocks the pipe and its cancel is queued. Clearing the independent Stop token at that point left no bounded cleanup. This is a real target-SDK defect in the wrapper, not just a test expectation difference.

- Failing-first: after adjusting only invalid-input fixtures to the newer parsing contract, the modern Stop pressure suite reproduced exactly the two accepted-Stop failures (6/8 pass). After the production fix, all 8 pass on both SDKs.
- `acknowledgeStop()` now records SDK settlement without discharging undelivered cancellation. `beginCancelWrite()` captures pending delivery groups and credits them only on successful local pipe write. Concurrent same-turn Stops can share a coalesced cancel while retaining independent original deadlines. Completion, a new turn, or legitimate host request-ID reuse cannot erase an older obligation. Pending delivery tokens block recovery continuation. A blocked local write still admits Stop after turn end; rejected/truly idle Stops remain unarmed. Transport disposal clears the bookkeeping without discarding late turn diagnostics.
- Sixteen deterministic delivery tests cover acknowledgement/write ordering, earlier/wrong-session cancel callbacks, concurrent/coalesced Stops, deadline retention, fresh Stop after completion, rejected and late old-turn callbacks, pending-write-only admission, continuation exclusion, sleep rebasing and disposal. Queued-old-cancel cases cover both acknowledgement orders; a positive control allows cancellation after the newer turn's prompt actually enters the wire queue.
- Five real-SDK 4MiB form-answer pressure scenarios cover blocked cleanup (including child-process reaping), resumption before deadline (no late failure beyond the deadline), Stop after native turn end, reuse of a completed host Stop ID while an older delivery obligation is still outstanding, and the cross-turn queued-cancel race described below.
- The second review found another P1: a cancel queued by A could start writing after B/Stop B were registered, and the permissive undefined-session filter credited B even though B's prompt was still behind that cancel. A real-SDK fixture now starts B inside the actual 50ms `activeInterrupt` window, obtains both acknowledgements before resuming the pipe, and asserts exact wire order `prompt:first -> cancel -> prompt:second`. Before the fix it timed out waiting for runtime failure; after the fix B's independent deadline triggers failure and child cleanup. Both deterministic acknowledgement-order counterexamples also failed before the fix. `beginCancelWrite()` now credits a Turn-owned delivery only if that turn's prompt has already entered the local wire queue for the same native session; a queued turn's undefined `nativeSessionId` no longer acts as a wildcard. Ownerless restored-approval/after-turn Stop remains supported, and callback membership stays fixed at write start.
- Five original modern pressure failures were invalid-input fixture assumptions: SDK `0.18.2` strips unknown fields. Tests now inspect the public input schema and use an invalid known field on that SDK, retaining the unknown-field rollback counterexample on `0.17.3`. No pressure scenario is skipped or accepted-Stop assertion weakened. The isolated SDK tree and root lockfile are unchanged.

Automated development and review used mock CLI processes, without real-account/model prompts or daemon restarts. The maintainer subsequently reloaded the latest local plugin and performed real CLI/desktop acceptance, reported below. Minimum Paseo remains `>=0.17.3`; native question cards require the host's `0.18.2` capability. Independent third-round code acceptance passed (老法师, agent `599ab3bf-c310-4355-9050-41b3c2b6f564`). The reviewer confirmed both prior P1 findings and the P2 coverage gap resolved, with no new blocking findings, and independently reran typecheck, baseline 413/413, modern full 438/438, focused 33/33, delivery/form-pressure targeted 21/21, and diff check (all zero skips/cancellations). The cross-turn fix preserves bounded cleanup when the SDK coalesces away cancel B; it does not guarantee that the SDK sends a separate cancel B. This independent review covers source and local mock-process tests only; it is separate from the maintainer's manual checks below.

### Additional independent review

- A second-model-family reviewer (小白领 · 深思, Gemini, high) independently approved the code with no new blocking findings and reran typecheck, diff check, baseline 413/413, modern full 438/438 and focused 33/33 (zero skips/cancellations).
- Nonblocking observations: extremely large answers blocked in the local write queue beyond the full stall threshold may still trigger recovery (source-based inference, not a live reproduction); real-SDK race fixtures assert their required ordering and fail rather than silently pass if the short scheduling window is missed, but heavily loaded hosts may cause timing failures. Modern invalid-input coverage does not replace the baseline SDK's requested-to-rejected rollback counterexample.

### Maintainer-reported desktop acceptance (2026-11-30)

- The maintainer confirmed the latest local plugin was reloaded before testing with the real official `agy` CLI through Paseo desktop.
- Single-select and multi-select/custom-answer test prompts passed. Canceling the card without selecting an answer completed the question flow; the assistant reported `User Skipped`. Card cancellation is not evidence of explicit whole-turn Stop behavior.
- Initial question checks ran with SSE stall auto-recovery disabled. The maintainer then confirmed the final enabled-recovery waiting test passed: a pending question remained normal after six minutes, exceeding the specified 300-second silence threshold, without unintended recovery interruption.
- These are maintainer-reported manual results, not captured wire traces. Mobile UI, live explicit Stop while a question is pending, and restored-approval timeout card dismissal remain unverified. The maintainer elected not to require mobile testing for this release.
- No new runtime dependency, SDK baseline upgrade or minimum-host-version change. SSE stall auto-recovery remains opt-in and disabled by default.

## 0.5.2 candidate: progress-gated 3x recovery, exponential backoff, and resumed-work notice

### Changes

- Upgraded per-user-round continuation allowance from 1 to up to 3 (`recoveryDefaults.maxContinuations = 3`) with exponential backoff (`2s -> 4s -> 8s`, capped at 60s; injectable via `testOptions.recovery` for tests, no new daemon settings).
- Added a strict zero-progress circuit breaker: follow-up continuations (`2/3`, `3/3`) are allowed only if the preceding continuation observed substantive progress (non-blank `assistant_message` or `completed`/`failed` `tool_call`). Reasoning-only, blank text, canceled tools, or silent retries immediately circuit-break (`no-progress`) and stop cleanly.
- Added one lightweight `info` `session.notice` (`antigravity-recovery-resumed`) per continuation upon the first resumed `reasoning`, `assistant_message`, or active `tool_call`, solving standard-view opacity during multi-minute resumed tool runs.
- Extended `[antigravity:recovery]` scalar metadata with `attempt` and `maxContinuations` (no sensitive payloads).
- Code-review fixes:
  - P1: `Watch.turnProgress(turnId)` now owns wire-level resumed/progress tracking per turn—keying text/thought ownership by `(sessionUpdate, messageId)` and retaining both message keys and `retiredTools` IDs without eviction for the transport lifetime (no payloads retained)—so stale/retired `tool_call_update` echoes, late chunks reusing a prior turn's `messageId` (even after >2048 distinct IDs), and cross-kind same-ID thought/message chunks are handled accurately (anonymous chunks without `messageId` remain an explicit protocol boundary).
  - P1: Rechecked `pending()` and `watch.canContinue()` immediately after emitting the `continuing` notice, closing the re-entrant `session.configure` queueing window before automatic prompt admission.
  - P2: Aligned remaining single-continuation wording across `docs/sse-stall-recovery.md`, `README.md`, and `OVERVIEW.md`.
- Automated verification: `git diff --check`, `npm run typecheck`, and 361/361 automated tests (0 failures, 0 skipped, 0 canceled; +18 new unit and real-SDK integration cases covering 3x progress-gated continuations, zero-progress immediate circuit breaking, stale prior-turn tool and `messageId` echoes including >2048 IDs and thought/message namespace separation, re-entrant `configure` inside `continuing` notice + Stop, exponential backoff + user Stop during backoff, `maxContinuations=0`, and single resumed-work notice per attempt) pass on the pinned `@getpaseo/plugin` 0.17.3 SDK.

## 0.5.1 release: English runtime messages and non-command background-guard fix

### Motivation & changes

- **Bug fix (non-command background-guard false positive)**: Reproduced in a live 0.5.0 session where calling `read_file` on `docs/sse-stall-recovery.md` returned the literal text `Tool is running as a background task` and `task id:`, causing `BackgroundTasks` to arm a turn-scoped guard and block 150-second SSE stall recovery for the rest of that turn. `BackgroundTasks` now scans background-launch text only for `run_command` or unnamed non-file/search tools (tracking `kind` across `tool_call` → `tool_call_update` in `Watch` and ignoring retired echoes of non-background tools), and restricts `IsDaemon` persistence to `run_command` / unnamed tools.
- **English runtime localization**: Unified all user-visible runtime notices, errors, CLI diagnostics, provider descriptions, and the `[System Auto-Recovery]` continuation prompt in `server/*.ts` to clear English (with `Continue in the same language as the conversation.` so resumed turns preserve the user's language). Updated existing test assertions to match English diagnostics while preserving all CJK/UTF-8 stream and path fidelity tests.

### Automated verification

- `git diff --check`, `npm run typecheck`, and 343/343 automated tests (0 failures, 0 skipped, 0 canceled; including 10 new unit and real-SDK regression tests for `read_file` / `edit_file` / `write_file` / `search_web` / `mcp_*` / unnamed `kind: read|edit|search` / retired echoes quoting background prose) pass on the pinned `@getpaseo/plugin` 0.17.3 SDK.

## 0.5.0 release: guarded upstream SSE stall recovery

### Motivation / 动机

The supplied field investigation correlated `acp-server-*.log`, `daemon.log` and Mihomo's live connection table: TCP remained `ESTABLISHED`, while Google's `daily-cloudcode-pa.googleapis.com` `streamGenerateContent?alt=sse` emitted partial reasoning and then went silent without `END_STREAM`. The closed-source `agy` client lacks an SSE inter-chunk idle-read timeout, so `session/prompt` can remain pending indefinitely and Paseo stays `running`. This is the combination of Google server-side SSE silence and the missing `agy` timeout, not a bug originating in this plugin. The plugin adds an outer default 150-second cancellation / at-most-one anti-duplication continuation safety net, using official ACP only.

现场根因是 Google 服务端 SSE 静默停吐与闭源 `agy` 缺少块间读超时共同造成的上游缺陷，并非本插件自身的 Bug。本次测试验证外层兜底及其门禁，不重新声称通过模拟测试证明了真实网络事故。原始用户 prompt 绝不盲目重发；仅符合门禁的正常取消收尾可触发一次独立防重续接。

### Implementation and SDK contract

- `limits.stall` defaults to `150_000` ms and is injectable through `provider({limits: ...})`. `quietDiag` remains separate (120 seconds by default), with unchanged legacy log schemas. Normal output resets inactivity; tools, approvals, replay, Stop intent, overlapping prompts, SDK-deferred/steered turns and known unfinished background work exclude recovery. Existing `watch.resume()` rebases the new clock on sleep/clock jumps.
- Separate live-only background guards recognize daemon inputs, background-task/task-ID output, `invoke_subagent` and `schedule`, including permission-only inputs. Ordinary non-daemon commands, subagents and one-shot schedules are turn-scoped: only native `end_turn` plus SDK normal completion without cancellation/replacement marks them releasable at the next turn start. Live `IsDaemon`/nonempty cron scopes persist across turns until explicit same-call numeric exit/terminal evidence or transport closure. Replay does not create or clear guards. Launcher completion and SDK-synthetic tool rows alone never clear a guard; released identities ignore stale echoes. No private SQLite, endpoint, host module or payload logging was added.
- Reviewed the pinned 0.17.3 public ACP/provider definitions and ACP connection state machine. Automatic cancellation uses public `session.interrupt`, the existing Stop delivery token and native per-target cancel deadline. Only both the interrupt acknowledgement and the original SDK `canceled` turn with native `cancelled` response permit continuation. A macrotask allows SDK settlement/finally cleanup before sending a fresh public `session.prompt`.
- The SDK owns all prompt-result/turn/timeline events. Internal continuation receipts are consumed by `Recovery.event()` only after the provider clears replacements and the coordinator binds the turn or handles failure. Exact submission ownership survives user invalidation; host-originated receipts are forwarded, including IDs that merely resemble the internal prefix. Tests verify two distinct visible turns, continuation text, streamed output, correct terminal states and no spurious empty/tool-only notices on canceled turns. The original user prompt is never copied. Continuation uses the existing replacements path without resetting its user-generation allowance. A second silent round only cancels; failed cancellation retains process cleanup and cannot retry.
- User Stop/new input/session close and runtime failure invalidate waiting/timed continuation. Checks run again after notices (which can synchronously cause input). Pending session control requests block continuation admission so it cannot queue behind an SDK configuration mutation that a later Stop could not retract.
- A successful recovery has just two supported notice cards: cancellation requested and continuation started. Resumed output and normal completion only write structured `output-resumed`/`finished` logs; abandoned recovery and second-stall stopping retain abnormal-state notices. `[antigravity:recovery]` diagnostics contain only explicit scalar metadata. `package.json` advances to the `0.5.0` candidate because default behavior changes; no dependency/lockfile or minimum Paseo requirement changed. Manifest descriptions and both overviews were updated. The prior design document is explicitly marked historical and links to `docs/sse-stall-recovery.md`.

### Automated verification

- `npm run typecheck`: passes on the pinned `@getpaseo/plugin` 0.17.3 SDK.
- `npm test`: 333/333 pass; 0 failures, 0 skipped, 0 canceled. All 234 pre-existing tests remain included; 99 recovery cases cover Watch policy, coordinator races and real-SDK/mock-subprocess integration. The first reviewed implementation passed 300; this follow-up adds 33 cases and updates the affected expectations.
- `git diff --check` passes. A final repeat of `node --import tsx --test tests/stall-recovery.test.ts tests/stall-watch.test.ts tests/recovery-state.test.ts` passes 99/99 with no failures/skips/cancellations.
- New scenarios include: exact default threshold; below-threshold and continuously streaming reasoning/text; silence after synchronous tool output; one successful continuation; second-stall exhaustion and fresh user allowance; foreground tool/approval/background protection; daemon input only in an approval frame; turn-scoped async release only after normal completion, live daemon/cron carry-over, empty-cron classification, replay exclusion in both skip/replay modes, permission-only scope ownership, explicit same-call exits, stale launcher echoes and abnormal-boundary preservation; deferred/overlapping prompts; sleep and backwards-clock rebasing; both cancellation acknowledgement orders; stale generation/duplicate event suppression; synchronous Stop from notices; Stop/new message/close while cancellation waits; non-`cancelled`/error/EOF outcomes; late background evidence; and configuration mutation blocking.
- Both cancel failure paths are tested with scaled limits: an unresponsive cancel triggers the existing target deadline and reaps a SIGTERM-ignoring subprocess; an automatically requested Stop behind a blocked 4 MiB prompt write triggers the independent delivery deadline. The production cancel default remains 5 seconds.
- Tests use mock CLI subprocesses and injected clocks/short thresholds, not real accounts or Google requests. Development dependencies are reused locally from the existing pinned installation; no dependency installation or upgrade was performed.

### First-review fixes

- P0: the previous implementation retained every async launch, including historical launches, for the transport lifetime. Supplied `agy 1.5.18` evidence shows ordinary commands that exceed 10 seconds can finish through an independent `<SYSTEM_MESSAGE>` callback and normal `end_turn`, never a same-call numeric exit update. The scope split fixes that permanent recovery lockout without treating a launcher terminal row as job completion. Real-SDK fixtures now reproduce callback completion without an exit update, verify this turn stays protected, then recover the next silent user turn; separate fixtures prove live daemon/cron cross-turn protection and historical background/daemon/cron exclusion in both load history modes.
- P1: the pinned SDK emits the receipt before its turn start and does not wait for a host acknowledgement. Internal receipts can therefore be consumed after local binding/cleanup without hiding turn/timeline events. Tests cover normal/failed receipts, wrong-session rejection, stale receipts after Stop/new input/runtime failure, and host IDs resembling the internal prefix. Successful real-SDK recovery asserts exactly two recovery notices while `output-resumed` and `finished` remain in metadata logs.
- Scope policy is based on the supplied field lifecycle evidence; the fixtures simulate it and are not a new real-account validation.

### Live local reload & acceptance boundaries

- Local Paseo 0.18 daemon validation: reloaded `better-paseo-antigravity` from the 0.5.0 source (`paseo plugin ls` reported `running`, 0 errors; `[paseo] Plugin ready` in ~0.45s), verified `inspect_provider` updated description and `session/load` resumption on an existing active session.
- Live long-session check (`gemini-4-neon`, `thinkingOptionId: high`, `full-access` read-only audit of 16 workspace skills): ran 268.3 seconds (4m28s), 35/35 completed tool calls, 112,843 context tokens, ended cleanly with `stopReason: end_turn` / `state: completed` → `idle`, zero false stall triggers. Separately, a 240-second `schedule` wait logged `[antigravity:quiet]` at 120s (`openPrompts: 1, openTools: 1`) and did not falsely trigger the 150s recovery.
- Upstream SSE remained healthy throughout the live run, so the real-world stall → 150s cancel → single continuation branch was not organically triggered on Google's backend during this run (it is validated by the 99 real-SDK/mock-subprocess automated tests).
- Remaining boundaries: actual desktop/mobile UI rendering of recovery notices, physical sleep/wake, and organic real-account SSE stall recovery remain for ongoing observation. ACP cannot prove absence of unreported background work. Ordinary async scopes use the confirmed normal-turn boundary; abnormal endings and live persistent work without an explicit exit may still need manual Stop. Replay does not reconstruct still-running native daemons, which need new live evidence. Completely silent legitimate thinking beyond 150 seconds remains indistinguishable from a stall when all observed gates pass. The anti-duplication prompt is a behavioral constraint, not an exactly-once guarantee for side effects.
- Release scope: Git source, `v0.5.0` tag, GitHub Release, and local Paseo reload pointing back to the main checkout; no npm publication or Paseo daemon restart.
- All older records below retain their historical context. Their silence-never-intervenes / never-auto-continues policies are superseded by the guarded policy above; historical test counts and deployment claims do not describe this release.

## 0.4.3 release: Paseo 0.18.0 compatibility without an upper bound

- Reproduced on the local Paseo 0.18.0 daemon: the directory-installed plugin was `failed` solely because its manifest required `>=0.17.3 <0.18.0`.
- Changed `requirements.paseo` to `>=0.17.3`, retaining support for 0.17.3 itself without excluding later releases. Updated README and both overview documents. The development SDK remains pinned to 0.17.3; no dependency or provider implementation changed.
- Added `tests/manifest.test.ts` to guard the minimum-only range. It failed against the original manifest and passes after the fix. `pnpm typecheck`, all 234 automated tests (no failures/skips/cancellations), and `git diff --check` pass.
- Reloaded only `better-paseo-antigravity` on the existing 0.18.0 daemon: status changed to `running` with no load error. Provider diagnostics reported official agy 1.5.18, a successful ACP handshake, and `Status: Ready`; the daemon returned all 11 models and their thinking options.
- Scope: automated tests use the pinned 0.17.3 development SDK; 0.18.0 runtime checks cover plugin loading, provider diagnostics, ACP handshake and model discovery. No live model prompts, long-session/cancellation checks on 0.18.0, UI validation, existing-session changes, or daemon restart. Release scope: Git source, `v0.4.3` tag, GitHub Release and a registry update submission; registry publication requires upstream review and merge. No npm publication. Removing the version gate is not a guarantee against future API-breaking releases. Earlier version limits below are historical records, not current requirements.

## 0.4.0 release: ACP-only integration (quota queries removed)

- Breaking change for account safety and ToS compliance: removed the plan-quota usage source (`server/usage.ts` and `registerUsageSource`) because Google Antigravity's ToS requires external clients to use the official ACP protocol and prohibits wrapping or background-polling `agy -p` in third-party tools. There is no interactive, PTY, or private-API fallback; quota reporting will only be reconsidered if official ACP exposes a supported quota capability.
- The entry now registers only the ACP provider. Removed the quota implementation, query-only tests and headless-query fixture branch. Preserved all five status/installation tests in `tests/status.test.ts`, including handshake, safe login diagnostics, cold-start budget, timeout and custom command-prefix checks.
- Added `tests/contribute.test.ts`, which rejects every context API except `registerProvider` and verifies exactly one ACP provider registration and its cleanup. It failed against the previous usage registration and passes after removal.
- Retained native ACP `usage_update` fixtures and Watch coverage: these test session protocol behavior, not external account-quota queries. Other service code has no quota-source references.
- Verification: `pnpm typecheck`, all 223 tests from `pnpm test` (no failures/skips/cancellations), and `git diff --check` pass on the pinned SDK 0.17.3 after both implementation and independent code review. A repository-wide search found no remaining quota-query implementation or registration; matches are removal/historical documentation, the provider-only contribution guard, and native ACP session-update tests.
- Scope: Git source, `v0.4.0` tag and GitHub Release only. No dependency or compatibility-range change, live account query, model prompt, npm publication, installed-plugin update/reload or daemon restart is included.

All release records below are historical. Their quota-query implementations, tests, live probe results and quota-specific follow-ups are superseded by this removal and do not describe current capabilities or pending work.

## 0.3.5 release: safe usage error diagnostics (historical; feature removed)

- Reports recognized account/location eligibility and sign-in failures from official headless usage JSON even on nonzero exit. Missing executables, permissions, output limits, timeout/interruption and unknown exits have separate safe diagnostics; raw stdout/stderr and error causes are not exposed.
- The original discarded-error defect was reproduced with a real subprocess before fixing it. Thanks to lightSky's report and PR #3 for identifying the issue and proposing safe classification. This release does not include that PR's optional PTY adapter.
- Error envelopes are validated independently of success quota payloads. The first read-only Neon review identified a null-field edge case; eight new cases failed before the follow-up fix and pass afterward. The diagnostic envelope now accepts null error/response fields, without relaxing success-payload validation. Tests cover both fields, both exit statuses, eligibility and sign-in, null command payloads and privacy sentinels.
- Neon's second independent read-only review found no confirmed blocker for commit/publication. It rechecked the source, new tests, red/green logs and version/validation notes, and independently passed typecheck and diff check; it did not rerun the complete test suite. Low-priority timing-test, priority-test coverage and README wording suggestions remain non-blocking.
- Final automated checks: typecheck, all 285 tests (no failures/skips/cancellations), and diff check pass on the pinned SDK 0.17.3. Subprocess regressions include output overflow, execute permissions, signals, an actual 18-second timeout, malformed JSON and nonzero success-looking output. No dependencies or compatibility requirements changed.
- Before the null-field follow-up, a direct source-level real agy 1.5.17 headless query returned available with four quota windows in 8.933 seconds on macOS. The original account/location rejection was not reproduced on this host; synthetic subprocess failures validate its diagnostic handling. No new model prompts, UI checks or running-plugin deployment were performed.
- Scope: Git source, v0.3.5 tag and GitHub Release only. No Python/PTY fallback, npm publication, eligibility bypass, login changes, installed-plugin update/reload or daemon restart. This fixes error reporting, not the upstream eligibility rejection.

## 0.3.4 release: bounded Stop delivery and safe diagnostics

- Maintenance release covering 07cf333 and e7e286a. Final suite: 246 tests, typecheck and diff check. Development dependencies and compatibility requirements are unchanged.
- Release scope: Git source, v0.3.4 tag and GitHub Release only. No npm publication, installed-plugin update/reload or daemon restart. Real model-incident root cause remains unverified.
- Feature scope is stable; further changes should follow reproducible defects rather than speculative recovery or added features.

### Accepted Stop intent and diagnostic correlation

- 氖元素's high-thinking review of 07cf333 reproduced an empty/tool-only notice after an admitted Stop whose cancel frame was still queued. Friday added an assertion to the real-SDK blocked-approval test and observed it fail before fixing the behavior.
- Provisional Stop tokens now retain their original Turn owner. Notice suppression and legacy metadata use the same effective cancellation intent. Admission rejection removes only that token from its captured owner; delivery settlement preserves the admitted intent without changing either cancellation deadline. The token set is excluded from legacy log metadata.
- Stop diagnostics distinguish `rejected` admission from `settled` delivery, and retain the original turn ID after turn completion/replacement. Logs remain explicit allowlists.
- Real-SDK regression cases cover empty and tool-only endings with accepted/rejected Stop, including SDK-visible completed tool events, notice presence/absence, cancellation metadata and timeout correlation. Unit tests cover multiple intents, precise rollback across turn changes, wire cancellation preservation, settlement/idempotence and log schema/privacy. No auto-retry, runtime deployment, dependency change or model-setting change is included.
- Verification: typecheck and all 246 tests pass. 氖元素's high-thinking read-only re-review confirmed the P2 fix and rejected-Stop log distinction, with no blockers or new regressions. He independently reran typecheck, all 246 tests, diff check, the three Stop-intent tests, and three repetitions of the four accepted/rejected ending cases. This validates source and local simulations, not a real model-incident root cause or deployment of the running plugin.

### Stop delivery fallback and quiet diagnostics

- Design reviewed independently by 氖元素 and 搬砖工, then finalized by Friday in `docs/acp-stall-recovery.md`. All implementation and tests authored by Friday; no coding delegated.
- Before the fix, a new real-provider/real-SDK fixture with a 4 MiB prompt and paused CLI stdin failed to produce a bounded Stop result; the resume-reading control passed. After the fix, both pass. The payload size is a reproduction parameter, not evidence about a historical user incident.
- Explicit Stop gets an independent provisional token, rolled back on admission rejection and released on SDK request completion/failure. Turn changes do not release pending Stop delivery. Existing wire cancellation target clocks remain separate. All in-flight host request IDs are reserved until their SDK terminal event (or admission rejection), preventing Stop acknowledgement collisions in either direction; completed IDs can be reused. Ordinary prompts do not arm this fallback.
- Owned close actively rejects an in-flight write before waiting for process-group reap. A fixture ignoring SIGTERM verifies prompt rejection precedes the grace period and the process is ultimately gone. Existing EOF/EPIPE/UTF-8/backpressure tests continue to pass.
- Added metadata-only Stop logs and one quiet snapshot per active turn, after roughly 120 seconds of no live inbound activity or completed local write. Snapshot fields are allowlisted; unknown method names become `other`. No timeline notice, no silence termination and no automatic prompt replay. Legacy prompt-end/turn-end schemas remain intact via explicit metadata construction.
- Added tests for repeated/idle Stop, token settlement, turn changes, two-stage deadlines, restored approvals, clock jumps, no-output/thinking/tool/compaction/text activity, replay/session isolation, same-turn steering counts, stale write callbacks, privacy/schema, SDK write pressure including deferred steering, rejected/duplicate Stop, and owned close. Initial implementation passed 236 tests. After review fixes the full suite is 240 passing tests; typecheck and diff check pass. All five current pressure/cleanup tests were additionally repeated five times successfully.
- 老法师's first review reproduced reverse request-ID collisions and old-tool/retired-echo contamination of the quiet clock. Friday added failing regressions before fixing both. New tests use a valid request ID with an SDK-rejected extra field to exercise actual provisional-token rollback, independently verify quiet rebasing without an earlier Stop timeout, check completed request-ID reuse and reopened-transport isolation, and reproduce a real SDK turn ending while Stop remains blocked behind a large approval response. The last case verifies the turn ends before the independent Stop timeout.
- Coverage is not a claim that every proposed scenario was independently reproduced: request completion strictly preceding the send-admission Promise continuation was not forced in an integration fixture. The token is installed before dispatch and no post-admission callback arms it; ordinary completion/late callbacks and ID reuse are tested.
- Limitations: a prompt queued inside SDK before any started turn/observed cancellable work is not covered by the new Stop admission guard. Successful local write does not prove CLI receipt. Transport references are retained until SDK session closure/reopen so late terminal turn diagnostics survive process cleanup. No real-account/model stress test, host UI verification, plugin reload, dependency upgrade or deployment was performed. Historical Gemini/high-thinking fault cause remains unknown.
- 老法师's final read-only re-review passed with no blockers. He independently reran all 240 tests, typecheck and diff check, verified both fixes and examined the red/green and five-run pressure logs. Approval covers source and local simulated validation only; source work is not a running-plugin update.

## 0.3.3 release: review hardening

- Baseline: 559def0 (v0.3.2), typecheck and all 169 tests passed before changes.
- Cancellation now snapshots pending permission request IDs as independent targets, including idle restored approvals. Seven new Watch regressions failed before the fix and pass after it; skip/replay real-SDK fixtures verify bounded Stop failure without an active turn.
- Removed silence-only process termination and its unused progress clock/limit. Long quiet prompts wait for native completion or explicit Stop. Startup/control deadlines, cancellation deadlines, process-group cleanup and transport failure handling remain. Unit clocks cover extended silence; SDK fixtures cross the former scaled silence threshold and verify both responsive cancellation and forced cleanup.
- SDK 0.17.3/0.17.4 settles pending permission promises on transport failure but emits no individual permission_resolved events in that path. runtime_failed is the host cleanup boundary. Actual UI dismissal remains unverified; fixture success is not a UI claim.
- Usage/installation errors are fixed diagnostics without raw output or causes; installation cancellation retains a safe AbortError. Invalid/non-positive reset timestamps become null while valid past timestamps and durations remain. Session usage merges scope.env over launch.env for identity and execution. Custom ACP data directories are rejected safely with distinct account keys, not silently queried through the default store.
- Read/search details retain existing text output; edit_file presentation inputs gain SDK aliases while native diffs remain authoritative. Tests cover empty/whitespace edits, structured outputs, nulls and a 500,000-character result. Missing approval rawInput becomes null, preserving 0.17.3 safety and 0.17.4 plain-text permission detail.
- Replacement tracking uses per-session clientMessageId sets settled by prompt_result events and admission rejection, not send Promise completion. Real-SDK tests cover rapid replacements and a rejected replacement that must not suppress the original turn's notice. Whole-turn steering statistics are unchanged, with new regressions for follow-up tools and old results.
- Shared CLI version parsing accepts v-prefixed versions; the minimum remains 1.5.15.
- Current checks: typecheck and all 218 automated tests pass on both @getpaseo/plugin 0.17.3 (worktree) and 0.17.4 (isolated /tmp dependency environment). The 0.17.4 run sets SDK_PERMISSION_DETAILS=1 to assert plain-text and edit approval presentation (including empty replacements and native diff priority). git diff --check passes. The worktree package/lock remain pinned to 0.17.3.
- Not implemented without reliable evidence: API Key no_quota classification (exit code 2 is ambiguous). Development validation did not include real model prompts, live quota probes, installed-plugin reload, native long-running stress tests or desktop/mobile UI verification. Release scope is the Git source, v0.3.3 tag and GitHub Release; no npm publication or running-plugin deployment. Full access ambiguity policy, wire approval IDs, frame limits and Paseo <0.18 compatibility are unchanged.
- 老法师 completed the initial read-only review: no confirmed blocking defect; independently passed typecheck and diff check, and inspected (not reran) the then-214-test logs. His follow-up identified missing async queued-failure and edit-permission coverage. Friday added admitted queued requests failing individually on close, clean reopen/empty-turn behavior, and 0.17.4 edit permission detail assertions; both SDK suites now pass 218 tests. A local agy acp --help check also exposed underscore data-directory aliases and --cli_dir_name; these now receive the same safe refusal and account isolation tests.
- Remaining identity uncertainty: account keys recognize HOME/ANTIGRAVITY_HOME and explicit ACP data-directory flags. Whether other environment selectors such as GEMINI_HOME change actual CLI quota identity has not been established; the adapter does not hash entire environments or secrets to guess identity. No claim of complete multi-account selector support is made.
- 老法师 also approved the added changes in a second read-only review, with no new confirmed defect. The close/reopen queued-failure fixture does not independently prove per-ID cleanup without closure, since session.closed also clears the queue. He inspected the updated 218-pass logs without rerunning tests. 氖元素 also approved the follow-up changes with no new confirmed defect; independently passed typecheck and diff check and inspected the two 218-pass logs (did not rerun integration tests). All implementation and follow-up changes were authored by the primary Friday agent.
- Non-blocking follow-ups retained after review: empty HOME/ANTIGRAVITY_HOME values can produce cwd-relative account keys (CLI fallback identity has not been verified); malformed/duplicate clientMessageId admission boundaries are not hardened beyond normal unique-ID inputs; Usage.launches retains environment snapshots without eviction. No speculative environment fallback or cache eviction policy was introduced, since either can change identity or invalidate still-used locators. Host rendering of thrown usage errors versus explicit error reports remains unverified.

## 0.3.2 release — turn-end notices and diagnostics

- Completed foreground-tool turns without subsequent nonblank assistant text emit one `antigravity-tool-only` info notice before the terminal turn event; failed tools are described as failures. Truly empty turns retain `antigravity-empty`. Canceled/replaced turns, detached tools, replay/retired echoes, synthetic completions and carry-over results cannot trigger the new notice.
- Watch tracks text and real tool terminals in wire order; detached classification matches the SDK's `IsDaemon` / named `schedule` policy. `[antigravity:prompt-end]` and `[antigravity:turn-end]` log single-line JSON metadata only: IDs, timestamps, state/allowlisted stop reason or numeric error code, flags and counts. No prompt, assistant/reasoning text, tool payload, path or raw error message is logged.
- Added 24 focused unit/real-SDK tests for parallel tools, opening/inter-tool/final text, same-chunk frames, deferred settlement, failed/detached tools, cancellation/replacement (including `end_turn` cancel replies), ownership/replay filtering and metadata privacy. Deferred tests scale only the SDK quiet window; replacement tests verify prompt counts.
- `pnpm typecheck`, all 169 tests (including the unchanged 145-test baseline) and `git diff --check` pass. Independent Neon and DeepSeek read-only reviews found no blocking defects; both independently passed these checks. No auto-retry, waiting notices or 15-minute watchdog changes.
- Release scope is Git source, the `v0.3.2` tag and GitHub Release. No live-account/UI validation, plugin reload or daemon restart was performed.

## 0.3.0 release

- Requires official agy >=1.5.15 and Paseo >=0.17.3 <0.18.0 on macOS/Linux.
- Includes the agy baseline and advisor follow-ups below, plus the previously unreleased ACP output, quiet-waiting and session-directory fixes.
- Release checks: typecheck, 145 automated tests and git diff --check pass. Neon completed two read-only review passes; an independent DeepSeek review found no new blocking defects and independently passed all 145 tests.
- Release scope is Git source plus a GitHub tag/release. This release was not installed/reloaded into the running daemon and has not received new real-account or UI validation. Historical live-validation records below apply only to their stated revisions.
- Non-blocking follow-ups: optional v-prefixed version output support, summary wording and additional timing fixtures. Complex native question/form behavior remains unverified.

## Historical baseline

The sections below retain their original validation context; “unreleased” identifies the stage at which those checks were recorded.

Environment: macOS, Paseo 0.17.3, official `agy` 1.5.15. This is a targeted follow-up to 0.2.1, not a new provider architecture.

## Neon advisor follow-up (unreleased)

- Independent Neon review reproduced a real-SDK same-chunk load/live race missed by the 260ms delayed fixture. The new same-chunk skip/replay cases failed before the fix.
- The transport now inserts a one-off scheduling barrier after a successful load response for the pinned SDK's asynchronous replay exit. This is not an output quiet timer. The first anonymous live text run receives an isolated stable message ID so it cannot append to anonymous historical text; native message IDs and content are unchanged.
- CLI version probing is shared by status and connect. Direct connections reject old/unrecognized versions and a missing acp argument. Mock-only tests explicitly inject a version checker rather than granting a production launch-argument bypass.
- Two independent Neon review passes identified the load scheduling race, direct-connect version bypass, synthetic-ID lifetime across prompts, and empty-string ID handling. The latter two were reproduced with new tests before fixing them: outgoing prompt/load clears the session-specific first-run identity, and empty IDs follow the pinned SDK\'s anonymous-message semantics.
- Added skip/replay real-SDK regressions for two pure-text prompts after restoration, both with and without prior autonomous output. Replies retain separate IDs and text, without synthetic restoration IDs leaking into user turns. Unit tests cover session isolation, repeated loads and empty IDs.
- Typecheck, all 145 tests and git diff --check pass after the final fixes. Neon independently ran the earlier 139-test suite; the final six tests and fixes were verified by the primary agent. No installation, reload or publication.
- SDK limitations remain: restoration approvals can precede session.opened and initial Full access configuration; permissions keyed by identical toolCallId can collide; an idle restored approval has no active turn for interrupt cleanup. Real host/UI behavior and native wire payloads require separate validation. Do not treat concurrent distinct-tool mock approvals as proof of those cases.

## agy 1.5.15 baseline (unreleased)

- Minimum supported CLI is now 1.5.15. Status checks reject older versions; fixtures cover 1.5.0, 1.5.14, 1.5.15, 1.5.16, 1.6.0, 2.0.0 and unrecognized version output. No CLI installation or upgrade was performed.
- Removed the transport's global 200ms replay quiet timer and the SDK's post-ready skip-until-prompt guard. Native history must precede the load response, as documented in upstream 1.5.15. Pre-1.5.15 late-history fixtures are intentionally replaced by this ordering, not retained as supported behavior.
- The watch exits replay on the native load response. Historical tools remain excluded; autonomous tools arriving afterward participate in cancellation tracking without needing a user prompt.
- A regression verifies a load reply precedes continuous live updates rather than waiting for silence. Real-SDK fixtures verify post-ready autonomous text/tool output in both skip/replay modes without a new prompt. Large fragmented Unicode history and a paused consumer remain covered using native response ordering.
- Real-SDK fixtures verify two pending approvals during restoration in both history modes, independently routed allow/deny replies in reverse order, and resolution events. These are synthetic standard ACP permissions, not proof of agy's proprietary forms, free-text questions, remote dismissal, or all Full access question behavior. Those require separate native protocol/UI validation.
- Command mapping preserves explicit kinds, recognizes swarm/thinking, and leaves unknown names neutral. The pinned SDK currently does not pass skill provenance from ACP, so this deliberately avoids claiming reliable skill classification.
- Typecheck and all 131 tests pass. The new transport/watch/version counterexamples failed before their fixes. No live model prompts, installed-plugin reload, deployment, or mobile UI validation were performed.
- Retained bounded cancellation/process cleanup, native-output mapping, and SDK background-tool deferral. Removing background deferral was not necessary for the replay fix and remains a separate compatibility decision.
- This section supersedes the replay-timer/late-history claims in older validation records below.

## ACP fidelity follow-up (unreleased)

- Tool text carried only in ACP `content` is exposed to the pinned SDK through `rawOutput` when no explicit `rawOutput` is present. Original content blocks, native structured output (including explicit null/empty values), and diffs are preserved. Snapshot updates replace text rather than accumulating duplicate content; shell details accept plain text output.
- Two wire-level counterexamples failed before the mapping fix. Real-SDK tests verify shell and MCP text results and native diff presentation.
- Empty-result warnings now require a completed turn with neither nonblank assistant text nor a live wire-confirmed completed/failed tool result. Watch excludes replay and retired tool echoes; SDK-synthesized terminal rows cannot suppress warnings. Pending calls and reasoning alone do not suppress warnings. Tests verify tool-only turns do not warn and a subsequent genuinely empty turn still does.
- A slow-consumer test exposed read-ahead growth: every consumed frame resumed another pipe chunk even when decoded frames remained queued. The transport now drains decoded frames before resuming stdout. The regression sends 2,000 Unicode frames (roughly 14 MB), confirms the producer remains backpressured after 600 slow reads, then verifies all frames arrive unchanged and in order.
- Additional pressure tests verify 10,000 fragmented mixed text/tool events and bounded cleanup when canceling an output flood. These are automated fixture tests, not a UI latency benchmark, RSS bound, or proof of indefinite memory stability.
- Independent review identified and prompted fixes for replay completing while stdout was paused, synthetic tool terminalization hiding empty results, stale fallback text after content replacement, and later content overriding native output. Regression tests cover all four, including real-SDK history ghosts/pending tools and structured shell output preservation.
- Replay quiet time does not advance to completion while stdout is paused; resumption starts a fresh quiet window. Output provenance is scoped by transport/session/tool and cleared on transport close. It stores only source markers, not payloads, and grows with distinct tools like SDK snapshots; no eviction is used because late updates must retain their native-output protection.
- All 119 automated tests, `pnpm typecheck`, and `git diff --check` pass. Both independent reviewers reran the tests and approved the fixes; rollback probes also confirmed the new regression tests detect the original failures.
- Explicit native `rawOutput` (including null/empty values) remains authoritative, even when content text also exists. Multiple text blocks are joined with a display newline; this is not a byte-for-byte stdout representation. Non-text blocks remain on the wire, but this fallback does not add SDK rendering support for images/audio/resources. ACP snapshot semantics are followed; agy-specific delta behavior has not been confirmed live.
- Empty-result warnings reflect the evidence available when the turn completes. A tool result that arrives afterward can coexist with an earlier warning; the warning is not retracted. The plugin does not delay completion indefinitely waiting for possible late output.
- Under an extremely stalled consumer, stdout backpressure can delay cancellation acknowledgments beyond the fixed timeout and trigger bounded process cleanup. Timeout protections remain enabled; this is not a guarantee of preserving a stalled runtime indefinitely.
- No live account prompts, installed-plugin reload, mobile UI validation, or deployment were performed for this follow-up.

## Issue #1 follow-up (unreleased)

- Removed both no-progress notices, their per-turn state and the 30-second hint timer setting. Idle sessions and quiet active turns now wait silently.
- Startup, cancellation and 15-minute inactivity failure handling are unchanged; foreground tools and pending approvals still prevent silence-only termination. Cleanup failures and empty-result warnings remain visible.
- `pnpm typecheck`, `git diff --check` and all 92 tests pass. Watch tests cover repeated quiet intervals, subsequent turns, idle sessions and long-running tools; real-SDK tests with a mock CLI verify quiet waiting and preserved concrete failure diagnostics.
- Documentation and plugin descriptions now describe quiet waiting. Existing timeline notices are not removed. No installed plugin reload, live CLI run or UI verification was performed for this change.

## Issue #2 follow-up (unreleased)

- Session-list `cwd` values are normalized before publication to Paseo, which validates the directory before `session.open`. No persistence, title, timestamp or transcript fields are rewritten.
- Explicit local file URLs are converted with `fileURLToPath`. Pathless `file://` and `file://localhost` inputs stay unchanged instead of becoming `/`; explicit root URLs still work. Ambiguous URLs, encoded separators/NULs (including `%5C` on POSIX) and encoded dot-segment traversal are left unchanged. Bare absolute paths are decoded at most once, only after the original entry returns `ENOENT` from `lstat` and the decoded path is an existing directory according to `stat`. Literal entries, dangling symlinks and unknown filesystem errors are preserved.
- Normalization is synchronous to preserve event order. Repeated cwd values share a result only within one `sessions` event; later events recheck the filesystem. This reduces duplicate I/O but does not impose a time bound on slow mounts.
- The original real-SDK regression failed before the fix for both an encoded Chinese directory and a file URL. Review follow-up counterexamples for pathless file URLs and dangling symlinks also failed before their fixes. All 91 tests and `pnpm typecheck` now pass on macOS with the pinned `@getpaseo/plugin` 0.17.3 development SDK.
- Twenty-five added tests cover Chinese/nested paths, spaces, special characters, literal percent names, one-pass decoding, valid/dangling symlinks, file URL boundaries, invalid encodings, unsafe paths, missing directories, files, filesystem errors, per-event deduplication, filesystem changes between lists, mixed/duplicate session rows and empty lists. The real SDK with a mock ACP server resumes the original native session using the corrected process directory, reports the corrected opened cwd and replays encoded transcript text unchanged.
- Real CLI validation passed with official `agy` 1.5.16 and `gemini-4-neon`: a new synthetic conversation in a temporary Chinese/space directory appeared in the unmodified SDK's list with an encoded cwd. The patched list restored its actual directory and preserved its metadata. Native filtering by the actual cwd found the same session; loading it with the corrected cwd succeeded and replayed the synthetic marker with the original persistence identity.
- The installed plugin and daemon were not changed. Actual import through the Paseo UI, including the reported daemon 0.17.4 environment, remains unverified. The release validation below is the previous 0.2.2 record, separate from this follow-up.

## Changes and regression evidence

| Issue | 0.2.2 fix and evidence |
| --- | --- |
| Late replay leaking after ready | Retains the transport's 200ms byte-aware boundary and sets SDK `loadReplayQuietPeriodMs` to 1 instead of 0. This preserves the SDK's `skip` guard until the first new prompt. Real-SDK tests cover both history modes, history arriving at 260ms, ghost tools, and the next prompt completing. Large fragmented UTF-8 replay remains covered. |
| Follow-up removing preserved background tools | Removed whole-turn `settle()` cleanup. Retires individual tools on explicit ACP terminal updates or SDK completed/failed/canceled tool events. A test keeps a background tool active across an auto follow-up beyond the scaled silence deadline, then verifies its completion. |
| Cancel deadline crossing into later work | Request IDs and tool IDs retain separate cancellation timestamps. Completing a target releases only its own deadline; later targets receive their own deadlines; repeated Stop does not postpone an existing deadline. Tests cover response order, repeated cancellation, new tools, and similar tool/request IDs. |
| Status probe cold-start inconsistency | Version check and handshake share a ~95-second budget. Recognized fixed transport diagnostics preserve sign-in guidance without exposing raw exec/SDK output or authorization URLs. Tests use scaled budgets for slow-start, timeout and redaction cases. |
| Final pre-sleep timer slice | Rebase stale timestamps older than 5 seconds and future timestamps after clock regression, including work started after the last tick. Preserve fresh post-wake cancellation deadlines. Tested with injected clocks, not a physical lid-close test. |
| Missing exit diagnostics | Flush final frames first, then wait at most 100ms for the exit event. Include an exit code or signal when available. Exit code 17 and SIGTERM are verified in both SDK runtime-failure and failed-turn events, including the generic `ACP connection closed` variant. |

## Verification

- Before implementation changes, six added counterexamples failed on 0.2.1: two late-replay modes, preserved background work, an old cancel killing a new request, a later cancellation inheriting an earlier deadline, and the pre-sleep final timer slice.
- `pnpm typecheck`, `git diff --check`, and all 66 tests pass.
- Corrected older unit tests that assumed a prompt/turn ending implied all tools ended. They now simulate explicit SDK tool-terminal events; real-SDK cancellation coverage still passes, and a new RPC-error integration test verifies stale tools do not poison the next turn.
- Paseo's installed compiler built the server bundle. The plugin was reloaded only with no running Plus requests. A separate test agent using `gemini-4-neon` / `high` / `default` returned `PASEO_022_OK`; reloading that test agent and asking for the marker returned it again. No existing user conversation was prompted or archived.
- Installed usage source: `antigravity-plus`, `available`, 5 windows. No CLI login or credentials were changed.

## Limits

These checks validate the listed scenarios, not indefinite stability. Late-history protection follows the SDK's first-new-prompt boundary. Native SQLite/inbox/transcript inspection, hidden upstream-error classification, orphan-subagent detection, Windows support and Paseo 0.18 compatibility remain out of scope. Long tools that never report completion can still require manual Stop. Real long-running subagent stress testing and mobile visual testing were not performed.

During the earlier 0.2.1 installed test, one post-reload request exceeded 90 seconds without a reply; Stop, a subsequent new turn and a later reload succeeded. Its root cause remains unknown. The successful 0.2.2 checks do not retroactively diagnose that incident.

## Historical 0.2.1 validation record

The following is the previous release's record; its whole-turn cleanup and replay-timer assumptions are superseded by the 0.2.2 changes above.

Environment: macOS, Paseo 0.17.3, official `agy` 1.5.15.

## Issues Addressed

| Issue | 0.2.1 Resolution & Evidence |
| --- | --- |
| Idle cancel killing or poisoning next turn | Cancel deadline is armed only when active prompts or foreground tools exist; cleared when idle; follow-up prompts do not disarm an in-flight cancel. Verified by unit tests, SDK integration tests, and live CLI runs. |
| History replay and canceled tool-call leaks | `session/load` replay updates are excluded from live tool state; cancel and RPC failures clear transient state; SDK turn settlement clears stale tools; late updates for retired tool IDs are ignored. |
| Specific errors swallowed by SDK | Preserves the transport/watch failure reason before closing; replaces only known generic SDK messages (`ACP transport closed unexpectedly`, `Connection closed`, `ACP turn failed`) on `runtime_failed` and failed turns without overwriting meaningful upstream errors. |
| Process-group signal races | Extracted testable `stopGroup`; treats `ESRCH` as terminal without re-signaling; bounds `EPERM` retries; still attempts `SIGKILL` if `SIGTERM` fails; reports unconfirmed cleanup rather than hanging the close promise. |
| Large history replay truncation | Moved the 200ms quiet boundary into the byte-aware transport; holds the `session/load` response until no partial frame remains and the quiet window elapses while streaming history notifications inside the SDK replay window; disabled the SDK's second blind timer. Tested with 300 KB fragmented, multi-byte UTF-8 histories spanning >200ms. |
| Shutdown ordering and grace period | Calls `core.close()` first for native `session/close`; falls back to forced cleanup after 5s total grace; `SIGTERM` grace is 1s; concurrent `close()` calls share one promise. Verified when session open hangs. |
| EOF, EPIPE, and backpressure | Flushes `decoder.end()` and parses trailing frames without a newline on EOF; avoids immediately erroring the readable stream on `EPIPE`; does not fake EOF while a slow consumer pauses stdout. |
| Duplicate notices and invalid dismissal | Removed ineffective dismissal notifications; emits at most one no-progress notice per wire prompt turn. |
| Resource and config hygiene | Cleans up `hasText` on terminal events; unrefs monitor timers with a 10ms minimum interval; rejects non-positive watch limits; preserves command prefixes before `acp` in `inspect`; removed direct `esbuild` dependency. |
| Sleep / wake recovery | Detects timer gaps >5s or clock regressions and resets pre-sleep progress and request timers without resetting cancels issued after wake. Verified with injected clock tests (no physical lid-close test). |
| Status and usage reporting | Restored real ACP handshake and SSH environment hints in `status`; registered `antigravity-plus` usage source parsing `agy -p /usage --output-format json`; verified 5 live quota windows. |

## Automated & Live Verification

- All 6 regression cases added before the fix failed beforehand and pass after the fix.
- `pnpm typecheck` passes.
- `pnpm test` passes all 49 tests, including real Paseo SDK integration with a mock CLI fixture.
- Local Paseo compiler builds the server bundle cleanly and loads the plugin in `running` state.
- Standalone `status` check verified CLI version check and ACP handshake; `usage` source returned `available` with 5 quota windows.
- Installed plugin verified end-to-end in Paseo (`gemini-4-neon`, thinking `high`, mode `default`), including stop/recovery and reload context persistence without auto-resending prompts.

## Known Boundaries

- Addresses known provider defects rather than guaranteeing immunity from upstream network, quota, or long-task failures. Normal long tools and pending approvals are not killed for silence; a tool that permanently fails to report a terminal state still requires manual stop.
- Does not read native session SQLite files, inboxes, or transcripts.
- Does not create an OAuth page, copy credentials, modify `GEMINI_HOME`, `SSH_*`, or `BROWSER`, or alter built-in providers or native session data.
- `Full access` remains opt-in; migration from built-in provider sessions, Windows support, and Paseo 0.18 compatibility are out of scope (`>=0.17.3 <0.18.0`).
- No-progress notices remain timeline history items in Paseo 0.17.3; mobile visual testing and heavy real-world long subagent stress tests were not performed.
