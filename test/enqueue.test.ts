import "./test-env.ts";
import { runScope } from "./run-scope.ts";
import { it, after } from "node:test";
import { routingFixture } from "./jev-fixture.ts";
import assert from "node:assert/strict";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import { mkdtempSync, writeFileSync, appendFileSync, rmSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { HerdRuntime } from "../src/herd/actions.ts";
import type { HerdrClient } from "../src/herdr/client.ts";
import type { Mailbox } from "../src/herd/mailbox.ts";
const originalHome = process.env[process.platform === "win32" ? "USERPROFILE" : "HOME"];
const testHome = process.env[process.platform === "win32" ? "USERPROFILE" : "HOME"] = mkdtempSync(join(tmpdir(), "enqueue-home-"));
after(() => { process.env[process.platform === "win32" ? "USERPROFILE" : "HOME"] = originalHome; rmSync(testHome, { recursive: true, force: true }); });
const { executeHerd } = await import("../src/herd/actions.ts");
const { waitForQueuedJob } = await import("../src/herd/enqueue.ts");
const { parseHerdConfig } = await import("../src/config.ts");
const { createRun } = await import("../src/runs.ts");
const { createHerdState } = await import("../src/state.ts");
const { createLocalStreamLock } = await import("../src/local-lock.ts");
const { createHerdMonitor } = await import("../src/herd/monitor.ts");
const { createJobQueue } = await import("../src/herd/queue.ts");
const { openMailbox } = await import("../src/herd/mailbox.ts");

it("Ovis approval refusal is pre-routing/pre-admission for both backends", async () => {
  const root = mkdtempSync(join(tmpdir(), "enqueue-ovis-"));
  const config = parseHerdConfig({ sessionDir: root, workers: { local: { model: "local/test", thinking: "off", preflight: false } } });
  createRun(root, "no-admission", undefined, runScope);
  const files = readdirSync(root, { recursive: true });
  const beforeArgv = process.argv;
  const beforeState = process.env.OVIS_STATE_DIR;
  const cli = resolve(getPackageDir(), JSON.parse(readFileSync(resolve(getPackageDir(), "package.json"), "utf8")).bin.pi);
  try {
    process.env.OVIS_STATE_DIR = join(root, "ovis-state");
    process.argv = [process.execPath, cli, "-e", join(process.env.OVIS_STATE_DIR, "approval hooks", "d".repeat(64) + ".js")];
    for (const kind of ["core", "herdr"] as const) {
      const queue = createJobQueue();
      const state = createHerdState();
      const runtime = { runScope, getConfig: () => config, state, queue, localLock: createLocalStreamLock(1),
        herdr: () => ({ kind }), routingContext: { classify: () => assert.fail("must not route") },
      } as unknown as HerdRuntime;
      try {
        await assert.rejects(executeHerd(runtime, { action: "spawn", task: "Synthetic", output: "blocked.md" }), /Ovis.*per-launch.*approval.*child-specific/i);
        assert.equal(runtime.router, undefined);
        assert.deepEqual(queue.list(), []);
        assert.deepEqual(state.jobs, {});
        assert.deepEqual(state.order, []);
        assert.equal(state.mailboxes.size, 0);
        assert.equal(runtime.localLock.inUse(), 0);
        assert.deepEqual(readdirSync(root, { recursive: true }), files);
      } finally { queue.dispose(); }
    }
  } finally {
    process.argv = beforeArgv;
    if (beforeState === undefined) delete process.env.OVIS_STATE_DIR; else process.env.OVIS_STATE_DIR = beforeState;
    rmSync(root, { recursive: true, force: true });
  }
});

it("waitForQueuedJob reports budget expiry as a state instead of throwing; caller abort stays hard", async () => {
  const pending = new Promise<void>(() => {});
  assert.equal(await waitForQueuedJob(pending, 50), false);
  assert.equal(await waitForQueuedJob(Promise.resolve(), 50), true);
  const esc = new AbortController();
  const p = waitForQueuedJob(pending, 60_000, esc.signal);
  esc.abort();
  await assert.rejects(p, /aborted/i);
});

it("wait returns a still-running pointer on budget expiry instead of a hard abort error", async () => {
  const root = mkdtempSync(join(tmpdir(), "herd-wait-"));
  const config = parseHerdConfig({ sessionDir: root, private: { enabled: false }, workers: {
    local: { model: "local/test", thinking: "low", maxConcurrent: 1, preflight: false },
  } });
  createRun(root, "wait", undefined, runScope);
  const queue = createJobQueue();
  queue.enqueue({ id: "wait-j01", group: "local", maxConcurrent: 1, cwd: root, owns: [], after: [], run: async (signal) => new Promise<void>((_, reject) => {
    signal.addEventListener("abort", () => reject(new Error("Aborted")), { once: true });
  }) });
  const herdr = { closePane: async () => {} } as unknown as HerdrClient;
  const monitor = createHerdMonitor({ getMaxConcurrent: () => 1, herdr: () => herdr, onComplete: () => {} });
  const state = createHerdState();
  state.jobs["wait-j01"] = { jobId: "wait-j01", label: "stuck", paneId: "w1:p1", workspaceId: "w1", sessionFile: join(root, "s.jsonl"), model: "local/test", thinking: "low", local: false, role: "do", runId: null, owns: [], forbid: [], launchedAt: 0 };
  const runtime: HerdRuntime = { runScope, getConfig: () => config, state, localLock: createLocalStreamLock(1), herdr: () => herdr, monitor, queue };
  try {
    const res = await executeHerd(runtime, { action: "wait", jobId: "wait-j01", timeoutMs: 100 });
    assert.match(res.text, /Job wait-j01 still running after 100ms/);
    assert.equal(res.details.timedOut, true);
    assert.equal(queue.get("wait-j01")!.status, "running");
    const status = await executeHerd(runtime, { action: "status" });
    assert.deepEqual(status.details.seats, { local: 0, model: 0 });
    await runtime.localLock.acquire("seat-check");
    const ticket = await monitor.reserveSlot(undefined, { model: "local/test" });
    assert.deepEqual((await executeHerd(runtime, { action: "status" })).details.seats, { local: 1, model: 1 });
    monitor.releaseTicket(ticket);
    runtime.localLock.release("seat-check");
    assert.doesNotMatch(status.text, /worker=|jev-selection|explicit-private|fallback=/);
    const [running] = status.details.jobs as Array<Record<string, unknown>>;
    assert.equal(running!.held, true, "release checks need the scheduler's reservation state, not parsed status text");
    assert.equal(running!.routingReceipt, undefined, "legacy jobs do not invent explanations");
  } finally {
    queue.dispose();
    monitor.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

it("blocking spawn timeout includes authoritative routing and scheduler wait details", async () => {
  const root = mkdtempSync(join(tmpdir(), "herd-receipt-timeout-"));
  const config = parseHerdConfig({ sessionDir: root, workers: { local: { model: "local/test", thinking: "medium", preflight: false } } });
  createRun(root, "receipt-timeout", undefined, runScope);
  const queue = createJobQueue();
  queue.enqueue({ id: "hold", group: "hold", maxConcurrent: 1, cwd: root, owns: [], after: [], run: async signal => new Promise<void>((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })) });
  const runtime = { runScope, getConfig: () => config, state: createHerdState(), localLock: createLocalStreamLock(1), herdr: () => ({}), queue,
    routingContext: routingFixture(["local"]), modelRegistry: { find: (provider: string, id: string) => ({ provider, id, reasoning: false }) },
  } as unknown as HerdRuntime;
  try {
    const result = await executeHerd(runtime, { action: "spawn", task: "Synthetic only", after: "hold", cwd: root, waitForReply: true, timeoutMs: 20 });
    const job = runtime.state.jobs[result.details.jobId as string]!;
    assert.match(result.text, /Job .* still queued after 20ms/);
    assert.match(result.text, /worker=local.*local\/test:off.*public\/local.*only-available/);
    assert.equal(result.details.timedOut, true);
    assert.equal(result.details.model, "local/test");
    assert.equal(result.details.thinking, "off");
    assert.equal(result.details.worker, "local");
    assert.equal(result.details.local, true);
    assert.equal(result.details.private, false);
    assert.deepEqual(result.details.routingReceipt, job.routingReceipt);
    assert.equal(result.details.waitReason, queue.get(job.jobId)!.waitReason);
    assert.ok(result.text.includes(`waiting: ${queue.get(job.jobId)!.waitReason}`));
  } finally { queue.dispose(); rmSync(root, { recursive: true, force: true }); }
});

it("public spawn returns before boot; acceptance releases dependent work; abort never boots queued jobs", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "herd-enqueue-"));
  const config = parseHerdConfig({ sessionDir: root, private: { enabled: true }, workers: {
    local: { model: "local/test", thinking: "low", maxConcurrent: 1, preflight: false },
    codex: { model: "cloud/test", thinking: "max", maxConcurrent: 1 },
  } });
  createRun(root, "queue", undefined, runScope);
  let created = 0;
  let releaseBoot!: () => void;
  const bootGate = new Promise<void>((r) => { releaseBoot = r; });
  const panes = new Map<string, { session: string; busy: number; agent: string; mailbox?: Mailbox; jobId?: string; started?: boolean }>();
  const kicks: string[] = [];
  const commands: string[] = [];
  const herdr = {
    getCurrentPaneInfo: async () => { await bootGate; return { workspace_id: "w1" }; },
    getTabList: async () => [],
    createTab: async () => {
      const id = `w1:p${++created}`; panes.set(id, { session: "", busy: 0, agent: "pi" });
      return { tab: { tab_id: id, workspace_id: "w1" }, paneId: id };
    },
    renamePane: async () => {},
    readPane: async () => "$ ",
    getPaneInfo: async (id: string) => {
      const p = panes.get(id)!;
      const status = p.busy-- > 0 ? "working" : "idle";
      if (status === "idle" && p.started && p.mailbox) p.mailbox.finish(p.jobId!);
      return { pane_id: id, workspace_id: "w1", agent: p.agent, agent_status: status };
    },
    waitAgentStatus: async () => {},
    runInPane: async (id: string, command: string) => {
      commands.push(command);
      const p = panes.get(id)!;
      if (command.includes("pi --model")) {
        p.session = command.match(/--session '([^']+)'/)![1]!;
        assert.ok(command.startsWith("env -u PI_HERD_PRIVATE"));
        assert.match(command, /PI_HERD_WORKER=1 /);
        assert.match(command, /PI_PROGRAM_STATUS=1 /);
        assert.equal(command.match(/PI_CODING_AGENT_SESSION_DIR='([^']+)'/)![1], dirname(p.session));
        assert.equal(command.match(/PI_HERD_ROOT='([^']+)'/)![1], root);
        assert.match(command, /--extension '.*index.ts'/);
        assert.match(command, /PI_HERD_FORBID='\[\]'/);
        assert.ok(!command.includes("--no-tools") && !command.includes("--exclude-tools"));
        const dir = command.match(/PI_HERD_MAILBOX='([^']+)'/)?.[1];
        if (dir) {
          p.mailbox = openMailbox(dir);
          p.jobId = command.match(/PI_HERD_JOB='([^']+)'/)![1]!;
          assert.match(command, /--extension '.*index.ts'/);
        }
        return;
      }
      if (command === "/quit") { p.agent = ""; return; }
      kicks.push(command);
      p.started = true;
      p.mailbox?.activate(p.jobId!);
      const output = command.match(/Write your final deliverable to: (.+)/)![1]!;
      writeFileSync(output, "Safe result: check passed.");
      appendFileSync(p.session, ["user", "assistant"].map((role) => JSON.stringify({ type: "message", id: role, message: { role, content: [{ type: "text", text: "Safe result: check passed." }] } })).join("\n") + "\n");
      p.busy = 3;
    },
    sendKeys: async () => {}, closePane: async (id: string) => { panes.delete(id); },
  } as unknown as HerdrClient;
  const queue = createJobQueue();
  const monitor = createHerdMonitor({ getMaxConcurrent: () => 1, herdr: () => herdr, onComplete: () => {} });
  const statuses: Array<{ jobId: string; paneId: string; status: string }> = [];
  const setPaneStatus = monitor.setPaneStatus;
  monitor.setPaneStatus = (jobId, paneId, status) => {
    statuses.push({ jobId, paneId, status });
    setPaneStatus(jobId, paneId, status);
  };
  const modelRegistry: NonNullable<HerdRuntime["modelRegistry"]> = { find: (provider, id) => ({
    provider, id, name: id, api: "openai-completions", baseUrl: "http://localhost", reasoning: provider !== "local", input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100,
  }) };
  const runtime: HerdRuntime = { runScope, routingContext: routingFixture(["local", "codex"], task => task.startsWith("review") ? "codex" : "local"), modelRegistry, getConfig: () => config, queue, monitor, herdr: () => herdr, state: createHerdState(), localLock: createLocalStreamLock(1) };
  t.after(() => { queue.dispose(); monitor.dispose(); rmSync(root, { recursive: true, force: true }); });
  const controller = new AbortController();
  const first = await executeHerd(runtime, { action: "spawn", worker: "local", task: "edit file", owns: "src/a.ts", output: "a.md", cwd: root }, controller.signal);
  const id = first.details.jobId as string;
  controller.abort(); // admitted jobs outlive the tool signal
  assert.equal(created, 0);
  const second = await executeHerd(runtime, { action: "spawn", worker: "codex", task: "review sanitized code", after: id, output: "review.md", cwd: root });
  assert.match(first.text, /Thinking adjusted: low → off/);
  assert.match(second.text, /Thinking adjusted: max → high/);
  assert.equal(runtime.state.jobs[id]!.thinking, "off");
  assert.equal(runtime.state.jobs[second.details.jobId as string]!.thinking, "high");
  assert.equal(config.workers.codex!.thinking, "max");
  const cancelled = await executeHerd(runtime, { action: "spawn", worker: "local", task: "unused", output: "unused.md", cwd: root });
  await executeHerd(runtime, { action: "abort", jobId: cancelled.details.jobId as string });
  releaseBoot();
  await executeHerd(runtime, { action: "wait", jobId: id, timeoutMs: 10_000 });
  assert.equal(queue.get(id)!.status, "completed");
  assert.equal(created, 1);
  assert.equal(queue.get(second.details.jobId as string)!.status, "queued");
  await executeHerd(runtime, { action: "accept", jobId: id });
  await executeHerd(runtime, { action: "wait", jobId: second.details.jobId as string, timeoutMs: 10_000 });
  assert.equal(created, 2);
  assert.match(kicks[0]!, /Edit only owns=/);
  assert.match(kicks[1]!, /Report-only/);
  const normalCommands = commands.filter(c => c.includes("pi --model"));
  assert.equal(normalCommands.length, 2);
  assert.match(normalCommands[0]!, /--model 'local\/test:off'/);
  assert.match(normalCommands[1]!, /--model 'cloud\/test:high'/);
  assert.ok(normalCommands.every(c => c.includes("PI_HERD_MAILBOX=") && c.includes("PI_HERD_JOB=") && !c.includes("PI_HERD_PRIVATE=1") && !c.includes("--no-mcp")));
  assert.match(normalCommands[0]!, /PI_HERD_OWNS='\["src\/a.ts"\]'/);
  assert.match(normalCommands[1]!, /PI_HERD_OWNS='\[\]'/);
  assert.ok(normalCommands.every(c => /PI_HERD_OUTPUT='[^']+[\\/](a|review)\.md'/.test(c)));
  assert.ok(statuses.some(s => s.jobId === id && s.paneId === "w1:p1" && s.status === "idle"));
  assert.match(kicks[0]!, /herd peers/);
  assert.equal([...runtime.state.mailboxes.values()][0]!.peer(id).status, "finished");
  assert.equal(runtime.localLock.inUse(), 0);
  assert.equal(monitor.activeCount(), 0);
  const collected = await executeHerd(runtime, { action: "collect", jobId: second.details.jobId as string });
  assert.match(collected.text, /check passed/);
  const privateJob = await executeHerd(runtime, { action: "spawn", private: true, task: "Count records; return no identifiers", output: "private.md", cwd: root, waitForReply: true, timeoutMs: 10_000 });
  assert.equal(privateJob.details.status, "completed");
  assert.match(privateJob.text, /Thinking adjusted: low → off/);
  assert.ok(privateJob.text.includes(`herd steer jobId=${privateJob.details.jobId} task=`));
  assert.doesNotMatch(privateJob.text, /herd message/);
  assert.equal(privateJob.details.thinking, "off");
  assert.equal(created, 3);
  assert.match(kicks[2]!, /PRIVATE helper on an explicitly trusted executor/);
  assert.match(kicks[2]!, /customer information.*PII/);
  const privateCommand = commands.find(c => c.includes("pi --model") && c.includes("PI_HERD_PRIVATE=1"))!;
  assert.ok(!privateCommand.includes("--no-mcp"), "private routing must not disable MCP");
  assert.ok(!privateCommand.includes("PI_HERD_MAILBOX=") && !privateCommand.includes("PI_HERD_JOB="));
  assert.match(privateCommand, /PI_HERD_OWNS='\[\]'/);
  assert.match(privateCommand, /PI_HERD_OUTPUT='[^']+[\\/]private\.md'/);
  const privateStatuses = statuses.filter(s => s.jobId === privateJob.details.jobId);
  assert.ok(privateStatuses.some(s => s.status === "working" && s.paneId === "w1:p3"));
  assert.ok(privateStatuses.some(s => s.status === "idle" && s.paneId === "w1:p3"));
  assert.ok(!kicks[2]!.includes("herd peers"));
  const forced = await executeHerd(runtime, { action: "spawn", private: true, worker: "codex", model: "evil/model", thinking: "max", task: "Synthetic private operation", output: "forced.md", cwd: root, waitForReply: true, timeoutMs: 10_000 });
  assert.equal(forced.details.status, "completed");
  assert.equal(runtime.state.jobs[forced.details.jobId as string]!.private, true);
  assert.equal(runtime.state.jobs[forced.details.jobId as string]!.model, "local/test");
  const sendKeysCalls: Array<{ paneId: string; keys: string[] }> = [];
  const origSendKeys = herdr.sendKeys;
  herdr.sendKeys = async (paneId: string, keys: string[], signal?: AbortSignal) => {
    sendKeysCalls.push({ paneId, keys });
    return origSendKeys(paneId, keys, signal);
  };
  const abortedDone = await executeHerd(runtime, { action: "abort", jobId: forced.details.jobId as string });
  assert.deepEqual(abortedDone.details.aborted, []);
  assert.equal(sendKeysCalls.filter(c => c.keys.includes("Escape")).length, 0);
  await assert.rejects(executeHerd(runtime, { action: "spawn", worker: "local", task: "x", output: "a.md" }), /unique output/);
});
