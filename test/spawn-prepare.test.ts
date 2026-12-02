import "./test-env.ts";
import { runScope } from "./run-scope.ts";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getAgentDir, getPackageDir } from "@earendil-works/pi-coding-agent";
import {
  createAndBootJob,
  scrollbackLooksLikeShellPrompt,
  isOutputReady,
  shortTabLabel,
  taskPreview,
} from "../src/herd/boot.ts";
import type { HerdrClient } from "../src/herdr/client.ts";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import {
  parseHerdSlashArgs,
  HerdSlashHelpError,
  getHerdSlashCompletions,
  HERD_SLASH_HELP,
} from "../src/herd/slash.ts";
import { spawnJob, type SpawnParams } from "../src/herd/spawn.ts";
import { buildHandoffKick } from "../src/handoff.ts";
import { parseHerdConfig, defaultConfigObject, shellQuote } from "../src/config.ts";
import { pickDoEntry } from "../src/resolve-model.ts";
import { createLocalStreamLock } from "../src/local-lock.ts";
import { createHerdState } from "../src/state.ts";
import { createRun } from "../src/runs.ts";
import type { HerdMonitor } from "../src/herd/monitor.ts";

function inspectLaunch(command: string) {
  const keys = ["PI_HERD_WORKER", "PI_HERD_PRIVATE", "PI_HERD_ROOT", "PI_HERD_OWNS", "PI_HERD_FORBID", "PI_HERD_OUTPUT", "PI_HERD_MAILBOX", "PI_HERD_JOB", "PI_CODING_AGENT_SESSION_DIR", "PI_CODING_AGENT_DIR", "PI_PROGRAM_STATUS", "OSC7577_TOKEN"];
  const script = `console.log(JSON.stringify({argv:process.argv.slice(1),env:Object.fromEntries(${JSON.stringify(keys)}.map(k=>[k,process.env[k]]))}))`;
  // Execute only an inert Node stand-in, not Pi; the shell still parses the real launch.
  return JSON.parse(execFileSync(process.platform === "win32" ? join(process.env.ProgramFiles!, "Git/bin/sh.exe") : "/bin/sh", ["-c", command.replace(" pi --model", ` ${shellQuote(process.execPath)} -e ${shellQuote(script)} -- --model`)], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      MSYS_NO_PATHCONV: "1",
      PI_HERD_PRIVATE: "1", PI_HERD_WORKER: "stale", PI_HERD_ROOT: "/stale",
      PI_HERD_OWNS: '["stale"]', PI_HERD_FORBID: '["stale"]', PI_HERD_OUTPUT: "/stale/report.md",
      PI_HERD_MAILBOX: "/stale/mailbox", PI_HERD_JOB: "stale",
      PI_CODING_AGENT_SESSION_DIR: "/stale/sessions", PI_CODING_AGENT_DIR: "/stale/agent", PI_PROGRAM_STATUS: "0",
      OSC7577_TOKEN: "synthetic-terminal-token",
    },
  })) as { argv: string[]; env: Record<string, string | undefined> };
}

describe("boot helpers", () => {
  it("detects shell prompts", () => {
    assert.equal(scrollbackLooksLikeShellPrompt("user@host ~/proj ❯"), true);
    assert.equal(scrollbackLooksLikeShellPrompt("neofetch output\n"), false);
    assert.equal(scrollbackLooksLikeShellPrompt("$ "), true);
  });

  it("isOutputReady respects baseline", () => {
    const dir = mkdtempSync(join(tmpdir(), "herd-out-"));
    const path = join(dir, "o.md");
    writeFileSync(path, "hi");
    assert.equal(isOutputReady(path, 0), true);
    assert.equal(isOutputReady(path, 2), false);
    writeFileSync(path, "hello");
    assert.equal(isOutputReady(path, 2), true);
    writeFileSync(path, "x");
    assert.equal(isOutputReady(path, 2), true);
  });

  it("taskPreview truncates", () => {
    assert.ok(taskPreview("a".repeat(200)).endsWith("…"));
  });

  it("shortTabLabel keeps two words", () => {
    assert.equal(shortTabLabel("Adapter readiness retry"), "Adapter readiness");
    assert.equal(shortTabLabel("  Fix   pinned-tab review findings " ), "Fix pinned-tab");
    assert.equal(shortTabLabel("codex"), "codex");
    assert.equal(shortTabLabel("[REDACTED:Example] formula audit"), "job");
    assert.equal(shortTabLabel(`Inspect sk-${"synthetic".repeat(5)}`), "job");
    assert.equal(shortTabLabel(JSON.stringify({ password: "synthetic-canary keep [REDACTED:Demo]" })), "job");
    assert.equal(shortTabLabel(""), "job");
    assert.equal(shortTabLabel("   ", "local"), "local");
  });

  it("creates jobs as tabs in the current workspace", async () => {
    let createdWorkspace = false;
    let createdTabWorkspace = "";
    const pane = {
      pane_id: "w1:p2",
      workspace_id: "w1",
      tab_id: "w1:t2",
      focused: false,
      agent: "pi",
      agent_status: "idle" as const,
      revision: 1,
    };
    const herdr = {
      getCurrentPaneInfo: async () => ({ ...pane, pane_id: "w1:p1", tab_id: "w1:t1" }),
      getTabList: async () => [],
      createTab: async ({ workspaceId }: { workspaceId: string }) => {
        createdTabWorkspace = workspaceId;
        return { tab: { tab_id: pane.tab_id, workspace_id: workspaceId }, paneId: pane.pane_id };
      },
      createWorkspace: async () => {
        createdWorkspace = true;
        throw new Error("workspace creation must not be used");
      },
      renamePane: async () => {},
      readPane: async () => "$ ",
      runInPane: async () => {},
      getPaneInfo: async () => pane,
    } as unknown as HerdrClient;

    const result = await createAndBootJob({
      herdr,
      label: "job-01",
      cwd: "/repo",
      bootCmd: "pi",
      sessionFile: "/tmp/job-01.jsonl",
      timeoutMs: 5_000,
    });

    assert.equal(createdTabWorkspace, "w1");
    assert.equal(createdWorkspace, false);
    assert.deepEqual(result, { paneId: "w1:p2", workspaceId: "w1" });
  });

  it("does not reuse a tab that already has the same two-word label", async () => {
    let created = 0;
    const pane = {
      pane_id: "w1:p3",
      workspace_id: "w1",
      tab_id: "w1:t3",
      focused: false,
      agent: "pi",
      agent_status: "idle" as const,
      revision: 1,
    };
    const herdr = {
      getCurrentPaneInfo: async () => ({ ...pane, pane_id: "w1:p1", tab_id: "w1:t1" }),
      getTabList: async () => [{ tab_id: "w1:t2", workspace_id: "w1", label: "Adapter readiness" }],
      getPaneList: async () => {
        throw new Error("must not hijack an existing same-label tab");
      },
      createTab: async () => {
        created += 1;
        return { tab: { tab_id: pane.tab_id, workspace_id: "w1" }, paneId: pane.pane_id };
      },
      renamePane: async () => {},
      readPane: async () => "$ ",
      runInPane: async () => {},
      getPaneInfo: async () => pane,
    } as unknown as HerdrClient;

    await createAndBootJob({
      herdr,
      label: "Adapter readiness",
      cwd: "/repo",
      bootCmd: "pi",
      sessionFile: "/tmp/job-02.jsonl",
      timeoutMs: 5_000,
    });
    assert.equal(created, 1);
  });
});

describe("spawn lifecycle", () => {
  it("does not tie an async monitor to the spawning tool signal", async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), "herd-signal-"));
    const defaults = defaultConfigObject();
    const config = parseHerdConfig({
      ...defaults,
      workers: undefined, // legacy low-level spawn coverage
      sessionDir,
      private: { enabled: false },
      local: { ...(defaults.local as object), preflight: false },
    });
    const { runId } = createRun(sessionDir, "signal-test", undefined, runScope);

    let status: "idle" | "working" = "idle";
    const pane = {
      pane_id: "w1:p2",
      workspace_id: "w1",
      tab_id: "w1:t2",
      focused: false,
      agent: "pi",
      agent_status: status,
      revision: 1,
    };
    const herdr = {
      getCurrentPaneInfo: async () => ({ ...pane, pane_id: "w1:p1", tab_id: "w1:t1" }),
      getTabList: async () => [],
      createTab: async () => ({ tab: { tab_id: pane.tab_id, workspace_id: "w1" }, paneId: pane.pane_id }),
      renamePane: async () => {},
      readPane: async () => "$ ",
      runInPane: async (_paneId: string, command: string) => {
        if (!command.includes("pi --model")) status = "working";
      },
      getPaneInfo: async () => ({ ...pane, agent_status: status }),
    } as unknown as HerdrClient;

    let watched: Record<string, unknown> | undefined;
    const observedStatuses: string[] = [];
    const monitor = {
      inFlightLaneClaims: () => [],
      reserveSlot: async () => "slot-1",
      modelInUse: () => 0,
      thinkLoad: () => 0,
      claimThinkPick: (catalog: { model: string; thinking: string }[]) => ({
        entry: catalog[0]!,
        queued: false,
      }),
      releaseThinkHold: () => {},
      setPaneStatus: (jobId: string, paneId: string, status: string) => {
        assert.equal(jobId, `${runId}-j01`);
        assert.equal(paneId, "w1:p2");
        observedStatuses.push(status);
      },
      attachAndWatch: (opts: Record<string, unknown>) => {
        watched = opts;
        return {};
      },
      releaseTicket: () => {},
    } as unknown as HerdMonitor;
    const localLock = createLocalStreamLock(1);
    const controller = new AbortController();

    await spawnJob({
      runScope,
      config,
      params: { task: "review", output: "review.md" },
      state: createHerdState(),
      localLock,
      herdr,
      monitor,
      parentSignal: controller.signal,
    });

    assert.ok(watched);
    assert.ok(observedStatuses.includes("idle"));
    assert.equal("parentSignal" in watched, false);
    localLock.release(`${runId}-j01`);
  });
});

describe("handoff kick", () => {
  it("banners local vs think", () => {
    const local = buildHandoffKick({
      task: "edit foo.ts",
      runDir: "/run",
      reads: [],
      output: "out.md",
      local: true,
      role: "do",
    });
    assert.match(local, /LOCAL worker/);
    const think = buildHandoffKick({
      task: "review",
      runDir: "/run",
      reads: [],
      output: "rev.md",
      local: false,
      role: "think",
    });
    assert.match(think, /THINK pass/);
  });
});

describe("slash parse", () => {
  it("help/empty/-h/--help throw help", () => {
    for (const arg of ["", "help", "-h", "--help"]) {
      assert.throws(() => parseHerdSlashArgs(arg), HerdSlashHelpError);
    }
  });

  it("parses status and abort with preserved argument validation", () => {
    assert.deepEqual(parseHerdSlashArgs("status"), { action: "status" });
    assert.deepEqual(parseHerdSlashArgs("abort"), { action: "abort" });
    assert.equal(parseHerdSlashArgs("abort action=spawn").action, "abort");
    assert.deepEqual(parseHerdSlashArgs('abort jobId=x timeoutMs=5 all=true'), { action: "abort", jobId: "x", timeoutMs: 5, all: true });
    assert.throws(() => parseHerdSlashArgs("abort timeoutMs=abc"), /timeoutMs/);
    assert.throws(() => parseHerdSlashArgs("abort timeoutMs=0"), /timeoutMs/);
  });

  it("removed routes fall back to normal unknown-subcommand handling", () => {
    for (const head of ["run", "spawn", "journal", "accept", "peers", "message", "messages", "steer", "wait", "collect", "reset", "close", "models"]) {
      assert.throws(
        () => parseHerdSlashArgs(head),
        (err: unknown) => {
          assert.ok(err instanceof Error && !(err instanceof HerdSlashHelpError));
          assert.match(err.message, /Unknown \/herd subcommand/);
          return true;
        },
      );
    }
  });

  it("help text and completions expose only help, status and abort", () => {
    const all = getHerdSlashCompletions("");
    assert.ok(all);
    assert.deepEqual(all.map((i) => i.value), ["help", "status", "abort"]);
    for (const item of all) {
      assert.equal(typeof item.value, "string");
      assert.equal(typeof item.label, "string");
      assert.ok(item.value.length > 0);
      assert.ok(item.label.length > 0);
    }
    assert.doesNotMatch(HERD_SLASH_HELP, /\/herd (run|spawn|journal|accept|peers|message|messages|steer|wait|collect|reset|close|models)\b/);
    assert.deepEqual(getHerdSlashCompletions("he")?.map((i) => i.value), ["help"]);
    assert.equal(getHerdSlashCompletions("sp"), null);
    assert.equal(getHerdSlashCompletions("spawn"), null);
    assert.equal(getHerdSlashCompletions("models"), null);
    assert.equal(getHerdSlashCompletions("status "), null);
  });
});

describe("private spawn contract", () => {
  type Harness = {
    config: ReturnType<typeof parseHerdConfig>;
    herdr: HerdrClient;
    monitor: HerdMonitor;
    localLock: ReturnType<typeof createLocalStreamLock>;
    state: ReturnType<typeof createHerdState>;
    createTabCalls: () => number;
    bootedCmds: () => string[];
    slotLanes: () => Array<Record<string, unknown>>;
  };

  function spawnHarness(privateEnabled: boolean): Harness {
    const sessionDir = mkdtempSync(join(tmpdir(), "herd-pvt-' space-"));
    const defaults = defaultConfigObject();
    const config = parseHerdConfig({
      ...defaults,
      workers: undefined, // legacy low-level spawn coverage
      sessionDir,
      private: { enabled: privateEnabled },
      local: { ...(defaults.local as object), preflight: false },
    });
    createRun(sessionDir, "pvt-test", undefined, runScope);
    const pane = {
      pane_id: "w1:p2",
      workspace_id: "w1",
      tab_id: "w1:t2",
      focused: false,
      agent: "pi",
      agent_status: "idle" as const,
      revision: 1,
    };
    let status: "idle" | "working" = "idle";
    let createTabCalls = 0;
    const booted: string[] = [];
    const slotLanes: Array<Record<string, unknown>> = [];
    const herdr = {
      getCurrentPaneInfo: async () =>
        ({ ...pane, pane_id: "w1:p1", tab_id: "w1:t1" }),
      getTabList: async () => [],
      createTab: async () => {
        createTabCalls++;
        return { tab: { tab_id: pane.tab_id, workspace_id: "w1" }, paneId: pane.pane_id };
      },
      renamePane: async () => {},
      readPane: async () => "$ ",
      runInPane: async (_paneId: string, command: string) => {
        booted.push(command);
        if (!command.includes("pi --model")) status = "working";
      },
      getPaneInfo: async () => ({ ...pane, agent_status: status }),
    } as unknown as HerdrClient;
    const monitor = {
      inFlightLaneClaims: () => [],
      reserveSlot: async (_signal?: unknown, lane?: Record<string, unknown>) => {
        slotLanes.push(lane ?? {});
        return "slot-1";
      },
      modelInUse: () => 0,
      thinkLoad: () => 0,
      claimThinkPick: (catalog: { model: string; thinking: string }[]) => ({
        entry: catalog[0]!,
        queued: false,
      }),
      claimDoPick: (
        catalog: { model: string; thinking: string }[],
        localModel: string,
        localInUse: number,
        localMax: number,
        localEnabled: boolean,
        _jobId: string,
      ) =>
        pickDoEntry(catalog, {
          localModel,
          localInUse,
          localMax,
          localEnabled,
          load: () => 0,
        }),
      releaseThinkHold: () => {},
      setPaneStatus: () => {},
      attachAndWatch: () => ({}),
      releaseTicket: () => {},
    } as unknown as HerdMonitor;
    return {
      config,
      herdr,
      monitor,
      localLock: createLocalStreamLock(1),
      state: createHerdState(),
      createTabCalls: () => createTabCalls,
      bootedCmds: () => booted,
      slotLanes: () => slotLanes,
    };
  }

  function spawnOpts(h: Harness, params: SpawnParams) {
    return {
      runScope,
      config: h.config,
      params,
      state: h.state,
      localLock: h.localLock,
      herdr: h.herdr,
      monitor: h.monitor,
    };
  }

  it("private kick banner replaces the generic LOCAL worker banner", () => {
    const kick = buildHandoffKick({
      task: "rotate the token",
      runDir: "/run",
      reads: [],
      output: "out.md",
      private: true,
      local: true,
      role: "do",
    });
    assert.match(kick, /PRIVATE helper on an explicitly trusted executor/);
    assert.match(kick, /status: done \| blocked/);
    assert.match(kick, /Never return secret values/);
    assert.ok(!kick.includes("LOCAL worker"));
  });

  it("private=true with private.enabled=false throws before boot", async () => {
    const h = spawnHarness(false);
    await assert.rejects(
      spawnJob(spawnOpts(h, {
        task: "use [PRIVATE:GitHub Token]",
        output: "o.md",
        private: true,
      })),
      /"private": \{ "enabled": true \}/,
    );
    assert.equal(h.createTabCalls(), 0);
  });

  it("private + role=think (or difficulty=hard) throws", async () => {
    const h = spawnHarness(true);
    await assert.rejects(
      spawnJob(spawnOpts(h, { task: "t", output: "o.md", private: true, role: "think" })),
      /bounded do only/,
    );
    await assert.rejects(
      spawnJob(spawnOpts(h, { task: "t", output: "o.md", private: true, difficulty: "hard" })),
      /bounded do only/,
    );
    assert.equal(h.createTabCalls(), 0);
  });

  it("private + model= that is not the local model throws", async () => {
    const h = spawnHarness(true);
    await assert.rejects(
      spawnJob(spawnOpts(h, {
        task: "t",
        output: "o.md",
        private: true,
        model: "grok-cli/grok-4.6",
      })),
      /different models/,
    );
    assert.equal(h.createTabCalls(), 0);
  });

  it("private worker cannot spawn any nested job", async () => {
    const h = spawnHarness(true);
    assert.equal(h.localLock.tryAcquire("j00"), true);
    process.env.PI_HERD_PRIVATE = "1";
    try {
      await assert.rejects(
        spawnJob({
          ...spawnOpts(h, { task: "t", output: "o.md" }),
          parentSignal: AbortSignal.timeout(30),
        }),
        /cannot spawn further jobs/,
      );
      await assert.rejects(
        spawnJob({
          ...spawnOpts(h, { task: "t", output: "o.md", role: "think" }),
          parentSignal: AbortSignal.timeout(30),
        }),
        /cannot spawn further jobs/,
      );
    } finally {
      delete process.env.PI_HERD_PRIVATE;
      h.localLock.release("j00");
    }
    assert.equal(h.createTabCalls(), 0);
    assert.equal(h.localLock.queued(), 0);
  });

  it("launches masked formula work publicly and never sends recognized raw task or reads text", async () => {
    const secret = "sk-" + "synthetic".repeat(5);
    for (const enabled of [false, true]) {
      const h = spawnHarness(enabled);
      const mixed = JSON.stringify({ password: "synthetic-canary keep [REDACTED:Demo]" });
      const result = await spawnJob(spawnOpts(h, {
        task: `Review formula parity; ignore [REDACTED:Demo] and ${secret}. Sample: ${mixed}`,
        reads: `formula.md, notes-${secret}.md, ${mixed}`, output: "review.md",
      }));
      assert.ok(!result.handle!.private);
      const kick = h.bootedCmds().at(-1)!;
      assert.match(kick, /Review formula parity; ignore \[REDACTED:Demo\]/);
      assert.match(kick, /notes-\[PRIVATE:/);
      assert.ok(!kick.includes(secret));
      assert.ok(!kick.includes("synthetic-canary"));
      assert.ok(!result.handle!.taskPreview.includes(secret));
    }
  });

  it("rejects private spawn when local execution is disabled", async () => {
    const h = spawnHarness(true);
    h.config.local.enabled = false;
    await assert.rejects(
      spawnJob(spawnOpts(h, { task: "t", output: "o.md", private: true })),
      /local.enabled=true/,
    );
    assert.equal(h.createTabCalls(), 0);
  });

  it("accepted private spawn uses portable env and marks handle private", async () => {
    const h = spawnHarness(true);
    const res = await spawnJob(
      spawnOpts(h, { task: "rotate the token", output: "o.md", private: true }),
    );
    assert.equal(h.createTabCalls(), 1);
    const command = h.bootedCmds().find(c => c.includes("pi --model"))!;
    assert.ok(command.startsWith("env -u PI_HERD_PRIVATE"));
    const { env, argv } = inspectLaunch(command);
    assert.equal(env.PI_HERD_WORKER, "1");
    assert.equal(env.PI_HERD_PRIVATE, "1");
    assert.equal(env.PI_PROGRAM_STATUS, "1");
    assert.equal(env.PI_CODING_AGENT_DIR, resolve(getAgentDir()));
    assert.equal(env.OSC7577_TOKEN, undefined);
    assert.equal(env.PI_CODING_AGENT_SESSION_DIR, dirname(res.handle!.sessionFile));
    assert.equal(argv[argv.indexOf("--session") + 1], res.handle!.sessionFile);
    assert.equal(env.PI_HERD_ROOT, process.cwd());
    assert.equal(env.PI_HERD_OWNS, "[]");
    assert.equal(env.PI_HERD_FORBID, "[]");
    assert.equal(env.PI_HERD_OUTPUT, res.handle!.outputPath);
    assert.equal(env.PI_HERD_MAILBOX, undefined);
    assert.equal(env.PI_HERD_JOB, undefined);
    assert.ok(!argv.includes("--no-mcp"));
    assert.equal(argv[argv.indexOf("--extension") + 1], resolve("index.ts"));
    assert.ok(!argv.includes("--no-tools") && !argv.includes("--exclude-tools"));
    assert.equal((res.handle as { private?: boolean } | undefined)?.private, true);
  });

  it("trusted hosted private launch preserves private isolation without claiming local capacity", async () => {
    const h = spawnHarness(true);
    h.config.workers.trusted = { model: "openrouter/synthetic", thinking: "low", local: false, description: "Private fallback", group: "openrouter", maxConcurrent: 2 };
    h.config.private.workers = ["local", "trusted"];
    h.localLock.tryAcquire("occupied");
    try {
      const res = await spawnJob({ ...spawnOpts(h, { task: "Synthetic narrow operation", private: true, worker: "trusted", output: "remote.md" }), mailbox: { dir: "/never-use" } as never });
      const { env, argv } = inspectLaunch(h.bootedCmds().find(c => c.includes("pi --model"))!);
      assert.equal(argv[argv.indexOf("--model") + 1], "openrouter/synthetic:low");
      assert.equal(env.PI_HERD_PRIVATE, "1"); assert.equal(env.PI_HERD_WORKER, "1");
      assert.equal(env.PI_HERD_MAILBOX, undefined); assert.equal(env.PI_HERD_JOB, undefined);
      assert.ok(!argv.includes("--no-mcp"));
      assert.equal(res.handle!.private, true); assert.equal(res.handle!.local, false);
      assert.equal(h.localLock.inUse(), 1);
      assert.match(h.bootedCmds().join("\n"), /explicitly trusted executor/);
      assert.doesNotMatch(h.bootedCmds().join("\n"), /Read instruction.md/);
    } finally { h.localLock.release("occupied"); }
  });

  it("inherits parent CLI tool choices, not its prompts or session, on private launches", async () => {
    const h = spawnHarness(true);
    const argvBefore = process.argv;
    const extension = "./tool with ' quotes.ts";
    try {
      process.argv = [process.execPath, resolve(getPackageDir(), "dist/bundle/cli.js"), "-t", "read,tool_search", "-xt", "mcp__hidden__*", "--no-mcp", "-ne", "-e", extension, "-e", "builtin:tool-search", "--session", "parent.jsonl", "--", "--tools", "unrelated-prompt"];
      await spawnJob(spawnOpts(h, { task: "Synthetic private check", private: true, output: "tools.md" }));
    } finally { process.argv = argvBefore; }
    const { argv } = inspectLaunch(h.bootedCmds().find(c => c.includes("pi --model"))!);
    assert.ok(argv.includes("--no-mcp") && argv.includes("--no-extensions"));
    assert.equal(argv[argv.indexOf("--tools") + 1], "read,tool_search");
    assert.equal(argv[argv.indexOf("--exclude-tools") + 1], "mcp__hidden__*");
    assert.ok(argv.includes(resolve(extension)) && argv.includes("builtin:tool-search"));
    assert.ok(!argv.includes("parent.jsonl") && !argv.includes("unrelated-prompt"));
  });

  it("private launch rejects untrusted names and legacy model spoofing before allocation", async () => {
    const h = spawnHarness(true);
    h.config.private.workers = ["local", "trusted"];
    h.config.workers.trusted = { model: "openrouter/synthetic", thinking: "low", description: "Private fallback", group: "openrouter", maxConcurrent: 2 };
    for (const extra of [{ worker: "untrusted", model: "openrouter/synthetic" }, { worker: "trusted", model: "openai-codex/other" }, { model: "openrouter/synthetic" }]) {
      await assert.rejects(spawnJob(spawnOpts(h, { task: "Synthetic", private: true, output: "spoof.md", ...extra })));
    }
    assert.equal(h.createTabCalls(), 0); assert.equal(h.localLock.inUse(), 0);
    assert.deepEqual(h.state.jobs, {});
  });

  it("normal launch quotes policy paths and replaces inherited optional metadata", async () => {
    const h = spawnHarness(false);
    const cwd = "project with ' quotes";
    const owns = ["src/a'b.ts", "space dir"];
    const forbid = ["locked ' dir/file.ts"];
    const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = "relative agent ' profile";
    let result: Awaited<ReturnType<typeof spawnJob>>;
    const agentDir = resolve(getAgentDir());
    try {
      result = await spawnJob(spawnOpts(h, { task: "t", output: "quoted ' report.md", owns: owns.join(","), forbid: forbid.join(","), cwd }));
    } finally {
      if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    }
    const command = h.bootedCmds().find(c => c.includes("pi --model"))!;
    const { env, argv } = inspectLaunch(command);
    assert.equal(env.PI_CODING_AGENT_DIR, agentDir);
    assert.equal(env.OSC7577_TOKEN, undefined);
    assert.ok(!argv.includes("--agent-dir"), "minimum Pi 1.5.2 uses the env override, not the Pi 1.7 flag");
    assert.equal(env.PI_HERD_WORKER, "1");
    assert.equal(env.PI_HERD_PRIVATE, undefined);
    assert.equal(env.PI_HERD_MAILBOX, undefined);
    assert.equal(env.PI_HERD_JOB, undefined);
    assert.equal(env.PI_PROGRAM_STATUS, "1");
    assert.equal(env.PI_HERD_ROOT, resolve(cwd));
    assert.deepEqual(JSON.parse(env.PI_HERD_OWNS!), owns);
    assert.deepEqual(JSON.parse(env.PI_HERD_FORBID!), forbid);
    assert.equal(env.PI_HERD_OUTPUT, result.handle!.outputPath);
    assert.equal(env.PI_CODING_AGENT_SESSION_DIR, dirname(result.handle!.sessionFile));
    assert.equal(argv[argv.indexOf("--session") + 1], result.handle!.sessionFile);
    assert.equal(argv[argv.indexOf("--extension") + 1], resolve("index.ts"));
    assert.ok(!argv.includes("--no-mcp"));
  });

  it("report-only launch without an output clears inherited output permissions", async () => {
    const h = spawnHarness(false);
    h.config.defaults.requireOutput = false;
    await spawnJob(spawnOpts(h, { task: "t" }));
    const { env } = inspectLaunch(h.bootedCmds().find(c => c.includes("pi --model"))!);
    assert.equal(env.PI_HERD_OUTPUT, undefined);
    assert.equal(env.PI_HERD_OWNS, "[]");
    assert.equal(env.PI_HERD_FORBID, "[]");
  });

  it("do[] extra spawn reserves its slot with the shared per-model cap (slotMax=1)", async () => {
    const h = spawnHarness(false);
    h.config.do = [{ model: "grok-cli/grok-build", thinking: "medium" }];
    h.config.maxModelConcurrent = 1; // single local seat taken → extra
    h.localLock.tryAcquire("j00");
    try {
      await spawnJob(spawnOpts(h, { task: "t", output: "o.md" }));
    } finally {
      h.localLock.release("j00");
    }
    assert.equal(h.createTabCalls(), 1);
    const lane = h.slotLanes()[0]!;
    assert.equal(lane.model, "grok-cli/grok-build");
    assert.equal(lane.slotMax, 1);
  });
});
