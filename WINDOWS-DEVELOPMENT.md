# Windows development (Windows 11)

General setup and verification guide for developing and testing this package on native Windows 11. No live-machine parity claim: static checks and isolated smoke tests are verifiable on Windows; full live worker/provider behavior is not claimed here.

## Requirements

- **Windows 11** with PowerShell.
- **Node.js >= 22.19.0** (standalone install, or the Node managed by the Pi installer).
- The **latest stable Pi**, installed with the Node version above. Use whichever install method upstream Pi supports (managed installer or npm); the exact install path does not matter as long as `pi` resolves on PATH.
- **Git for Windows** for running shell-based tests. Install it if `git`/`bash` are not already on PATH; its bundled Git Bash provides both.
- **Herdr with the Ovis plugin** for live terminal/worker testing; neither is required for static checks. Follow the [README setup](README.md#setup).

## Get the source

Clone or pull the repository the usual way. If you have local changes, stash or commit them before pulling so the update does not conflict with in-progress work.

## Develop on Windows

Open a real Herdr/Ovis terminal (an ordinary SSH shell has no Herdr/Ovis terminal identity — use it only for file transfer and offline checks), then in PowerShell:

```powershell
Set-Location <path-to-this-repo>
npm.cmd run test:latest
```

Use `npm.cmd` (not `npm`) to avoid PowerShell's npm script execution-policy issues. This package loads TypeScript directly; there is no build step. `test:latest` needs registry access to refresh dependencies before typechecking and testing. Use the static checks below to reproduce the locked release instead.

To start `pi`:
- **If this project is already registered in your Pi agent settings**, launch with plain `pi`.
- **If it is not yet registered**, launch with `pi -e <path-to-this-repo>` to load this checkout explicitly. Pi deduplicates identical extension paths, so `pi -e` on an already-registered path is safe and will not register a second copy.

## Shell tests on Windows

Shell-based tests require a usable `bash`. Verify `git --version` and `bash --version` resolve before running the full suite. You may point the agent's `shellPath` at `bash.exe` under the Git install if tests cannot find a shell.

## Static checks

All of these are the expected baseline on Windows:

- `npm.cmd ci --ignore-scripts` — dependencies install cleanly (may require network on first run).
- `npm.cmd run typecheck` — TypeScript compiles.
- `npm.cmd test` — **all tests must pass.** Platform-specific skips are recorded and acceptable; unexpected failures are not. Record exact pass/fail/cancelled/skip counts.
- `npm.cmd pack --dry-run --ignore-scripts` — package contents contain no dependencies, runtime artifacts, screenshots, or secret configuration.

Capture the full check log for the record.

## Live smoke checklist (optional)

These require a running Ovis/Herdr environment and are optional for basic Windows validation. They confirm the paths work; they are not a Linux-parity claim.

1. Start a real Herdr/Ovis terminal and run `pi`.
2. Confirm the `herd` tool registers exactly once (no duplicate tool set).
3. From an Ovis-launched Pi with its per-launch approval hook, request a harmless worker. Expect a refusal before routing and no new job or tab. Do not disable approvals to make it pass. In a session that normally runs without that hook, a harmless worker should still return its result.
4. Verify `ask_user` accepts an answer in Pi's terminal panel, not an Ovis chat card.

## Terminal backend and Windows ask bridge

Use Node-installed Pi for the core terminal backend (named-pipe transport). A standalone compiled Pi executable on Windows is rejected for managed worker launches: Herd must suppress terminal auto-resume before Pi starts, without dropping the worker's restrictions on restart.

The upstream Ovis 0.5.16 Pi ask bridge explicitly skips `win32`. It is **not** a Windows path for this package. Do not rely on it for Windows chat-card or ask-card functionality, and do not report its behavior as a capability of this repo. If a live Windows chat-card path is needed, it must come from a separately maintained Ovis Windows build; that is outside this package's scope.
