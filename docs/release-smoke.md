# Opt-in live release smoke (source checkout only)

This smoke loads `test/live-release-smoke.ts` as a **test-only Pi extension**. Its `release_smoke` tool calls the actual registered `herd` and `herdr` tools with `ctx.executeTool()`: host validation, approval hooks, routing/auth, terminal boot, worker sessions, collection, acceptance, and targeted close all remain active. It does not call an internal scheduler directly or ask nested parent agents to infer success.

**Not part of `npm test` or CI.** Only its offline assertion tests run there. This document ships in the published package, but `test/` (the driver, offline tests and fixtures) does not; executing the smoke requires a source checkout, not just an npm installation. No new runtime dependency or configuration is needed.

## Preconditions

- Operator authorization for provider usage: public routing/Jev and three real worker tasks can incur hosted usage. Never run this from a herd worker.
- A supported **real Pi parent in Herdr**, with worker-terminal lifecycle support, configured public workers, available authentication, and normal approval hooks. Pi must support guarded nested tool execution (`ExtensionToolContext.executeTool`, documented/tested against installed Pi 1.9.1). Older Pi fails rather than using unguarded calls.
- A dedicated new parent session, with no tracked jobs, active local/model seats, or private conversation history, in a disposable directory containing only the copied public fixture. `herd status` must expose `details.seats = { local: number, model: number }` from the independent local lock and model monitor; missing counts fail closed. No production checkout, browser data, credentials, or unrelated files. Worker policy is an accident guard, **not an OS sandbox**; use normal trusted workers/extensions.
- Keep this parent focused; don't switch terminals during the run. The driver never focuses, splits, sends terminal commands, or closes unrelated jobs. It checks parent terminal identity before/after; **visually verify focus and unchanged parent dimensions yourself** (identity alone does not prove visual focus).

## Exact operator setup and invocation

Run these yourself from this source checkout; do not have a worker launch Pi. Use a platform-equivalent temporary-directory/copy operation on Windows.

```sh
repo="$PWD"
fixture="$(mktemp -d "${TMPDIR:-/tmp}/herd-release-smoke.XXXXXXXX")"
cp "$repo"/test/fixtures/release-smoke/* "$fixture/"
printf 'Disposable fixture: %s\n' "$fixture"
cd "$fixture"
PI_HERD_RELEASE_SMOKE=1 pi -e "$repo/index.ts" -e "$repo/test/live-release-smoke.ts"
```

Start this Pi process inside an operator-selected supported Herdr terminal. Do not load the fork twice: if the source checkout's `index.ts` is already enabled globally, omit the redundant `-e "$repo/index.ts"`. Resolve trust/auth/config normally; never suppress an approval hook or force a fallback to make the test pass. If Pi or another extension creates extra files in the fixture before invocation, the pristine-fixture guard refuses it: inspect them and prepare a fresh fixture, don't weaken the guard. Copy fixture files as shown, never symlink or hard-link them: inputs and validated outputs must have exactly one filesystem link, checked before and after each descriptor read.

In the new Pi parent, submit exactly:

```text
Call release_smoke once with {"confirm":"public-synthetic-only"}. Do not call herd yourself, delegate orchestration, edit fixtures, or claim success unless that tool reports PASS.
```

Approve the explicit LIVE smoke confirmation and any normal host/provider approvals **only if authorized**. The model's one job is invoking this test tool; the deterministic driver owns every subsequent action and assertion. If the model does not call it, the smoke has **not run**. A refusal is failure, not a skipped success.

A successful invocation returns `Release smoke PASS` and creates `smoke-evidence.json` with `passed: true`, run directory, all three job IDs, and completed assertion phases. Failed assertions/host errors create `passed: false` plus the failure and cleanup instructions after fixture preflight. Guard/confirmation failures before execution do not create a result file. Never treat a model's prose, an idle terminal, or a missing evidence file as passing evidence.

## Assertions

Before creating the run or admitting any workers, the driver requires no tracked jobs, zero queue reservations, and zero independent local/model seats in this dedicated parent.

1. Two independent public writers own only `a.txt` and `b.txt`, respectively. The report-only reviewer has `after=` containing **both** job IDs.
2. Both writers reach actual **completed**, not accepted, and release their reservations. Verify files contain exactly `A\n` and `B\n`; handoff artifacts contain `A-OK\n` and `B-OK\n`; collect both.
3. Over a bounded observation window, the reviewer remains **queued**, reports an acceptance dependency, has no reservation, and has not produced its artifact while neither writer is accepted.
4. Accept just writer A. Repeat that queued/no-output/no-reservation observation while writer B remains completed/unaccepted.
5. Accept writer B. The reviewer must complete; validate exactly `REVIEW-OK\n`, collect and accept it. All three jobs must be accepted; every tracked queue reservation must have **`held === false`**, including the final reviewer, and **`details.seats.local === 0` and `details.seats.model === 0` before cleanup**. Closing workers must not hide a seat leak.
6. Close only the three job IDs created by this invocation through registered host actions. Recheck every tracked queue reservation and both independent seat counts are zero after closing. Normal close guards remain in effect. No bulk close/abort, no unrelated terminal actions.

The default total deadline is 15 minutes; each host call has a 2-minute deadline; each acceptance hold is observed for at least 1.5 seconds. Escape cancels the driver. Missing runtime/auth, failed/blocked/aborted jobs, soft tool errors, approval refusal, corrupt output, held reservations, or timeout fail honestly. Queued capacity is permitted only while the total budget remains; an indefinitely queued job cannot pass. The driver never changes model routing, raises capacity, or opts private work into hosted fallback.

## Cleanup / retry

On success, smoke worker terminals are targeted-closed. The public fixture, evidence, run artifacts/journal and session remain for inspection. Record the PASS evidence and manual focus/dimensions check before discarding them.

On failure, the driver intentionally leaves workers for operator inspection, **not automatic stopping/closing**. In that same parent inspect `herd status` and the evidence's run/job IDs. Abort/close only confirmed smoke jobs with ordinary `herd` actions (for example `{"action":"close","jobId":"<one smoke job>","timeoutMs":30000}`); respect any refusal. If a spawn timed out, cancellation does not prove admission stopped: inspect this dedicated run's status/journal for an additional job before cleanup. Never use `all=true`, close the parent, or stop unrelated terminals. Do not delete fixtures while a worker may still use them. Never assert zero reservations when close/stop was unconfirmed.

Once every smoke worker is confirmed stopped/closed and no reservation remains, remove only the recorded disposable fixture directory if desired. Run artifacts live separately at the evidence's `runDir`; preserve them as release evidence or remove only that exact run after checking it contains no unrelated work. Start another **fresh fixture and fresh parent** for a repeat; existing evidence/data are deliberately refused, not reset/overwritten.

## Offline checks

```sh
npm run test:release-smoke:offline
npm run typecheck
```

Offline tests inject a fake host **only to test the driver**: acceptance-order assertions, independent writer contracts, queue reservation leaks, nonzero local/model seats with `held=false` before admission and before/after closing the final reviewer, missing seat-count refusal, refusal/missing-runtime/hung-call failure, opt-in/TUI/worker guards, fixture symlink/overwrite refusal, and multiply linked inputs/outputs (including a link introduced during a descriptor read). They launch no terminals and make no provider calls. Passing them is not evidence of a live extension lifecycle run. The live run and visual focus/dimensions check must be performed and recorded separately before release.
