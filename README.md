# Herdr + Jev

Herdr + Jev is a Pi extension that delegates coding tasks to local or hosted workers in Ovis/Herdr tabs. Version `0.0.2` was tested on Linux. Native Windows 11 remains a target but was not tested for this release.

Even when the worker runs locally, the hosted Jev classifier receives a filtered task description. Redaction can miss secrets and personal information. Read the [privacy limits](#privacy-read-this-first) before using confidential data.

## What the pieces do

| Piece | Purpose |
| --- | --- |
| [Pi](https://pi.dev/) | Runs your main coding conversation and the workers. |
| [Herdr](https://herdr.dev/) + [Ovis plugin](https://github.com/devswha/ovis) | Provides terminals and the interface for watching them. Use Ovis **with Herdr**, not its separate standalone terminal runtime. |
| Herd (`herd` tool) | Starts workers, queues jobs, reserves edit paths and collects reports. |
| Jev | TypeSafe's **hosted** classifier; picks a configured worker for each new job. |
| `herdr` tool | Inspects and controls existing terminals; it does not assign worker jobs. |

Workers open in background tabs. Public and private jobs use the parent’s Pi profile, including its extensions, MCP servers and deferred tool discovery. Herd preserves the parent CLI’s tool filters and explicit extensions, then selects the parent’s active tools among those registered in the worker. Each worker starts a fresh session: deferred tools remain discoverable, project settings and trust follow its working directory, and tools created only in the parent’s memory cannot be copied. Your main model stays unchanged.

## Privacy: read this first

- **Local execution is not an entirely local workflow.** Every new job, including `private=true`, goes through hosted Jev. It receives filtered task text, the first and latest user context (including the latest confirmed `ask_user` answer), and catalog information such as profile names, model IDs, thinking levels and descriptions. Unknown secrets and personal information may survive filtering. Keep values out of prompts; give a private worker safe file references instead.
- `private.workers` is your explicit trust list. Use `["local"]` for local-only **private execution**. A hosted worker added to that list can receive originals when local is unavailable. The name `local` is a trust declaration, not proof that its configured endpoint is local.
- **The shipped defaults enable hosted private fallback:** if local is unavailable, DeepSeek Flash via OpenRouter can receive original private tasks. Set `private.workers` to `["local"]` before using private data if you do not want that. Hosted fallback is **not local privacy**, and Herd does not enable or verify zero-data-retention (ZDR) settings. OpenRouter settings do not cover TypeSafe Jev or unrelated services.
- Redaction covers recognized patterns in supported text/context hooks, not every possible secret, image, encoding, shell stream or extension. Raw session files and logs may still contain sensitive data. A redaction marker is not proof of containment.
- **A placeholder is not a routing instruction.** If you request private execution, or Jev cannot confidently rule out a need for confidential originals, Herd uses only trusted workers. Otherwise, Jev selects by task fit or your stated worker preference.
- Private routing trusts the **worker**, not every MCP service it can call. Do not send private inputs to unapproved services. Workers have tools and filesystem/network access. Edit-path reservations and private-worker restrictions are **not a sandbox**. Review reports and changes before accepting them; protect local run/session files too.

See [redaction coverage and known gaps](docs/redaction-coverage.md). Do not use this setup where guaranteed confidentiality or regulatory isolation is required.

## Setup

### 1. Install the prerequisites

- Linux with Wayland, or native Windows 11. These are the intended environments, not a promise of support for every desktop or OS.
- Node.js **22.19.0+**, Git, and **Pi 1.8.0+ installed under Node**. Use the latest stable Pi for development.
- Herdr with the [Ovis plugin installed and running](https://github.com/devswha/ovis#install).
- TypeSafe access for `typesafe/jev-latest`, a local OpenAI-compatible model server, and authentication for any cloud workers you want.

The examples use a local Bonsai server for `Ternary-Bonsai-2.5-27B` at thinking `xhigh`. The model server is not bundled. The model server may run on another machine you trust; size its hardware for your chosen model. Windows shell-based unit tests also need Git for Windows.

**Windows limitation:** Ovis 0.5.16's Pi question bridge explicitly skips Windows. Use the Pi terminal question UI there; core terminal/named-pipe support is separate. Full Windows desktop parity has not been verified.

### 2. Get the extension

From the root of your checkout, install the dependencies:

```sh
npm ci --ignore-scripts
```

Open a terminal in Ovis/Herdr and try it from this directory:

```sh
pi -e .
```

From another project, pass the checkout's absolute path instead. For a persistent install, use `pi install /absolute/path/to/pi-herdr-jev` (a quoted Windows path works too), then start a fresh Pi session. Load only **one** extension providing `herd`, `herdr` and `ask_user`; disable competing packages first.

### 3. Configure Pi's models and credentials

Use Pi's `/login` for supported providers. Configure TypeSafe through Pi's provider authentication or `TYPESAFE_API_KEY` in the environment that starts Pi. Keep real credentials out of this repository and out of `herd.json`.

Register your local endpoint in Pi's `models.json`. This minimal **illustrative** entry uses the current `bonsai/Ternary-Bonsai-2.5-27B` profile. Replace the example endpoint with your server's address; `Ternary-Bonsai-2.5-27B` must match its served model ID. `xhigh` has to be mapped or Pi clamps it to `high`. Merge this with any existing configuration:

```json
{
  "providers": {
    "bonsai": {
      "baseUrl": "http://localhost:8080/v1",
      "api": "openai-completions",
      "apiKey": "dummy",
      "models": [{
        "id": "Ternary-Bonsai-2.5-27B",
        "reasoning": true,
        "thinkingLevelMap": { "minimal": null, "low": null, "medium": "medium", "high": null, "xhigh": "xhigh", "max": null },
        "compat": {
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

The placeholder key is only for a server that does not require authentication. Set model capabilities/context limits for your server as described in [Pi's model configuration](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/models.md).

### 4. Configure Herd

Both files live in the active Pi agent directory. These are the default locations; `PI_CODING_AGENT_DIR` (or `--agent-dir` on Pi 1.7+) changes them for the parent and its launched workers:

| File | Linux | Windows |
| --- | --- | --- |
| Model endpoints | `~/.pi/agent/models.json` | `%USERPROFILE%\.pi\agent\models.json` |
| Worker catalog | `~/.pi/agent/herd.json` | `%USERPROFILE%\.pi\agent\herd.json` |

Back up an existing `herd.json` before editing. This subset of the shipped catalog uses local Bonsai at xhigh first for private work, hosted DeepSeek Flash/high as the fallback, and Astra 6.2/xhigh for the strongest public profile. The model IDs must be registered and usable in your Pi installation:

```json
{
  "workers": {
    "local": {
      "model": "bonsai/Ternary-Bonsai-2.5-27B",
      "thinking": "xhigh",
      "maxConcurrent": 1,
      "description": "Small bounded tasks and private file inspection; return sanitized findings."
    },
    "deepseek": {
      "model": "openrouter/deepseek/deepseek-v4.1-flash",
      "thinking": "high",
      "description": "Independent review and analysis."
    },
    "astra": {
      "model": "openai-codex/gpt-6.2-astra",
      "thinking": "xhigh",
      "description": "Complex architecture and cross-system decisions."
    }
  },
  "private": { "enabled": true, "workers": ["local", "deepseek"] }
}
```

Use `provider/model-id` exactly. `thinking` must be supported by Pi; workers sharing a `group` share concurrency capacity. Jev chooses among these profiles; it does not change your main conversation model.

[`herd.json.example`](herd.json.example) shows the full worker catalog and trust order used when no `herd.json` exists. Existing files are not migrated: an omitted `private` section in an existing file still disables private dispatch. Review your provider’s retention policy before using hosted fallback; Herd does not verify it.

The local availability check requests `/models` without credentials and requires an exact model-ID match. A protected model-list endpoint is treated as unavailable. With only `local` trusted, an outage blocks private work; a busy local worker queues it. Started jobs are never automatically replayed elsewhere.

## Everyday use

Describe the task; you don't need to name a model or declare ordinary work public. With the example catalog, reading a cell is a local lookup; tracing a rounding mismatch needs a reasoning worker. If you do want a particular worker or effort, say so in chat, not in a `worker=` tool argument. For example: **“Use Astra xhigh or the smartest model; this is public sample code.”** Jev answers two separate questions: which profile the user wants, and which fits the workload. For public jobs, the user’s choice wins, even for a trivial lookup. “Smartest” uses the highest available configured thinking tier as the catalog signal, not a model benchmark. An applicable later user instruction supersedes the first. Only first/latest user context is sent; repeat a middle-turn instruction if it has since been displaced. A public-data declaration informs classification but does not override `private=true` or a sensitive/uncertain result; a redaction marker alone is not a sensitive classification.

Pi uses these **tool actions**, not shell commands:

```text
herd run create name=example goal="A bounded change"
herd spawn task="Implement the fix and its test" owns=src/file.ts,test/file.test.ts output=implementation.md
herd spawn task="Review the finished change; report only" after=<job-id> output=review.md
herd status
herd accept jobId=<job-id>
```

- Declare `owns` for edits; no ownership means report-only. Parent edits must respect the same reservations.
- Read the report and check its evidence before `accept`. Dependent jobs wait for acceptance, not merely completion.
- For private work, use `private=true` with a narrow task and safe path references. Only sanitized findings should come back to the parent.
- A wait timeout does not cancel work. Finish or abort jobs before reloading Pi: active queues are session-local, not restored from history.
- Run history defaults to `herd/` inside the active Pi profile; an explicit `sessionDir` still wins. Do not commit raw reports or sessions.
- Pi 1.7 terminal resume restores a conversation, not Herd’s queue or worker policy. Managed workers suppress OSC 7577 auto-resume; don’t restart them manually from Pi’s printed resume command. Finish or abort jobs before restarting.

Slash shortcuts are `/herd help`, `/herd status` and `/herd abort`. See the [Herd skill](skills/herd/SKILL.md) for detailed lifecycle rules.

## Ovis updates and troubleshooting

Pi must be launched inside a real connected terminal. Core/Ovis supplies `HC_TERMINAL_ID` and `HC_TERMINAL_SOCKET` (or `HC_SOCKET`); Herdr TUI uses `HERDR_ENV=1` and `HERDR_PANE_ID`. **Do not invent these values.** `HC_SESSION` alone is insufficient.

After an Ovis/Herdr/Pi update, repeat the harmless worker check above. Check the Ovis Pi integration/launcher as well as this extension: updating one component does not validate the others. If the injected bridge is stale, back it up outside Pi's extensions directory and use the active Ovis release's `scripts/install-pi-integration.ts` installer, not a handwritten patch. Start a fresh Pi session after workers finish if an existing session still has old integration code loaded. Do not restart the desktop or close unrelated terminals just to test it.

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

The default suite uses synthetic routing/terminal boundaries. For the actual Ovis ask bridge, set `OVIS_CHECKOUT` to a matching read-only Ovis source checkout and rerun the tests. That is still not a visual desktop test.

See [Windows checks](WINDOWS-DEVELOPMENT.md) for platform verification, and [CHANGELOG](CHANGELOG.md) for changes. Native Windows live operation and privacy guarantees must not be inferred from passing Linux tests.

## License and credits

[MIT](LICENSE)
