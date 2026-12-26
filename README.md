# Herdr + Jev

![Two workers edit separate paths; their review waits until the parent accepts both reports.](assets/readme/hero.svg)

Give separate parts of a coding task to workers without leaving your main Pi conversation. Each worker gets a background Herdr/Ovis tab and a report to return. You can watch both workers, check the changes, and decide when a dependent review may start.

Quick install of the latest tagged release (Node 22.19+, Pi 1.8.0+ and the Ovis plugin; use **Pi 1.10.0+** for the bundled GPT-6.3 Astra model):

```sh
pi install git:github.com/itc-steve/pi-herdr-jev@v0.0.6
```

**Upgrading to v0.0.6?** No `herd.json` changes are required. Finish active jobs before reloading Pi with `/reload` or starting a fresh session. If upgrading from before v0.0.4, [review your worker and private fallback settings](#4-configure-herd).

## What the pieces do

| Piece | Purpose |
| --- | --- |
| [Pi](https://pi.dev/) | Runs your main coding conversation and the workers. |
| [Herdr](https://herdr.dev/) + [Ovis plugin](https://github.com/devswha/ovis) | Provides terminals and the interface for watching them. Use Ovis **with Herdr**, not its separate standalone terminal runtime. |
| Herd (`herd` tool) | Starts workers, queues jobs, reserves edit paths and collects reports. |
| Jev | TypeSafe's **hosted** classifier; checks sensitivity and picks among public profiles for jobs not marked private. |
| `herdr` tool | Inspects and controls existing terminals; it does not assign worker jobs. |
| `ovis_sudo` tool | Requests your approval for one local root command in an interactive Linux Herdr/Ovis terminal. |

Workers open in background tabs. Public and private jobs use the parent’s Pi profile, including its extensions, MCP servers and deferred tool discovery. Herd preserves the parent CLI’s tool filters and explicit extensions, then selects the parent’s active tools among those registered in the worker. Each worker starts a fresh session: deferred tools remain discoverable, project settings and trust follow its working directory, and tools created only in the parent’s memory cannot be copied. Your main model stays unchanged.

## How a task moves

![Spawn → report → verify and accept → dependent job eligible.](assets/readme/workflow.svg)

A writer declares its edit paths in `owns=` and returns a report at `output=`. Completion alone does not release an `after=` dependency. The parent checks the report against the assigned goals and actual changes before accepting. Other dependencies, edit paths or occupied seats may still keep the next job queued.

**Small fix or clarification?** The parent can use `herd steer` to continue a live worker in the same session, with the same permissions and report. A worker that needs a decision writes one specific question in its report and stops. The parent can answer and request a recheck without starting over. This is a handoff, not a live question channel. Human approval prompts still need the user.

**Different task or independent review?** Use `herd spawn` for fresh context, even if the same model is selected again. Also start fresh if the pane is gone, the old context is stale or crowded, or ownership or privacy requirements change. Steering does not rerun Jev.

## Privacy: read this first

- **Explicit private jobs bypass Jev.** Herd checks the configured primary without sending the task or conversation to a classifier. On *other* spawns, hosted Jev receives filtered task text, first/latest user context (including the latest confirmed `ask_user` answer), and public profile descriptions. This happens before Jev can flag sensitive work. Give private workers file references; don’t put originals in chat.
- **Using [pi-jev-model-router](https://github.com/da-vinci-noob/pi-jev-model-router) too?** Herd sets `JEV_ROUTER_OFF=1` in managed workers so that extension won't automatically reclassify handoffs or switch models. This does not affect the parent, disable explicit classifier tools or isolate other extensions. Use only approved tools and extensions for private work.
- **Private hosted fallback is off in new configs.** The shipped `private.allowHostedFallback: false` makes private jobs queue when Qwen is healthy but busy, and blocks private dispatch when it is unavailable. DeepSeek Flash via OpenRouter remains a public overflow profile. Explicitly set `private.allowHostedFallback: true` to let it receive original private tasks. Existing configs omitting this field keep their prior behavior and are never rewritten. The name `local` is a trust declaration, not proof that its endpoint is local. Hosted fallback is **not local privacy**; Herd does not enable or verify zero-data-retention (ZDR). OpenRouter settings do not cover TypeSafe Jev or unrelated services.
- Redaction covers recognized patterns in supported text/context hooks, not every possible secret, image, encoding, shell stream or extension. Raw session files and logs may still contain sensitive data. A redaction marker is not proof of containment.
- **A placeholder is not a routing instruction.** If you request private execution, or Jev cannot confidently rule out a need for confidential originals, Herd uses only trusted workers. Otherwise, Jev selects by task fit or your stated worker preference.
- Private routing trusts the **worker**, not every MCP service it can call. Do not send private inputs to unapproved services. Workers have tools and filesystem/network access. Edit-path reservations and private-worker restrictions are **not a sandbox**. Review reports and changes before accepting them; protect local run/session files too.

See [redaction coverage and known gaps](docs/redaction-coverage.md). Do not use this setup where guaranteed confidentiality or regulatory isolation is required.

## Setup

### 1. Install the prerequisites

- Linux with Wayland, or native Windows 11. These are the intended environments, not a promise of support for every desktop or OS.
- Node.js **22.19.0+**, Git, and **Pi installed under Node**. The extension supports Pi 1.8.0+, but Pi 1.10.0 is the first release to bundle `openai-codex/gpt-6.3-astra`. Check availability with `pi --list-models gpt-6.3-astra`.
- Herdr with the [Ovis plugin installed and running](https://github.com/devswha/ovis#install).
- TypeSafe access for `typesafe/jev-latest`, a local OpenAI-compatible model server, and authentication for any cloud workers you want.

The examples use SGLang serving `RadixArk/Qwen4-35B-A3B-NVFP4` at thinking `xhigh`. The model server is not bundled. The model server may run on another machine you trust; size its hardware for your chosen model. Windows shell-based unit tests also need Git for Windows.

**Windows limitation:** Ovis 0.5.16's Pi question bridge explicitly skips Windows. Use the Pi terminal question UI there; core terminal/named-pipe support is separate. Full Windows desktop parity has not been verified.

### 2. Get the extension

Install dependencies with `npm ci --ignore-scripts`, then load the extension with `pi -e .` from the checkout. From another project, pass the checkout's absolute path instead. For a persistent install, use `pi install /absolute/path/to/pi-herdr-jev` (a quoted Windows path works too), then start a fresh Pi session. Load only **one** extension providing `herd`, `herdr` and `ask_user`; disable competing packages first.

### 3. Configure Pi's models and credentials

Use Pi's `/login` for supported providers. Configure TypeSafe through Pi's provider authentication or `TYPESAFE_API_KEY` in the environment that starts Pi. Keep real credentials out of this repository and out of `herd.json`.

Register your local endpoint in Pi's `models.json`. This minimal **illustrative** entry uses the current `sglang/RadixArk/Qwen4-35B-A3B-NVFP4` profile. Replace the example endpoint with your server's address; `RadixArk/Qwen4-35B-A3B-NVFP4` must match its served model ID. `xhigh` has to be mapped or Pi clamps it to `high`. Merge it with any existing configuration:

<details>
<summary>Complete models.json example — SGLang endpoint serving RadixArk/Qwen4-35B-A3B-NVFP4 at thinking xhigh</summary>

```json
{
  "providers": {
    "sglang": {
      "baseUrl": "http://localhost:8080/v1",
      "api": "openai-completions",
      "apiKey": "dummy",
      "models": [{
        "id": "RadixArk/Qwen4-35B-A3B-NVFP4",
        "reasoning": true,
        "thinkingLevelMap": { "off": "off", "minimal": null, "low": "low", "medium": null, "high": "high", "xhigh": "xhigh", "max": null },
        "compat": {
          "supportsDeveloperRole": false,
          "supportsReasoningEffort": true,
          "requiresReasoningContentOnAssistantMessages": true,
          "maxTokensField": "max_tokens",
          "thinkingFormat": "chat-template",
          "chatTemplateKwargs": {
            "enable_thinking": { "$var": "thinking.enabled" },
            "preserve_thinking": true,
            "reasoning_effort": { "$var": "thinking.effort", "omitWhenOff": true }
          }
        }
      }]
    }
  }
}
```

</details>

The placeholder key is only for a server that does not require authentication. Set model capabilities/context limits for your server as described in [Pi's model configuration](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/models.md).

### 4. Configure Herd

Both files live in the active Pi agent directory. These are the default locations; `PI_CODING_AGENT_DIR` (or `--agent-dir` on Pi 1.7+) changes them for the parent and its launched workers:

| File | Linux | Windows |
| --- | --- | --- |
| Model endpoints | `~/.pi/agent/models.json` | `%USERPROFILE%\.pi\agent\models.json` |
| Worker catalog | `~/.pi/agent/herd.json` | `%USERPROFILE%\.pi\agent\herd.json` |

Back up an existing `herd.json` before editing. To adopt the new Codex profiles without changing your privacy settings, replace only the Codex entries under `workers`. Both use **GPT-6.3 Astra** and share a limit of four concurrent jobs: `astra_medium` for routine work and `astra` for xhigh reasoning. Local Qwen4 remains the private primary. DeepSeek Flash is the public fallback; new configs disable hosted private fallback.

<details>
<summary>herd.json example — local Qwen4, DeepSeek fallback, Astra 6.3 medium and xhigh</summary>

```json
{
  "sudo": "local",
  "workers": {
    "local": {
      "model": "sglang/RadixArk/Qwen4-35B-A3B-NVFP4",
      "thinking": "xhigh",
      "maxConcurrent": 2,
      "preflight": true,
      "description": "The task is a lookup, extraction, format, rename, or exact one-file edit the parent already specified. No design, implementation, debugging, tests, review, or research."
    },
    "deepseek": {
      "model": "openrouter/deepseek/deepseek-v4.1-flash",
      "thinking": "high",
      "maxConcurrent": 2,
      "group": "openrouter",
      "description": "Public fallback only; private fallback requires explicit allowHostedFallback opt-in."
    },
    "astra_medium": {
      "model": "openai-codex/gpt-6.3-astra",
      "thinking": "medium",
      "maxConcurrent": 4,
      "group": "codex",
      "description": "Research, source comparison, documentation, routine implementation, refactoring, tests and review when the approach is clear."
    },
    "astra": {
      "model": "openai-codex/gpt-6.3-astra",
      "thinking": "xhigh",
      "maxConcurrent": 4,
      "group": "codex",
      "description": "Debug a subtle bug or race with an unresolved root cause, review a high-risk change, or decide between competing designs across systems."
    }
  },
  "private": { "enabled": true, "primary": "local", "fallback": "deepseek", "allowHostedFallback": false }
}
```

</details>

Use `provider/model-id` exactly. `thinking` must be supported by Pi; workers sharing a `group` share concurrency capacity. Qwen remains a public task-fit choice. The fallback is not in Jev’s catalog or preference choices; a review description or user preference cannot select it directly. Routing does not change your main conversation model.

[`herd.json.example`](herd.json.example) shows the full worker catalog and trust order used when no `herd.json` exists. Existing files are not rewritten. An omitted `private` section disables private dispatch. Legacy `private.workers` lists still work in order, without capacity overflow. Existing `primary`/`fallback` configs omitting `allowHostedFallback` also retain hosted private failover and capacity overflow. New configs explicitly set the boolean `allowHostedFallback: false`; set it to `true` only after authorizing private originals at that provider. To migrate a legacy list, replace it with `primary`, `fallback`, and `allowHostedFallback`; don’t combine the forms. Review your provider’s retention policy before opting in; Herd does not verify it.

The local availability check requests `/models` without credentials and requires an exact model-ID match. A protected model-list endpoint is treated as unavailable. Herd checks capacity at admission. Public jobs routed to a busy primary overflow to its registered fallback; if that fallback is full, they queue there. Private jobs do the same only when `allowHostedFallback` is true (or omitted in an existing config). With `false`, explicit-private and inferred-sensitive jobs queue on a healthy busy primary and block when it is offline; no private originals are dispatched to the fallback. Lane and dependency waits alone do not trigger overflow. Without a usable fallback, a healthy primary queues work and an unavailable private primary blocks it. Herd checks the admitted worker and model against current private permissions again before sending a queued task or follow-up. Revoking access blocks the next send; it cannot recall what a provider has already received. Jobs are never automatically replayed elsewhere.

### 5. Sudo in Ovis (Linux)

`ovis_sudo` ships in the extension. Native Windows Pi does not register it, intercept sudo commands or trigger UAC, even with `"sudo": "all"`. Pi running under Linux in WSL targets Linux, not Windows elevation. There is no extra installer, `AGENTS.md` edit, password helper or sudoers change. Finish active jobs, then run `/reload` or start a new Pi session in Ovis. Set the top-level `sudo` key in the active `herd.json`:

| Value | Models that can request approval |
| --- | --- |
| `"local"` (default when omitted) | The exact `local` model and the configured `private.fallback` model, including a hosted fallback. Legacy `private.workers` entries after the first count as fallbacks. |
| `"all"` | Any selected Pi model. |

This applies to the main session and workers in their own terminals. It does **not** grant private data access, change routing or enable private hosted failover. A hosted fallback remains hosted. The rule only permits asking; each invocation needs a separate decision, including on passwordless systems.

`ovis_sudo` stages the command without running it. The model must make the returned `ask_user` call alone next. Ovis Chat only binds a card to a live top-level `ask_user` call. Pi builds the card from the staged command, not the model's wording. Answer once in Chat or Terminal; the other prompt closes. A different call, model switch or session change invalidates the request.

For a smoke check, ask an eligible model to **use `ovis_sudo` with `argv=["/usr/bin/id","-u"]` to verify root access**. Check the model, reason, working directory and exact arguments. **Deny** is first and selected by default in Terminal. Only clicking or selecting **Run once as root** authorizes the command; typing it does not. If authentication is needed, use Ovis’s masked sudo field or the actual sudo prompt in Terminal. Never enter passwords in chat, `ask_user` or tool arguments. If the prompt is missing or unclear, switch to Terminal and cancel rather than guessing.

Pi pauses while `/usr/bin/sudo -k --` runs the reviewed arguments directly, without a shell. This ignores cached credentials and does not refresh them. The command's output stays in the terminal; only the exit status goes back to the model. The request itself is part of Pi history, so keep secrets out of it. The direct `bash`/`herdr run` sudo check is a routing guard, **not a sandbox**: shell scripts and other tools can still run programs. Review every command as root-capable and never approve an untrusted script.

## Everyday use

Describe the task. For public jobs, Jev picks by task fit unless you request a worker or effort in chat. For example: **“Use Astra 6.3 medium for the implementation and Astra 6.3 xhigh for the review.”** A request for the “smartest” worker means the highest configured effort tier, not a benchmark. Jev receives the first and latest user context; a later applicable instruction wins, so repeat a preference from an intervening turn if it matters. Neither a model preference nor a public-data declaration overrides the privacy rules.

Herd checks sensitivity on every non-private spawn that reaches Jev. It asks about preference only with user context and about task fit only with at least two available profiles. With one available profile and no override, the public receipt says `only-available`; the privacy check still applies. The task limit is 16,000 characters. The complete redacted classifier input (state and questions) must fit 64 KiB of UTF-8 JSON. Herd stops before classification if the input is too large or a credential might span user text blocks. If this happens, start a fresh session with sanitized context.

In `herd spawn` and `herd status`, `worker` is the admitted profile. Public receipts also show `requested` for a user preference, `fit` when a different Jev choice was overridden, and `selected` when a fallback changed the destination. For example, `worker=deepseek … requested=local … selected=local … fallback=capacity` means a public request for local execution overflowed to DeepSeek. Private receipts do not include the public choices.

Pi uses these **tool actions** with their real parameters, not shell commands:

```text
herd action=run runAction=create name=example goal="A bounded change"
herd action=spawn task="G1: Reject blank names. G2: Preserve valid names. Test both and run the parser tests." owns=src/file.ts,test/file.test.ts output=implementation.md
herd action=spawn task="Review the finished change; report only" after=<job-id> output=review.md
herd action=status
```

If the report asks whether to trim valid names and the requirement is to preserve them, the parent can answer:

```text
herd action=steer jobId=<job-id> task="G2: Keep surrounding spaces. Add that case, rerun the parser tests and update the report."
herd action=wait jobId=<job-id>
```

Read the updated report and verify both goals before `herd action=accept jobId=<job-id>`. The checklist guides the models; Herd does not grade the evidence or automatically retry work.

- Declare `owns` for edits; no ownership means report-only. Parent edits must respect the same reservations. The lanes guard the built-in edit/write tools only — not a worker's shell, MCP tools or other filesystem access.
- For a public writer in a supported Git working tree, the completion notice and `herd collect` include a **local review patch**. Open it locally to compare the owned files at worker start and finish, even if those files already had uncommitted edits. This is a time window, not proof of authorship. Private and report-only jobs produce no patch. Native Windows does not generate patches because owner-only ACLs are not verified. On supported systems, the patch stays in an owner-only temporary directory until you or the OS removes it. Binary, large, ignored, or potentially sensitive inputs can be omitted. An empty or unavailable patch is not proof nothing changed; check the report and actual changes before `accept`.
- For private work, use `private=true` with a narrow task and safe path references. Only sanitized findings should come back to the parent.
- A wait timeout does not cancel work. Finish or abort jobs before reloading Pi: terminal resume restores a conversation, not Herd’s queue or worker policy. Managed workers suppress OSC 7577 auto-resume; do not restart them manually from Pi’s printed command.
- Run history defaults to `herd/` inside the active Pi profile; an explicit `sessionDir` takes precedence. Do not commit raw reports or sessions.

Slash shortcuts are `/herd help`, `/herd status` and `/herd abort`. See the [Herd skill](skills/herd/SKILL.md) for detailed lifecycle rules.

## Ovis updates and troubleshooting

Pi must be launched inside a real connected terminal. Core/Ovis supplies `HC_TERMINAL_ID` and `HC_TERMINAL_SOCKET` (or `HC_SOCKET`); Herdr TUI uses `HERDR_ENV=1` and `HERDR_PANE_ID`. **Do not invent these values.** `HC_SESSION` alone is insufficient.

After an Ovis/Herdr/Pi update, re-check `/herd status` and run one simple public worker task. Check the Ovis Pi integration/launcher as well as this extension: updating one component does not validate the others. If the injected bridge is stale, back it up outside Pi's extensions directory and use the active Ovis release's `scripts/install-pi-integration.ts` installer, not a handwritten patch. Start a fresh Pi session after workers finish if an existing session still has old integration code loaded. Do not restart the desktop or close unrelated terminals just to test it.

| Symptom | Check |
| --- | --- |
| Missing terminal runtime | Open Pi from the Ovis/Herdr terminal, not an unrelated shell. |
| Remote terminals missing from `herdr list` on core | Expected: Herd only lists and controls terminals on this machine. A connected PC's terminals are not local worker targets. |
| Ovis per-launch approval hook refusal | Ovis 0.5.16 binds shell approvals and live chat replies to the launching pane. On any platform, Herd's TUI/core launchers refuse to spawn before routing/admission if the worker would inherit that hook. Use a separately Ovis-launched agent with its own approvals, or wait for child-hook support; do not remove the hook or disable approvals to bypass the refusal. The guard reserves Ovis's exact `approval hooks/<64 lowercase hex>.js` namespace, including resolved aliases and custom state folders; ordinary extension names and tool filters are unchanged. |
| Unknown model / blocked routing | Correct model IDs, TypeSafe credentials and the private trust list. |
| Local worker unavailable | Server reachability, unauthenticated `/models` and exact served ID. |
| Tools missing or duplicated | Extension loading and competing Herd/ask-user packages. |
| Question panel missing in Ovis | Ovis's Pi/ask bridge; a terminal connection alone does not prove it is loaded. |

## Development and verification

```sh
npm run test:latest
npm audit
npm pack --dry-run --ignore-scripts
```

`test:latest` updates this checkout’s development dependencies (including Pi’s npm `latest` release), then typechecks and runs the suite. It updates `package-lock.json`, not your global Pi installation. To reproduce the recorded release instead, use `npm ci --ignore-scripts`, `npm run typecheck`, and `npm test`.

From a source checkout, `node --experimental-strip-types --test test/routing-eval.test.ts` replays synthetic answers against legacy and shipped profiles. It compares the current policy with a benchmark-only rule: when the top two are less than 0.15 apart, consider the higher effective effort on the same provider/model. It does not measure live accuracy. The existing `sol`/`sol_high` exception is not extended to Astra.

**Optional, paid:** `node --experimental-strip-types test/live-routing.ts` sends synthetic prompts to hosted Jev and reports target matches, privacy and preference misses, Astra xhigh selections, latency and reported tokens. It simulates worker availability, starts no workers and is not part of `npm test`.

For a release check with two real writers and an acceptance-gated reviewer, follow the [opt-in live smoke procedure](docs/release-smoke.md) from a source checkout. It may use paid providers and does not run in `npm test`.

The default suite uses synthetic routing/terminal boundaries. For the actual Ovis ask bridge, set `OVIS_CHECKOUT` to a matching read-only Ovis source checkout and rerun the tests. That is still not a visual desktop test.

See [Windows checks](WINDOWS-DEVELOPMENT.md) for platform verification, and [CHANGELOG](CHANGELOG.md) for changes. Native Windows live operation and privacy guarantees must not be inferred from passing Linux tests.

## Deeper docs

- [Herd skill](skills/herd/SKILL.md) — full lifecycle rules for the `herd` tool actions, queues and workers.
- [Herdr skill](skills/herdr/SKILL.md) — inspecting and controlling existing Herdr/Ovis terminals.
- [Redaction coverage and trust boundary](docs/redaction-coverage.md) — what masking covers and the known gaps.
- [Windows development checks](WINDOWS-DEVELOPMENT.md) — platform verification on native Windows.
- [Changelog](CHANGELOG.md) — fork changes and release history.
- [`herd.json.example`](herd.json.example) — the full worker catalog and trust order used when no `herd.json` exists.
- [Pi model configuration](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/models.md) — registering endpoints, capabilities and context limits.

## License and credits

[MIT](LICENSE)