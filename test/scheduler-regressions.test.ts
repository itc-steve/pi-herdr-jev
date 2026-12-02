import "./test-env.ts";
import { runScope } from "./run-scope.ts";
import { it } from "node:test";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { mkdtempSync, mkdirSync, symlinkSync, rmSync, appendFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJobQueue, JobCleanupError } from "../src/herd/queue.ts";
import { createHerdMonitor } from "../src/herd/monitor.ts";
import { pathsOverlap } from "../src/lanes.ts";
import { routingFixture } from "./jev-fixture.ts";
import { enqueueSpawn, waitForQueuedJob } from "../src/herd/enqueue.ts";
import { parseHerdConfig } from "../src/config.ts";
import { createRun } from "../src/runs.ts";
import { createHerdState } from "../src/state.ts";
import { createLocalStreamLock } from "../src/local-lock.ts";
import { openMailbox } from "../src/herd/mailbox.ts";
import type { HerdRuntime } from "../src/herd/actions.ts";
import type { HerdrClient } from "../src/herdr/client.ts";

const tick = () => new Promise<void>(r => setImmediate(r));

it("parent timer budgets reject overflow before routing or starting a wait", async () => {
  for (const timeoutMs of [2_147_483_648, Number.MAX_SAFE_INTEGER, 0, -1, 1.5, NaN, Infinity]) {
    await assert.rejects(waitForQueuedJob(Promise.resolve(), timeoutMs), /timeoutMs must be a positive integer/);
    await assert.rejects(enqueueSpawn({} as HerdRuntime, { action: "spawn", task: "synthetic", timeoutMs }), /timeoutMs must be a positive integer/);
  }
  assert.equal(await waitForQueuedJob(Promise.resolve(), 2_147_483_647), true);
});

for (const mode of ["blocking", "dependency", "async"] as const) it(`short ${mode} parent budget never shrinks background boot/stall deadlines`, async () => {
  const root = mkdtempSync(join(tmpdir(), "scheduler-timeout-"));
  const config = parseHerdConfig({ sessionDir: root, workers: { local: { model: "local/test", thinking: "off", preflight: false } } });
  createRun(root, "timeout", undefined, runScope);
  const queue = createJobQueue();
  let env: Record<string, string> = {};
  let stopped = false;
  let submitted = false;
  let postSubmitReads = 0;
  const herdr = {
    kind: "core",
    createWorkerTerminal: async (options: { env: Record<string, string> }, signal: AbortSignal) => {
      env = options.env;
      await new Promise(r => setTimeout(r, 70));
      signal.throwIfAborted();
      return { address: "t-fake" };
    },
    getPaneInfo: async (_id: string, signal?: AbortSignal) => {
      if (submitted && postSubmitReads++ > 0) {
        await new Promise(r => setTimeout(r, 70));
        signal?.throwIfAborted();
      }
      return { pane_id: "t-fake", state: stopped ? "finished" : "live", agent: "pi", agent_status: submitted && postSubmitReads === 1 ? "working" : "idle" };
    },
    runInPane: async () => {
      const mailbox = openMailbox(env.PI_HERD_MAILBOX!);
      mailbox.activate(env.PI_HERD_JOB!);
      await new Promise(r => setTimeout(r, 70));
      writeFileSync(env.PI_HERD_OUTPUT!, "synthetic result");
      appendFileSync(join(env.PI_CODING_AGENT_SESSION_DIR!, `${env.PI_HERD_JOB}.jsonl`), ["user", "assistant"].map(role => JSON.stringify({ type: "message", message: { role, content: [{ type: "text", text: "synthetic result" }] } })).join("\n") + "\n");
      mailbox.finish(env.PI_HERD_JOB!);
      submitted = true;
    },
    closePane: async () => { stopped = true; },
  } as unknown as HerdrClient;
  const monitor = createHerdMonitor({ getMaxConcurrent: () => 1, herdr: () => herdr, onComplete: () => {} });
  const runtime = { runScope, getConfig: () => config, queue, monitor, herdr: () => herdr, state: createHerdState(), localLock: createLocalStreamLock(1), routingContext: routingFixture(["local"]), modelRegistry: { find: (provider: string, id: string) => ({ provider, id, reasoning: false }) } } as unknown as HerdRuntime;
  try {
    if (mode === "dependency") {
      const dependency = queue.enqueue({ id: "dependency", cwd: root, owns: [], group: "other", maxConcurrent: 1, after: [], run: async () => {} });
      await dependency.finished;
    }
    const result = await enqueueSpawn(runtime, { action: "spawn", task: "Synthetic test", output: "result.md", cwd: root, timeoutMs: 10, waitForReply: mode !== "async", after: mode === "dependency" ? "dependency" : undefined });
    const job = queue.get(result.details.jobId as string)!;
    if (mode !== "async") assert.ok("timedOut" in result.details && result.details.timedOut);
    if (mode === "dependency") {
      assert.equal(job.status, "queued");
      await new Promise(r => setTimeout(r, 30));
      queue.accept("dependency");
    }
    await job.finished;
    assert.equal(job.status, "completed", job.error ?? "background job must complete");
    assert.equal(stopped, false);
    assert.equal(monitor.activeCount(), 0);
  } finally { queue.dispose(); monitor.dispose(); rmSync(root, { recursive: true, force: true }); }
});

it("native directory, nested cwd and case ownership conflicts preserve siblings", async () => {
  const root = mkdtempSync(join(tmpdir(), "scheduler-paths-"));
  const queue = createJobQueue();
  const add = (id: string, cwd: string, owns: string[]) => queue.enqueue({ id, cwd, owns, group: id, maxConcurrent: 8, after: [], run: async () => { throw new JobCleanupError("held"); } });
  try {
    add("writer", root, ["src"]);
    await tick();
    assert.equal(add("child", root, ["src/herd/a.ts"]).status, "queued");
    assert.equal(add("sibling", root, ["src-other/a.ts"]).status, "running");
    assert.equal(add("review", join(root, "src"), []).status, "queued");
    assert.equal(add("unrelated", root + "-other", ["src/a.ts"]).status, "running");
    if (process.platform === "win32") {
      assert.equal(add("case", root.toUpperCase(), ["SRC/NEW.ts"]).status, "queued");
      assert.equal(pathsOverlap("C:\\repo\\src", "c:/REPO/src/new.ts"), true);
      assert.equal(pathsOverlap("C:/repo", "D:/repo"), false);
    }
    if (process.platform !== "win32") assert.equal(pathsOverlap("src", "SRC/file.ts"), false);
    assert.equal(pathsOverlap(root, join(root, "a")), true);
    assert.equal(queue.get("writer")!.held, true);
  } finally { queue.dispose(); rmSync(root, { recursive: true, force: true }); }
});

it("in-root aliases and missing descendants share canonical held reservations", async () => {
  const root = mkdtempSync(join(tmpdir(), "scheduler-alias-"));
  const queue = createJobQueue();
  const add = (id: string, owns: string[]) => queue.enqueue({ id, cwd: root, owns, group: id, maxConcurrent: 8, after: [], run: async () => { throw new JobCleanupError("held"); } });
  try {
    mkdirSync(join(root, "src"));
    symlinkSync(join(root, "src"), join(root, "alias"), process.platform === "win32" ? "junction" : "dir");
    add("alias", ["alias/new"]);
    await tick();
    // Changing the alias must not release the original live worker's reservation.
    rmSync(join(root, "alias"));
    mkdirSync(join(root, "other"));
    symlinkSync(join(root, "other"), join(root, "alias"), process.platform === "win32" ? "junction" : "dir");
    assert.equal(add("real", ["src/new/file.ts"]).status, "queued");
    assert.equal(add("sibling", ["src/other"]).status, "running");
    queue.releaseBlocked("alias");
    assert.equal(queue.get("real")!.status, "running");
  } finally { queue.dispose(); rmSync(root, { recursive: true, force: true }); }
});

it("monitor grant then abort pumps the next waiter without external releases", async () => {
  const monitor = createHerdMonitor({ getMaxConcurrent: () => 1, herdr: () => null, onComplete: () => {} });
  const ac = new AbortController();
  try {
    const first = await monitor.reserveSlot(undefined, { model: "test", jobId: "same" });
    const canceled = monitor.reserveSlot(ac.signal, { model: "test", jobId: "same" });
    const rejected = assert.rejects(canceled, /Aborted/);
    const third = monitor.reserveSlot(undefined, { model: "test", jobId: "same" });
    void third.catch(() => {}); // Dispose also rejects pending tickets on an assertion failure.
    monitor.releaseTicket(first);
    ac.abort();
    await rejected;
    await tick();
    assert.equal(monitor.activeCount(), 1);
    assert.equal(monitor.listJobs().filter(j => j.status === "queued").length, 0);
    monitor.releaseTicket(await third);
    assert.equal(monitor.activeCount(), 0);
  } finally { monitor.dispose(); }
});

it("monitor removes waiter listeners on successful grant and cancellation", async () => {
  const monitor = createHerdMonitor({ getMaxConcurrent: () => 1, herdr: () => null, onComplete: () => {} });
  const ac = new AbortController();
  const original = AbortSignal.any;
  let combined: AbortSignal | undefined;
  AbortSignal.any = signals => { combined = original(signals); return combined; };
  try {
    const first = await monitor.reserveSlot(undefined, { model: "test", jobId: "same" });
    const pending = monitor.reserveSlot(ac.signal, { model: "test", jobId: "same" });
    assert.equal(getEventListeners(combined!, "abort").length, 1);
    monitor.releaseTicket(first);
    const ticket = await pending;
    assert.equal(getEventListeners(combined!, "abort").length, 0);
    monitor.releaseTicket(ticket);
    const held = await monitor.reserveSlot(undefined, { model: "test", jobId: "same" });
    const canceled = monitor.reserveSlot(ac.signal, { model: "test", jobId: "same" });
    ac.abort();
    await assert.rejects(canceled, /Aborted/);
    assert.equal(getEventListeners(combined!, "abort").length, 0);
    assert.equal(monitor.activeCount(), 1);
    monitor.releaseTicket(held);
  } finally { AbortSignal.any = original; monitor.dispose(); }
});
