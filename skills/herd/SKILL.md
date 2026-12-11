---
name: herd
description: Delegate bounded tasks with Jev public routing and deterministic private primary/fallback selection. Queue work with write ownership and accepted dependencies; route sensitive operations only to explicitly trusted private workers.
---

# Herd operator playbook

## Phase 1: Decide whether to delegate

- Do small already-understood work yourself when delegation adds little. Never create filler work to occupy seats.
- Use `herd` for assignments. Use `herdr` only to inspect/control terminals, never to send assignments into worker panes.

## Phase 2: Route within the trust boundary

- Supply `task`, `owns`, `after`, `output`, and explicit `private=true` when needed. Explicit `private=true` bypasses Jev and uses the configured trusted primary or fallback. Otherwise hosted Jev receives redacted copies of the first and latest user messages (including the latest `ask_user` answer), task, and public worker descriptions; the latest message takes precedence on conflicts. The user's applicable worker/model, effort or orchestration guidance takes precedence over task-fit defaults. Jev matches it separately against configured profiles; “smartest” means the highest available configured effort tier. Do not invent preferences in task text. A public-data declaration informs classification but never overrides sensitivity/privacy guards or `private=true`. If local is requested but offline, the configured trusted fallback applies automatically. For public work without an explicit preference, Jev selects by task fit. The primary is eligible for public tasks; fallback profiles are never Jev choices. Configured thinking is retained. Do not choose workers, models, or thinking.
- Before admission, a bounded cancellable model-list probe checks the local endpoint from Pi's registry without task content or auth resolution. In the generated catalog `private.primary` is `local` (Qwen4/xhigh), and `private.fallback` is `deepseek` (DeepSeek Flash/high via OpenRouter). Generated/shipped configs set `private.allowHostedFallback: false`: explicit-private and inferred-sensitive jobs queue privately on a healthy busy primary and block if it is unavailable. Public jobs can still overflow to the fallback, which is never a Jev choice; the fallback’s own queue limits apply. Only an operator's explicit `allowHostedFallback: true` opts new configs into hosted private failover/overflow. Existing primary/fallback configs omitting that boolean retain their previous behavior and are never rewritten. Omit `fallback` for primary-only execution. Legacy `private.workers` lists retain ordered failover without capacity overflow and cannot be combined with the new policy field. Hosted private execution is not local; there is no ZDR verification/enforcement. Never replay a started job after failure.
- Low confidence does not require clarification or a model choice from the orchestrator: Jev uses its validated best-fit choice in both UI and headless mode. Invalid responses, timeouts, disabled/unavailable trusted execution and unavailable selected workers still return a blocked result with no job launched. Fix the actual blocker or use `ask_user` only when user input is needed; the user's latest answer or chat message guides routing only within the trusted-private boundary. Never bypass a blocker through terminal commands.

## Phase 3: Create a run and queue bounded work

- Queue independent small tasks; configured concurrency limits execution. Workers cannot delegate or expand scope. Parent owns sequencing, integration checks, and acceptance.
- Declare project-relative literal files/directories in `owns=` for every writer. Omitted ownership means report-only. Conflicting writers and reviews wait. Built-in edit/write calls are guarded, with an exception for the exact assigned report; bash and other extension tools are not sandboxed. Parent/manual edits must respect those lanes too.
- Create/select a run for the current canonical parent project (`ctx.cwd`); `cwd=` on a spawn only changes the worker directory. `run list` is project-filtered; `run use run=<exact-id>` permits explicit same-project selection, never foreign-project or partial-name guessing. Run IDs include project, path hash, task and a unique suffix; Ovis display labels are not ownership identities.
- Active selection is scoped to project and parent Pi session, and can restore on reload/resume of that same session; without stable session identity it lasts only for the extension instance. This does not resume queues. Legacy global `.active` and histories without project provenance are not adopted or rewritten: create a new run and carry over only relevant context deliberately.
- Give each async job a unique `output=` report under its run. Use `after=` for dependencies on existing job IDs. Dependencies require parent acceptance, not merely completion.
- `label=` is two words for the worker tab/terminal (task or role), e.g. `Adapter readiness`. Omit and the first two words of `task=` are used. Never put the job id or run name in the label. Every worker gets a new background tab, never a split in the orchestrator's tab. Core/Ovis workers retain only the parent's workspace label and use a unique per-job tab label. Preserve the orchestrator's size and focus.

## Phase 4: Verify and accept

- Read completion artifacts and check their evidence, then call `accept jobId=`. Never accept solely because a worker stopped. Failed/aborted dependencies block descendants; cancel and replace blocked tasks after resolving the issue.
- Use targeted independent reviews when useful, preferably another provider. Review stable finished files. No mandatory review for every tiny task.
- For non-trivial assignments include objective, inputs, owns, acceptance criteria, verification, and stop conditions. Keep implementation and its regression test in one independently verifiable slice. Plain-text tasks remain valid.
- Require criterion-level `met / unmet / not checked` evidence, files changed, checks/results, unrun checks with reasons, blockers, and next steps. Contract text never expands ownership or permissions.

## Hard limits: Privacy and tool access

- Normally omit `private`; use it for explicit user privacy requests or when original confidential values are needed, never because of a masked example. Only trusted private workers may access originals; request sanitized findings and keep sensitive values out of cloud-facing task text. Ordinary workers report a need for originals to the parent. If trusted execution is unavailable, report the narrow blocker; never bypass the trust boundary.
- An automated filter masks possible secrets with placeholders. They are not source text: never guess, recover, or write back a hidden value. Continue if the value is irrelevant. Masking remains active even when private dispatch is disabled.
- Public and private workers start with the parent's Pi tool configuration. Use `tool_search` for deferred MCP tools when available. Tool availability does not authorize sending private inputs to an unapproved service.
- Redaction and privacy prompts are nudges, not guaranteed containment. Private helpers retain narrow, secret-free reporting instructions rather than broad run-context reads.

## Phase 5: Coordinate and close safely

- Read artifact pointers without reconsidering the whole project. Run Markdown carries shared context. Use `herd peers` to discover same-run workers, `herd message jobId=… text=…` for advisory questions/findings, and `herd messages` for delivery status. Notes never expand ownership, delegate tasks, or approve results. Reply through the tool when useful; skip acknowledgement-only replies. Continue independent work or report blockers instead of polling/waiting indefinitely. Parent may `message` or `steer` a settled worker whose pane is still live to continue that session; peer notes do not restart finished workers. If the pane is gone, spawn a new job. Limit: 20 outgoing notes per worker, 4096 UTF-8 bytes each. Private workers cannot use mailboxes; never put private data in peer messages.
- Queue and acceptance state are session-local. Finish or abort jobs before reload; do not assume durable resume or coordination across parent sessions. Managed workers suppress OSC 7577 auto-resume; never manually resume a worker as a plain Pi session without its launch environment. After an extension update, reload before launching workers so their policy/session-store environment is current.
- A worker blocked on a user prompt still holds its lane; inspect the reported pane or ask the user, never auto-answer trust/permission prompts. Blocked prompts do not extend the stall timeout. Failed cleanup keeps reservations held until explicit stop/close succeeds. A lost core creation response is uncertain, not proof nothing spawned: never retry blindly or free its reservation merely because a lookup temporarily finds no worker.
