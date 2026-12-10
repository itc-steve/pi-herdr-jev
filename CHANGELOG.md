# Changelog

Fork changes to `pi-herdr-jev` are listed first. The original pi-herdr history below is retained as provenance, not claimed as new fork authorship.

## [0.0.3] — 2026-12-10

### Changed

- Herd now refuses to launch a worker on any platform if it would inherit the parent pane’s Ovis hook for approvals and live replies. Launch the worker separately through Ovis to give it its own hook.

### Fixed

- `herdr list` on herdr-core no longer shows other machines’ terminals. Label lookups and worker cleanup now ignore those terminals, even when labels match.

## [0.0.2] — 2026-12-03

- On Linux, Herd now refuses to spawn a worker if it would inherit its parent pane’s Ovis approval hook. The check runs before Jev receives the task, the job is queued, or a terminal opens. It applies to both Herdr TUI and core; spawns without a per-launch hook are unchanged.
- If you see this refusal, launch the agent separately through Ovis so it gets its own approvals. Herd cannot yet request a child-specific hook. Do not disable approvals to work around the refusal.
- Development now targets the latest stable Pi rather than the 1.5.2 pin. Run `npm run test:latest` to refresh dependencies and test; the lockfile records the release baseline. This release requires Pi 1.8.0 or newer.

**Verified on Linux:** Typecheck and all 611 tests passed on Pi 1.8.0 with the Ovis 0.5.14 bridge test enabled. No Windows or visual model-menu testing was performed. `npm audit --omit=dev` reported no findings; the full development tree had two moderate transitive findings and no high or critical findings at release time.

## [0.0.1] — initial public snapshot

### Security

- Reject explicit `private=true` messages before public-worker continuation or mailbox delivery. Restrict signed/opaque replay exemptions to actual transcript/provider blocks so ordinary tool data cannot bypass redaction by using signature-like field names or forged thinking objects.
- Enforce the trusted-private routing floor despite user model preferences; sanitize hosted Jev inputs, recognize `[REDACTED:category]` markers, and reject sensitive follow-ups to nonprivate workers.
- Teach every parent/worker the no-bypass rule. Keep untrusted-session masking active when private dispatch is disabled; cover nested/split tool output, system context and default summary preparation. Document remaining redaction coverage gaps in `docs/redaction-coverage.md`.

### Added

- Hosted TypeSafe Jev worker selection through Pi 1.5.2's model registry, without changing the main conversation model or adding a runtime SDK.
- Shared tool/slash pre-admission routing, validated confidence/probabilities/worker allowlists, private floors, bounded attempts, serialized interactive recovery, and fail-closed headless/cancel behavior.
- Synthetic classifier/UI/admission tests and original-checkout checksum verification; no live service, installation, worker launch or publishing checks.
- Explicit private-worker allowlist with local-first availability checking and an allowlisted OpenRouter DeepSeek V4.1 Flash fallback for an offline local model server. Remote private workers retain private-session safeguards; ZDR is operator-managed, not enforced by Herd.

- Explicit acceptance history, separate from completion, with write-before-release behavior, idempotency, malformed-record handling, and interrupted-journal-tail recovery. Journal guidance recommends skipping only accepted goals; history does not restore the queue.
- Content-free routing receipts in spawn/status, retained through worker boot; current queue blockers come directly from dependency, shared-capacity, ownership/output, and predecessor checks.
- A 40-scenario offline routing-policy evaluation with synthetic profiles and canned classifier/health boundaries, included in the normal test suite. No live accuracy, latency or cost claims.

### Changed

- Local model defaults, example catalog and README now use `bonsai/Ternary-Bonsai-2.5-27B` with thinking `xhigh`. The Pi model entry maps `xhigh` and sends it as `chat_template_kwargs.reasoning_effort`. Omitted local thinking defaults to `xhigh`.
- Public and private workers now use the same Pi tool configuration on both terminal backends, including CLI tool filters and explicit extensions. Private routing no longer disables native MCP or deferred tool discovery.
- Local model defaults, example catalog and README now use `vllm/qwen3.8-pi` with thinking `off`. Explicit model/thinking settings and installed user catalogs are not rewritten.
- The generated catalog and shipped example enable private execution with `local` first, then hosted `deepseek` (OpenRouter DeepSeek V4.1 Flash/high). For local-only execution remove `deepseek` from `private.workers`. Existing configs are not rewritten.
- Astra uses `openai-codex/gpt-6.2-astra:xhigh`. Jev matches the user's requested profile separately from workload fit: explicit routing and highest-effort guidance win for public jobs, without widening the private trust boundary or sending additional conversation history.
- New package identity; one herd delegation tool no longer asks the model to choose worker/model/thinking. Legacy overrides cannot bypass routing; configured thinking is retained with the inherited Pi capability clamp.
- Routing separates privacy from worker ranking: regardless of user direction, public execution requires 0.8 non-sensitive confidence and uncertain privacy automatically uses trusted-private execution. Uncertain task size and moderate worker-choice confidence or winning share do not block dispatch. The validated top-ranked worker is used as-is; trust allowlists, structural/distribution validation, winner consistency, and registered/available worker checks are unchanged.
- Public work follows the user's applicable preference or Jev's task-fit choice, without a small-to-local override. Masked examples no longer force private routing or append instructions to tool output. `private=true` takes precedence in routing receipts.
- Jev sees worker availability, not the private allowlist. Explicit/private-classified tasks require private-enabled, allowlisted execution (local-only unless explicitly configured otherwise). Existing executor, terminal backends, queues, ownership, redaction, mailboxes, and acceptance workflow are inherited.
- Terra medium, Sol medium/high and Astra xhigh subscription profiles share OpenAI concurrency. Luna and Google Neon are removed from the example and generated defaults.
- README now focuses on standalone Herdr/Ovis plugin usage and requires Wayland Linux and native Windows 11 as platform targets, distinguishing automated coverage from unverified live desktop operation.
- Original pi-herdr and competing implementations must not be loaded together; settings checks recognize npm identities and local manifests, and permit the original package only when both its extensions and skills are disabled.
- Removed the `/herd models` slash subcommand (parser route, help line and completion removed); the herd tool `models` action remains for model diagnostics. Slash help and recovery prompts now point to the tool action instead.
- Trimmed the `/herd` slash interface to `/herd help`, `/herd status` and `/herd abort` (abort keeps its `jobId=`, `all=` and `timeoutMs=` arguments and validation). The run/spawn/journal/accept/peers/message/messages/steer/wait/collect/reset/close routes and completions are removed; every remaining herd operation goes through the herd tool actions, and removed routes now fall back to normal unknown-subcommand handling.
- Removed the Herd status footer/chip: lifecycle and queue events no longer publish the belowEditor "herd ● …" widget or status-bar entry; only job notifications (`ui.notify`) and herd status action output remain. Legacy status/widget keys are cleared on session bind so chips painted by earlier versions disappear after /reload, and the footer-only binder helpers and tests were deleted.

### Fixed

- Resolve Herd config, implicit run storage and package-conflict checks against Pi’s active profile. Both worker launch paths propagate that profile and suppress Pi 1.7 OSC 7577 worker auto-resume without disabling program status.
- `ask_user` follows Pi’s configured selection, navigation, cancel and submit keys and displays matching hints.
- Isolate active runs by canonical parent project and Pi session identity, using `ctx.cwd` rather than worker cwd or terminal labels. New metadata records project ownership; readable project/task IDs include a path hash and unique suffix. Lists are project-filtered, explicit references require exact same-project IDs, and admitted output/completion/acceptance paths stay pinned. Legacy global `.active` and unowned histories remain untouched and cannot be silently selected; create a new run instead. Restoring selection after reload does not restore queues. Two-word worker labels/background tabs are unchanged.
- Queue ownership uses canonical, pinned paths with Windows separator/case handling, including nested working directories and in-root aliases. Parent wait budgets no longer shorten worker boot/stall lifetime. Cancelling an awakened monitor waiter releases its granted seat and wakes the next waiter without leaking listeners.
- Native Windows test isolation now uses temporary HOME/USERPROFILE and clears inherited worker/runtime state; cross-platform shell, path and junction fixtures retain their behavioral assertions.
- Reject invalid capacity/timeout config and timer-overflow values; detect SSH directives case-insensitively before redaction.
- Editing a committed multi-select now submits current choices; narrow question/result panels stay within terminal width, single-line display fields handle multiline input safely, and duplicate answer-tab suffixes remain unique.
- TUI agent waits require a reported agent; Unix core endpoints exceeding the platform byte limit are rejected rather than risking Node 22 path truncation.
- Low privacy confidence now automatically selects configured trusted-private execution instead of rejecting the spawn and asking the orchestrator/user to route. Both UI and headless spawns retain validation, cancellation, availability checks, and trust allowlists; disabled/unavailable private execution still blocks. Ordinary work keeps Jev's best-fit selection.
- Core/Ovis workers now use unique per-job tab labels instead of inheriting the orchestrator's tab, so new workers open separately rather than shrinking the main layout. Worker tab names remain human-readable; workspace placement and focus are preserved. Agent guidance now defaults one-off commands to background tabs too.
- Worker-choice confidence or winning share no longer blocks dispatch (superseding the earlier small-local/local-first framing); the validated top-ranked task-fit worker is used as-is. Full response/distribution validation, privacy gates, and other routes' confidence thresholds remain unchanged.
- Reject private steering and private-marker follow-ups to nonprivate jobs before terminal submission; require a new private job rather than silently reusing a public worker.
- Parent `steer` and `message` can continue a settled worker whose pane is still live, reusing that session. Continuations preserve message validation, honor cancellation before admission, reacquire the original capacity/write lanes before allowing further steering, revoke prior acceptance, require fresh output reports while preserving artifact pointers, and retain reservations if worker cleanup fails. Peer notes still do not restart finished workers; a missing pane still requires a new spawn.
- Report actionable, allowlisted routing failure reasons in recovery dialogs and headless errors without exposing provider payloads. Preserve caller cancellation and reject classifier responses racing an expired deadline.

**Privacy:** Hosted classification of task descriptions is user-approved without verified ZDR. Defaults (30s, 0.8 confidence) are operational, not privacy guarantees. Local/private configuration is not a sandbox; classifier/redaction misses remain possible. An operator enabling hosted private fallback must independently review retention settings; Herd does not check or enforce ZDR, and OpenRouter settings do not cover direct TypeSafe classification or OpenAI subscription workers. See README.

## Inherited pi-herdr history

Copied from the current working tree including uncommitted additions; no release-tag compatibility is claimed.

## [Unreleased — inherited]

### Added

- Support local herdr-core terminals, including Ovis Electron Desktop, through the inherited socket/named pipe while preserving the Herdr TUI backend. Core worker launches use structured arguments/environment and existing parent placement labels, not shell-specific startup commands or fabricated tabs.
- Expose only supported core terminal controls; keep layout/focus and TUI read-source semantics separate. Preserve privacy, ownership, acceptance and cleanup guarantees, including held reservations when worker creation has an uncertain outcome.

## [2.0.2] — 2026-11-18

**Compatibility:** Requires Pi 1.5.0 or newer. Finish or abort active herd jobs, then `/reload` before spawning new workers.

### Fixed

- Make herd worker sessions discoverable by Ovis by declaring the exact per-run Pi session store, including private workers; preserve Ovis authorization checks and background-tab focus.
- Bound waits for workers blocked on user prompts, surface their pane IDs, and retain capacity/write lanes until failed or cancelled workers are confirmed stopped. Reject explicit aborted/error session outcomes as successful completion.
- Use structured Pi prompt updates instead of replacing the full system prompt or duplicating privacy guidance; refresh configured worker guidance on each run.
- Explain private markers in cloud system/tool guidance when privacy is enabled, with bounded local herd delegation, sanitized reporting, and explicit instructions to preserve source values.
- Avoid private-marker false positives on credential property references and function calls in source code. Recognize private-key delimiter lines in plain and numbered search output without treating inline source strings as key blocks or arming continuation tracking for them.

### Added

- Example and generated worker defaults include Astra escalation alongside Sol, with shared OpenAI concurrency. Worker descriptions specify effort selection, local medium-only guidance, and exceptional-use Astra `xhigh`.
- Herd tool guidance includes configured workers and their runtime defaults/descriptions before the first tool call and refreshes on each new run; `herd models` also reports model-capability diagnostics.
- Guard worker built-in edit/write calls with owned/forbidden paths and an exact report exception. Private workers disable built-in MCP connections; these controls are not a shell or network sandbox.
- Compact, expandable herd tool/results/peer/slash rendering with configured key hints, elapsed duration, and wait progress.

### Changed

- Require Pi 1.5.0+ and validate against its current development packages. Keep JSON Schema enum declarations compatible with TypeBox inference.
- Validate model IDs and thinking levels before creating jobs; clamp supported levels through Pi's model-capability API. Esc-cancelled parents no longer auto-restart for later results.
- Worker-selection guidance uses configured descriptions rather than assuming Grok/Codex worker names or capabilities. Routing and privacy constraints are unchanged.

## [2.0.1] — 2026-10-07

### README and packaging

- Redesigned the README homepage: project-native SVG hero (main agent → worker lanes with status) and a task-lifecycle diagram (spawn → run → report → accept → release).
- Moved the 2.0 breaking-change warning from the first screen into the "Upgrading from think/do" section where it belongs.
- README assets are now published with the npm package (`assets` in `files`).

## [2.0.0] — 2026-09-27

**Breaking overhaul.** Do not treat this as a drop-in upgrade from 1.x. Rewrite `~/.pi/agent/herd.json`, then `/reload`. Bare `herd spawn` and think/do routing no longer choose a worker for you.

### Warning — required config and spawn changes

- **`herd.json` format.** Replace top-level `local`, `do[]`, `think[]`, and `maxModelConcurrent` with a `workers` map. Each worker needs `model`, `thinking`, and `maxConcurrent`. Set `workers.<name>.group` when two cloud workers share a subscription. `private.enabled` is unchanged (still default off).
- **No default-local spawn.** Every spawn must pass `worker=` (or exact `model=`). `role=do|think` and `difficulty=` are not how work is assigned anymore.
- **Writers need `owns=`.** Comma-separated project-relative files or directories. Omit it and the job is report-only.
- **`after=` waits for `accept`, not completion.** Read the artifact, verify it, then `/herd accept jobId=…`. Completion alone does not release dependents.
- **Queues are session-local.** Finish or abort jobs before `/reload`. There is no automatic resume across parent sessions.
- **Old configs still load** (`local` / `do[]` / `think[]` fold into named workers) so Pi starts, but prompts and spawn behavior already follow 2.0. Migrate the file.

New shape (replace the three model placeholders with IDs from your Pi setup):

```json
{
  "workers": {
    "local": {
      "model": "local-provider/local-model",
      "thinking": "medium",
      "maxConcurrent": 2
    },
    "grok": {
      "model": "grok-provider/grok-model",
      "thinking": "medium",
      "maxConcurrent": 1
    },
    "codex": {
      "model": "openai-codex/codex-model",
      "thinking": "medium",
      "maxConcurrent": 1
    }
  },
  "private": { "enabled": false }
}
```

See `herd.json.example` and README “Upgrading from think/do”. Run `/herd models` after reload.

### Added

- Named workers. The parent chooses local, Grok, Codex, or another configured name. No think/do pipeline and no automatic local assignment.
- Job queue with per-worker/`group` concurrency. Independent tasks can wait; only configured seats run.
- Write lanes: overlapping `owns=` serializes; report-only reviews wait for writers in the same project.
- `herd accept` — parent approval gate for `after=` dependents.
- Run-scoped worker mailboxes: `herd peers`, `herd message`, `herd messages`. Advisory notes only. Private workers excluded.

### Changed

- `herd models` lists workers, not think/do catalogs.
- `herd status` reports queued/running/accepted/blocked jobs and held capacity.
- Default on-disk config writes the `workers` map.
- README, skills, and package description match agent-chosen workers.

## [1.5.1] — 2026-09-18

### Added

- Opt-in `do[]` catalog in herd.json: extra non-local models a bare `role=do` rotates onto when local seats are full (local model stays the do head; each `do[]` model caps at one in-flight job, shared with `think[]`). Empty/absent `do[]` keeps the classic local-only do behavior. `herd models` lists the do extras.

## [1.5.0] — 2026-09-16

### Added

- Opt-in **private mode** (`"private": { "enabled": false }` by default). Cloud parents get `[PRIVATE:<category>]` markers instead of detected secrets in tool output, provider requests (including compaction), shell history, summaries, and replayed tool arguments. `herd spawn private=true` forces the configured local model for one secret-dependent step; private workers cannot spawn nested herd jobs.
- Strict TypeScript checking through `npm run typecheck`.

### Fixed

- Aborting a queued model slot now cancels it instead of letting it start later.
- Async monitors no longer wait forever when an `output=` file shrinks relative to its spawn baseline (spec overwritten by a shorter result).

### Breaking

- Node.js 22.19+ is now required, matching current Pi packages and native TypeScript test execution.

## [1.4.0] — 2026-08-31

### Breaking (with one-release shim)

- Spawn is **default-local**. Omit `role` (or `role=do`) → local implementer. `role=think` (aliases: review, plan, architect, verify) walks a ranked `think[]` catalog.
- Dropped `easy` / `medium` / `hard` catalogs, `local.maxStreams`, `local.preferOn`, `local.whenFull`. One cap: `maxModelConcurrent` (local seats + per-model cloud seats).
- Do jobs **queue** when local seats are full. They never overflow onto think.
- `difficulty=easy|medium|hard` still accepted this release (`easy`/`medium` → do, `hard` → think).

### Added

- Kick banners: LOCAL worker vs cloud THINK pass.
- Old herd.json leftovers fold remotes into `think` (hard, then medium, then easy).
- `role=think` with no `model=`: one in-flight per think model; two tasks → one of each; next think rotates to the other (second opinion).

### Docs

- README, skills, and package description match default-local + `think[]`. Dropped the difficulty-era screenshot (`difficulty=hard` spawn).

## [1.3.1] — 2026-08-27

### Fixes

- Output-backed jobs now respect their timeout while waiting for a required output file, instead of overshooting short deadlines by the output polling interval.

## [1.3.0] — 2026-08-23

### Added

- Herd subagents now spawn as background tabs in the parent's current workspace instead of creating workspaces.

### Fixes

- Herd-result no longer starts a second parent turn when the parent is already
  in a turn (it was followUp+triggerTurn after settle — parent already had the
  final state). `wait_agent` and native `agent wait` treat `done` like `idle`.
- Async monitors no longer inherit the spawning tool call's abort signal. A
  cancelled parallel tool batch could release the local seat while its pane was
  still working, allowing a second local stream to start.

## [1.2.0] — 2026-08-19

### Fixes

- Local seat: `waitForJobIdle` no longer treats a still-working pane as timed out.
  Monitor `timeoutMs` (default 10 min) was releasing `maxStreams=1` and letting a
  queued local job start a second vLLM stream. Timeout is now a stall clock —
  it only fires while the pane is not `working`/`blocked`.

## [1.1.2] — 2026-07-26

### Docs & config

- `herd.json.example` and README: updated model catalog to current recommended defaults
  - **easy**: `vllm/Qwen/Qwen3.6-27B-FP8` (local) + `openai-codex/gpt-5.6-luna`
  - **medium**: `grok-cli/grok-4.5` + `openai-codex/gpt-5.6-terra`
  - **hard**: `claude-code/claude-opus-5` + `openai-codex/gpt-5.6-sol`

## [1.1.1] — 2026-07-25

### Docs

- README: remove em dashes for cleaner formatting.

## [1.1.0] — 2026-07-25

### Local-first routing

- `local.preferOn` (default `["easy","medium"]`) — promote the local seat first on those difficulties.
- `local.whenFull`: `"queue"` (default) waits for the free local GPU; `"overflow"` uses the next catalog model.
- Atomic local-stream claim with queue support so parallel spawns cannot oversubscribe `maxStreams`.
- Exclusive `jobs/<id>` claims so parallel spawns never collide on the same job id.

### Lean result delivery

- `defaults.resultDelivery`: `"pointer"` (default) or `"full"`.
- `defaults.triggerTurnOnResult` — one parent turn when the wave finishes (default true).
- Mid-wave completions are footer-only; the last job flushes **one** batched `herd-result`.
- Pointers point at `output=` artifacts — no full reply paste by default (less reassess token burn).

### Docs & skills

- README, `herd.json.example`, and `herd` skill updated for local-first + pointer batching vision.
- Prompt guidelines steer single discrete tasks to `easy` / local.

## [1.0.0] — 2025-07-23

Initial public release:

- Difficulty-routed `herd` spawn (`easy` / `medium` / `hard`)
- Local vLLM preference on easy with overflow
- Markdown handoff runs, write lanes, journal
- Vendored `herdr` tool (competitor package guard)
- Background monitors + herd-result follow-ups
