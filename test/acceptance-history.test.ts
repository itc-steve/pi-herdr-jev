import "./test-env.ts";
import { runScope } from "./run-scope.ts";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import type { HerdRuntime } from "../src/herd/actions.ts";
import type { ManagedJob } from "../src/types.ts";

const originalHome = process.env[process.platform === "win32" ? "USERPROFILE" : "HOME"];
const home = mkdtempSync(join(tmpdir(), "herd-acceptance-"));
process.env[process.platform === "win32" ? "USERPROFILE" : "HOME"] = home;
const { executeHerd } = await import("../src/herd/actions.ts");
const { createJobQueue } = await import("../src/herd/queue.ts");
const { createRun } = await import("../src/runs.ts");
const journal = await import("../src/journal.ts");
after(() => {
  if (originalHome === undefined) delete process.env[process.platform === "win32" ? "USERPROFILE" : "HOME"];
  else process.env[process.platform === "win32" ? "USERPROFILE" : "HOME"] = originalHome;
  rmSync(home, { recursive: true, force: true });
});

const completion = (jobId: string) => ({ jobId, model: "m", thinking: "low", role: "do" as const, taskPreview: "synthetic task", status: "ok" as const, finishedAt: new Date().toISOString() });
function fixture() {
  const sessionDir = mkdtempSync(join(home, "session-"));
  const { runId, runDir } = createRun(sessionDir, "acceptance", undefined, runScope);
  const queue = createJobQueue();
  const jobs: Record<string, ManagedJob> = {};
  const runtime = { runScope, getConfig: () => ({ sessionDir }), queue, state: { jobs } } as unknown as HerdRuntime;
  const enqueue = (id: string, after: string[] = [], run = async () => {}) => {
    jobs[id] = { jobId: id, runId, sessionFile: join(runDir, "sessions", `${id}.jsonl`) } as ManagedJob;
    return queue.enqueue({ id, after, group: "test", maxConcurrent: 1, cwd: home, owns: [], run });
  };
  return { runtime, queue, enqueue, runId, runDir, sessionDir };
}

const accepted = journal.acceptedJobIds;

test("legacy completion is not acceptance; malformed records cannot count or crash", () => {
  const f = fixture();
  journal.appendJournal(f.runDir, completion("legacy"));
  const path = journal.journalPath(f.runDir);
  writeFileSync(path, readFileSync(path, "utf8") + ["null", "[]", "true", "1", '"text"', "{bad", JSON.stringify({ status: "accepted", jobId: "fake" }), JSON.stringify({ ...completion("bad"), idx: 4, status: "accepted", jobId: 42 })].join("\n") + "\n");
  assert.deepEqual(journal.completedJobIds(f.runDir), ["legacy"]);
  assert.deepEqual(accepted(f.runDir), []);
  assert.equal(journal.readJournal(f.runDir).length, 1);
});

test("acceptance is persisted before releasing dependents, idempotent, and sticky after late completion", async () => {
  const f = fixture();
  const first = f.enqueue("first");
  await first.finished;
  let observed: string[] = [];
  const dependent = f.enqueue("dependent", ["first"], async () => { observed = accepted(f.runDir); });
  // Changing the active run must not redirect the first job's acceptance.
  createRun(f.sessionDir, "other", undefined, runScope);
  const originalConfig = f.runtime.getConfig;
  f.runtime.getConfig = () => ({ sessionDir: join(home, "changed-store") }) as ReturnType<HerdRuntime["getConfig"]>;
  await executeHerd(f.runtime, { action: "accept", jobId: "first" });
  await dependent.finished;
  assert.deepEqual(observed, ["first"]);
  const before = readFileSync(journal.journalPath(f.runDir), "utf8");
  await executeHerd(f.runtime, { action: "accept", jobId: "first" });
  assert.equal(readFileSync(journal.journalPath(f.runDir), "utf8"), before);
  const entry = journal.readJournal(f.runDir)[0]!;
  assert.equal(entry.status, "accepted");
  assert.ok(!JSON.stringify(entry).includes("synthetic task"));
  journal.appendJournal(f.runDir, completion("first"));
  assert.deepEqual(accepted(f.runDir), ["first"]);
  assert.deepEqual(journal.completedJobIds(f.runDir), ["first"]);
  journal.appendJournal(f.runDir, completion("unaccepted"));
  f.runtime.getConfig = originalConfig;
  const result = await executeHerd(f.runtime, { action: "journal", run: f.runId });
  assert.match(result.text, /accepted: first/);
  assert.match(result.text, /completed.unaccepted: unaccepted/);
  assert.match(result.text, /skip only accepted goals/);
});

test("journal write failure leaves completion and dependency held with a safe retryable error", async () => {
  const f = fixture();
  const first = f.enqueue("first");
  await first.finished;
  const dependent = f.enqueue("dependent", ["first"]);
  const path = journal.journalPath(f.runDir);
  rmSync(path);
  mkdirSync(path);
  await assert.rejects(executeHerd(f.runtime, { action: "accept", jobId: "first" }), error => {
    assert.match((error as Error).message, /Could not record acceptance/);
    assert.ok(!(error as Error).message.includes(home));
    return true;
  });
  assert.equal(first.status, "completed");
  assert.equal(dependent.status, "queued");
  rmSync(path, { recursive: true });
  await executeHerd(f.runtime, { action: "accept", jobId: "first" });
  await dependent.finished;
  assert.equal(first.status, "accepted");
});

test("append failure cannot release dependents or expose the underlying error", async (t) => {
  const f = fixture();
  const first = f.enqueue("first");
  await first.finished;
  const dependent = f.enqueue("dependent", ["first"]);
  const append = t.mock.method(fs, "appendFileSync", () => { throw new Error(`storage detail ${home}`); });
  syncBuiltinESMExports();
  try {
    await assert.rejects(executeHerd(f.runtime, { action: "accept", jobId: "first" }), error => {
      assert.match((error as Error).message, /Could not record acceptance/);
      assert.ok(!(error as Error).message.includes(home));
      assert.ok(!(error as Error).message.includes("storage detail"));
      return true;
    });
    assert.equal(first.status, "completed");
    assert.equal(dependent.status, "queued");
    assert.deepEqual(accepted(f.runDir), []);
  } finally {
    append.mock.restore();
    syncBuiltinESMExports();
  }
  await executeHerd(f.runtime, { action: "accept", jobId: "first" });
  await dependent.finished;
  assert.deepEqual(accepted(f.runDir), ["first"]);
});

test("unknown historical, running, failed, aborted, blocked and queued jobs cannot be journal-accepted", async () => {
  const f = fixture();
  journal.appendJournal(f.runDir, completion("historical"));
  const job = f.enqueue("job");
  await job.finished;
  for (const status of ["queued", "running", "failed", "aborted", "blocked"] as const) {
    job.status = status;
    await assert.rejects(executeHerd(f.runtime, { action: "accept", jobId: "job" }), /must be completed/);
  }
  await assert.rejects(executeHerd(f.runtime, { action: "accept", jobId: "historical" }), /must be completed/);
  assert.deepEqual(accepted(f.runDir), []);
});

test("acceptance survives an interrupted journal tail without a newline", async () => {
  const f = fixture();
  const first = f.enqueue("first");
  await first.finished;
  writeFileSync(journal.journalPath(f.runDir), '{"interrupted":');
  await executeHerd(f.runtime, { action: "accept", jobId: "first" });
  assert.deepEqual(accepted(f.runDir), ["first"]);
  assert.equal(first.status, "accepted");
});

test("history deduplicates acceptance and rejects malformed required metadata", () => {
  const f = fixture();
  const valid = { ...completion("accepted"), status: "accepted", idx: 0 };
  const invalid = [null, [], { ...valid, jobId: "" }, { ...valid, idx: -1 }, { ...valid, finishedAt: null }, { ...valid, model: {} }, { ...valid, role: "invalid" }];
  writeFileSync(journal.journalPath(f.runDir), [valid, ...invalid, valid].map(e => JSON.stringify(e)).join("\n"));
  assert.deepEqual(accepted(f.runDir), ["accepted"]);
  assert.equal(journal.readJournal(f.runDir).length, 2);
});
