# Develop and test on Windows 11

Run the locked checks in PowerShell first. Only the optional worker checks need a running Herdr/Ovis terminal. This is a verification procedure, not a record of a Windows test run; passing Linux tests does not establish Windows parity.

## 1. Prerequisites

| Requirement | Notes |
| --- | --- |
| Windows 11 with PowerShell | Target platform. |
| Node.js >= 22.19.0 | Standalone install, or the Node managed by the Pi installer. |
| Latest stable Pi | Installed with the Node version above. Use whichever install method upstream Pi supports (managed installer or npm); the exact install path does not matter as long as `pi` resolves on PATH. |
| Git for Windows | For running shell-based tests; its bundled Git Bash provides `git` and `bash`. Install if they are not already on PATH. |
| Herdr with the Ovis plugin | For live terminal/worker testing only; not required for static checks. See [README setup](README.md#setup). |

## 2. Get the source

Clone or pull the repository the usual way. If you have local changes, stash or commit them before pulling so the update does not conflict with in-progress work.

## 3. Static checks (locked-release baseline, in order)

First, shell-based tests require a usable `bash`: verify `git --version` and `bash --version` resolve. If tests cannot find a shell, point the agent's `shellPath` at `bash.exe` under the Git install.

Then, in PowerShell, from the repo root:

```powershell
Set-Location <path-to-this-repo>
npm.cmd ci --ignore-scripts               # dependencies install cleanly (may require network on first run)
npm.cmd run typecheck                     # TypeScript compiles
npm.cmd test                              # all tests must pass
npm.cmd pack --dry-run --ignore-scripts   # package contents clean
```

Expected results:

- `npm.cmd test` — **all tests must pass.** Platform-specific skips are recorded and acceptable; unexpected failures are not. Record exact pass/fail/cancelled/skip counts.
- `npm.cmd pack --dry-run` — package contents contain no dependencies, runtime artifacts, screenshots, or secret configuration.

Capture the full check log for the record.

## 4. Development loop

Open a real Herdr/Ovis terminal first — an ordinary SSH shell has no Herdr/Ovis terminal identity; use SSH only for file transfer and offline checks. Then:

```powershell
npm.cmd run test:latest
```

- Use `npm.cmd` (not `npm`) to avoid PowerShell's npm script execution-policy issues.
- This package loads TypeScript directly; there is no build step.
- `test:latest` needs registry access to refresh dependencies before typechecking and testing. To reproduce the recorded release instead, use the static checks in step 3.

To start `pi`:

- **If this project is already registered in your Pi agent settings**, launch with plain `pi`.
- **If it is not yet registered**, launch with `pi -e <path-to-this-repo>` to load this checkout explicitly. Pi deduplicates identical extension paths, so `pi -e` on an already-registered path is safe and will not register a second copy.

## 5. Live smoke checklist (optional)

These require a running Ovis/Herdr environment and are optional for basic Windows validation. They confirm the paths work; they are not a Linux-parity claim.

1. Start Pi in a real Herdr/Ovis terminal. Use `pi` for a registered checkout or `pi -e .` from this repository’s root for an unregistered one.
2. Confirm the `herd` tool registers exactly once (no duplicate tool set). On native Windows, `ovis_sudo` must be absent even with `"sudo": "all"`. This plugin does not trigger UAC or redirect Windows sudo commands.
3. From an Ovis-launched Pi with its per-launch approval hook, request a harmless worker. Expect a refusal before routing and no new job or tab. Do not disable approvals to make it pass. In a session that normally runs without that hook, a harmless worker should still return its result.
4. Verify `ask_user` accepts an answer in Pi's terminal panel, not an Ovis chat card.

## 6. Platform caveats

- **Terminal backend:** use Node-installed Pi for the core terminal backend (named-pipe transport). A standalone compiled Pi executable on Windows is rejected for managed worker launches: Herd must suppress terminal auto-resume before Pi starts, without dropping the worker's restrictions on restart.
- **Ovis ask bridge:** upstream Ovis 0.5.16's Pi ask bridge explicitly skips `win32`. It is **not** a Windows path for this package. Do not rely on it for Windows chat-card or ask-card functionality, and do not report its behavior as a capability of this repo. If a live Windows chat-card path is needed, it must come from a separately maintained Ovis Windows build; that is outside this package's scope.

## Related docs

- [README: Setup](README.md#setup) · [README: Development and verification](README.md#development-and-verification)
- [Redaction coverage and trust boundary](docs/redaction-coverage.md)
- [CHANGELOG](CHANGELOG.md)