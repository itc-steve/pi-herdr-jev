import "./test-env.ts";
import { it } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeHerd, type HerdRuntime } from "../src/herd/actions.ts";
import { createJobQueue } from "../src/herd/queue.ts";
import { createHerdMonitor } from "../src/herd/monitor.ts";
import { createLocalStreamLock } from "../src/local-lock.ts";
import { createMailbox } from "../src/herd/mailbox.ts";
import { acceptedJobIds, readJournal } from "../src/journal.ts";
import { formatHerdResultMessage, type JobHandle } from "../src/herd/boot.ts";

function sessionLine(role: "user" | "assistant", text: string): string {
  return JSON.stringify({ type: "message", message: { role, content: [{ type: "text", text }] } }) + "\n";
}

async function settledRuntime(t: { after: (fn: () => void) => void }, pane: { missing?: boolean; agent?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "herd-continue-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "run", "sessions"), { recursive: true });
  writeFileSync(join(root, "run", "meta.json"), JSON.stringify({ id: "run", name: "run", createdAt: "", projectDir: root }));
  const sessionFile = join(root, "run", "sessions", "job.jsonl");
  writeFileSync(sessionFile, sessionLine("user", "first") + sessionLine("assistant", "done"));
  const submitted: string[] = [];
  let workingReads = 0;
  let submittedTask = false;
  const herdr = {
    kind: "herdr",
    getPaneInfo: async () => {
      if (pane.missing) return null;
      if (!submittedTask) return { pane_id: "t2", agent: pane.agent ?? "pi", agent_status: "idle" };
      workingReads += 1;
      return { pane_id: "t2", agent: "pi", agent_status: workingReads <= 2 ? "working" : "idle" };
    },
    runInPane: async (_pane: string, task: string) => {
      submitted.push(task);
      submittedTask = true;
      appendFileSync(sessionFile, sessionLine("user", task) + sessionLine("assistant", "continued"));
    },
  };
  const queue = createJobQueue();
  const queued = queue.enqueue({
    id: "job", group: "g", maxConcurrent: 1, cwd: root, owns: [], after: [], run: async () => {},
  });
  await queued.finished;
  const monitor = createHerdMonitor({ getMaxConcurrent: () => 1, herdr: () => herdr as never, onComplete: () => {} });
  const runtime = {
    runScope: { projectDir: root, sessionId: "s" },
    getConfig: () => ({ private: { enabled: true }, defaults: { timeoutMs: 8_000 }, think: [], do: [], sessionDir: root }),
    state: {
      jobs: { job: { jobId: "job", paneId: pane.missing ? "" : "t2", sessionFile, private: false, local: false, model: "cloud/test", thinking: "off", role: "do", label: "job", runId: "run" } },
      activeMonitors: new Set<string>(),
      mailboxes: new Map(),
    },
    queue,
    monitor,
    localLock: createLocalStreamLock(1),
    herdr: () => herdr,
  } as unknown as HerdRuntime;
  return { runtime, queue, submitted, sessionFile, root, herdr };
}

it("parent steer continues a settled job on its live pane and reuses the session", { timeout: 20_000 }, async (t) => {
  const { runtime, queue, submitted } = await settledRuntime(t);
  const result = await executeHerd(runtime, { action: "steer", jobId: "job", task: "Keep going" });
  assert.match(result.text, /Continued job/);
  await queue.get("job")!.finished;
  assert.deepEqual(submitted, ["Keep going"]);
  assert.equal(queue.get("job")!.status, "completed");
  assert.equal((queue.get("job")!.result as { text?: string })?.text, "continued");
});

it("continuation keeps its admitted capacity and background timeout", async (t) => {
  const { runtime, queue, herdr } = await settledRuntime(t);
  queue.get("job")!.maxConcurrent = 2;
  const reserveSlot = runtime.monitor.reserveSlot;
  let slotMax: number | undefined;
  runtime.monitor.reserveSlot = async (signal, meta) => {
    slotMax = meta?.slotMax;
    return reserveSlot(signal, meta);
  };
  const getPaneInfo = herdr.getPaneInfo;
  herdr.getPaneInfo = async () => {
    const pane = await getPaneInfo();
    return pane?.agent_status === "working" ? { ...pane, agent_status: "blocked" } : pane;
  };
  await executeHerd(runtime, { action: "steer", jobId: "job", task: "Continue", timeoutMs: 1 });
  await queue.get("job")!.finished;
  assert.equal(slotMax, 2);
  assert.equal(queue.get("job")!.status, "completed");
});

it("parent message to a settled job continues the live session instead of dropping the note", { timeout: 20_000 }, async (t) => {
  const { runtime, queue, submitted } = await settledRuntime(t);
  const result = await executeHerd(runtime, { action: "message", jobId: "job", text: "Fix the assertion" });
  assert.match(result.text, /Continued job/);
  await queue.get("job")!.finished;
  assert.deepEqual(submitted, ["Fix the assertion"]);
  assert.equal(queue.get("job")!.status, "completed");
});

it("refuses to continue when the worker pane is gone", async (t) => {
  const { runtime, queue } = await settledRuntime(t, { missing: true });
  await assert.rejects(executeHerd(runtime, { action: "steer", jobId: "job", task: "Keep going" }), /pane is gone/);
  assert.equal(queue.get("job")!.status, "completed");
});

it("settled parent messages retain mailbox privacy and byte-length validation", async (t) => {
  const { runtime, queue, submitted } = await settledRuntime(t);
  for (const text of ["[PRIVATE:secret]", `ghp_${"Q".repeat(36)}`, "é".repeat(2049), "   "]) {
    await assert.rejects(executeHerd(runtime, { action: "message", jobId: "job", text }), /Private content|bytes|empty/);
    assert.equal(queue.get("job")!.status, "completed");
  }
  assert.deepEqual(submitted, []);
});

for (const status of ["completed", "accepted", "failed"] as const) {
  it(`explicit private messages cannot resume a ${status} public job`, async t => {
    const { runtime, queue, root, submitted } = await settledRuntime(t);
    if (status === "accepted") await executeHerd(runtime, { action: "accept", jobId: "job" });
    else queue.get("job")!.status = status;
    const job = queue.get("job")!;
    const finished = job.finished;
    const journal = readJournal(join(root, "run"));
    const acceptance = acceptedJobIds(join(root, "run"));
    const error = await executeHerd(runtime, {
      action: "message", jobId: "job", private: true,
      text: "Inspect confidential records by reference and report only counts.",
    }).then(() => undefined, error => error);
    await job.finished;
    assert.match(error?.message ?? "", /spawn.*private=true/i);
    assert.deepEqual(submitted, []);
    assert.equal(job.status, status);
    assert.equal(job.finished, finished);
    assert.equal(job.held, false);
    assert.equal(runtime.state.jobs.job!.private, false);
    assert.equal(runtime.state.activeMonitors.size, 0);
    assert.equal(runtime.monitor.listJobs().length, 0);
    assert.deepEqual(readJournal(join(root, "run")), journal);
    assert.deepEqual(acceptedJobIds(join(root, "run")), acceptance);
  });
}

it("journal failure leaves acceptance and the settled worker untouched", async (t) => {
  const { runtime, queue, root, submitted } = await settledRuntime(t);
  await executeHerd(runtime, { action: "accept", jobId: "job" });
  const path = join(root, "run", "journal.jsonl");
  rmSync(path);
  mkdirSync(path);
  await assert.rejects(executeHerd(runtime, { action: "steer", jobId: "job", task: "Continue" }), /Could not record continuation/);
  assert.equal(queue.get("job")!.status, "accepted");
  assert.deepEqual(submitted, []);
});

it("cancellation during the pane check does not admit a continuation", async (t) => {
  const { runtime, queue, herdr, submitted } = await settledRuntime(t);
  const controller = new AbortController();
  const getPaneInfo = herdr.getPaneInfo;
  herdr.getPaneInfo = async () => { controller.abort(); return getPaneInfo(); };
  await assert.rejects(executeHerd(runtime, { action: "steer", jobId: "job", task: "Continue" }, controller.signal), /abort/i);
  assert.equal(queue.get("job")!.status, "completed");
  assert.deepEqual(submitted, []);
});

it("continuation revokes durable acceptance and requires a new acceptance event", async (t) => {
  const { runtime, queue, root } = await settledRuntime(t);
  await executeHerd(runtime, { action: "accept", jobId: "job" });
  assert.deepEqual(acceptedJobIds(join(root, "run")), ["job"]);
  await executeHerd(runtime, { action: "steer", jobId: "job", task: "Correct the result" });
  assert.deepEqual(acceptedJobIds(join(root, "run")), []);
  await queue.get("job")!.finished;
  await executeHerd(runtime, { action: "accept", jobId: "job" });
  assert.equal(readJournal(join(root, "run")).filter(e => e.status === "accepted").length, 2);
});

for (const cleanupFails of [false, true]) {
  it(`failed continuation ${cleanupFails ? "holds reservations when cleanup fails" : "closes the worker before releasing reservations"}`, async (t) => {
    const { runtime, queue, herdr } = await settledRuntime(t);
    runtime.state.jobs.job!.local = true;
    let closed = false;
    const core = {
      ...herdr, kind: "core",
      runInPane: async () => { throw new Error("Lost submission reply"); },
      closePane: async () => {
        assert.equal(queue.get("job")!.held, true);
        if (cleanupFails) throw new Error("Close failed");
        closed = true;
      },
    };
    runtime.herdr = () => core as never;
    await executeHerd(runtime, { action: "steer", jobId: "job", task: "Continue" });
    await queue.get("job")!.finished;
    assert.equal(closed, !cleanupFails);
    assert.equal(queue.get("job")!.status, cleanupFails ? "blocked" : "failed");
    assert.equal(queue.get("job")!.held, cleanupFails);
    assert.equal(runtime.localLock.inUse(), cleanupFails ? 1 : 0);
    assert.equal(runtime.monitor.listJobs().length, cleanupFails ? 1 : 0);
  });
}

it("a second steer cannot bypass a continuation waiting for its local seat", async (t) => {
  const { runtime, queue, submitted } = await settledRuntime(t);
  runtime.state.jobs.job!.local = true;
  await runtime.localLock.acquire("other");
  await executeHerd(runtime, { action: "steer", jobId: "job", task: "First continuation" });
  assert.equal(queue.get("job")!.status, "running");
  try {
    await assert.rejects(executeHerd(runtime, { action: "steer", jobId: "job", task: "Second continuation" }), /waiting for dispatch/);
  } finally {
    queue.abort("job");
    await queue.get("job")!.finished;
    runtime.localLock.release("other");
  }
  assert.deepEqual(submitted, []);
  assert.equal(queue.get("job")!.held, false);
});

for (const report of ["updated", "unchanged", "missing"] as const) {
  it(`continuation preserves its output contract: ${report} report`, async (t) => {
    const { runtime, queue, root, herdr } = await settledRuntime(t);
    const outputPath = join(root, "run", "report.md");
    if (report !== "missing") writeFileSync(outputPath, "old report");
    runtime.state.jobs.job!.outputPath = outputPath;
    const getConfig = runtime.getConfig;
    runtime.getConfig = () => ({ ...getConfig(), defaults: { ...getConfig().defaults, timeoutMs: 800 } });
    runtime.herdr = () => ({
      ...herdr, kind: "core",
      closePane: async () => {},
      runInPane: async (pane: string, task: string) => {
        await herdr.runInPane(pane, task);
        if (report === "updated") writeFileSync(outputPath, "new report"); // Same length is still a fresh report.
      },
    }) as never;
    await executeHerd(runtime, { action: "steer", jobId: "job", task: "Update report" });
    await queue.get("job")!.finished;
    assert.equal(queue.get("job")!.status, report === "updated" ? "completed" : "failed");
    if (report === "updated") {
      const result = queue.get("job")!.result as { text: string; handle: JobHandle };
      assert.equal(result.handle.outputPath, outputPath);
      const pointer = formatHerdResultMessage({ ...result.handle, status: "done", reply: result.text });
      assert.match(pointer, /output: .*report.md/);
      assert.doesNotMatch(pointer, /── reply ──/);
    }
  });
}

it("peer notes still do not restart a finished worker", async (t) => {
  const { runtime, root } = await settledRuntime(t);
  const box = createMailbox(join(root, "mail"));
  box.register("job", "Job");
  box.register("peer", "Peer");
  box.activate("peer");
  box.finish("job");
  const child = { ...runtime, workerMailbox: { box, jobId: "peer" } };
  const sent = await executeHerd(child, { action: "message", jobId: "job", text: "Too late" });
  assert.equal(sent.details.status, "recipient-finished");
});
