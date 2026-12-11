import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import { cpSync, existsSync, linkSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertFixture, assertOptIn, runReleaseSmoke, type HostCall } from "./live-release-smoke.ts";

function fixture(t: { after: (fn: () => void) => void }) {
  const cwd = mkdtempSync(join(tmpdir(), "herd-release-offline-"));
  cpSync(new URL("./fixtures/release-smoke/", import.meta.url), cwd, { recursive: true });
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}
const budgets = { totalMs: 2_000, callMs: 100, pollMs: 1, holdMs: 2 };
function fakeHost(cwd: string, fault = "") {
  const calls: Record<string, unknown>[] = [];
  const jobs: { jobId: string; status: string; held: boolean; waitReason?: string }[] = [];
  const runDir = join(cwd, "handoff");
  let closed = 0;
  const result = (details = {}, text = "ok", isError = false) => ({ details, content: [{ type: "text", text }], isError });
  const call: HostCall = async (name, args) => {
    calls.push({ name, ...args });
    if (fault === "refusal") return result({}, "approval hook refused", true);
    if (fault === "soft") return result({ error: true }, "auth refused");
    if (name === "herdr") return result({ pane_id: "parent" });
    if (args.action === "run") { mkdirSync(runDir); return result({ runId: "smoke", runDir }); }
    if (args.action === "spawn") {
      const jobId = `job${jobs.length}`;
      if (jobs.length < 2) {
        const letter = jobs.length ? "b" : "a";
        assert.equal(args.owns, `${letter}.txt`);
        assert.equal(args.after, undefined, "Writers are independent");
        writeFileSync(join(cwd, `${letter}.txt`), `${letter.toUpperCase()}\n`);
        writeFileSync(join(runDir, String(args.output)), `${letter.toUpperCase()}-OK\n`);
        if (letter === "a" && fault === "linked-writer") linkSync(join(cwd, "a.txt"), join(runDir, "writer-alias"));
        if (letter === "a" && fault === "linked-artifact") linkSync(join(runDir, "a.md"), join(runDir, "artifact-alias"));
        jobs.push({ jobId, status: fault === "stuck" ? "queued" : "completed", held: false });
      } else {
        assert.equal(args.after, "job0,job1");
        assert.equal(args.owns, undefined, "Reviewer is report-only");
        jobs.push({ jobId, status: "queued", held: false, waitReason: "parent acceptance required" });
      }
      return result({ jobId, private: false });
    }
    if (args.action === "accept") {
      const target = jobs.find(j => j.jobId === args.jobId)!;
      target.status = "accepted";
      if (jobs[2]?.status === "queued" && (jobs.slice(0, 2).every(j => j.status === "accepted") || fault === "early")) {
        jobs[2].status = "completed";
        writeFileSync(join(runDir, "review.md"), "REVIEW-OK\n");
        if (fault === "linked-review") linkSync(join(runDir, "review.md"), join(runDir, "review-alias"));
      }
    }
    if (args.action === "close") closed++;
    if (args.action === "status") {
      const snapshot = structuredClone(jobs);
      const phase = !jobs.length ? "idle" : closed === jobs.length ? "closed" : snapshot[2]?.status === "accepted" ? "final" : "running";
      const seats = { local: fault === `${phase}-local` ? 1 : 0, model: fault === `${phase}-model` ? 1 : 0 };
      if ((fault === "leak" && snapshot[2]?.status === "accepted") || (fault === "closed-queue" && phase === "closed")) snapshot[2].held = true;
      return result({ jobs: snapshot, seats: fault === "missing-seats" ? undefined : seats });
    }
    return result({ jobId: args.jobId });
  };
  return { call, calls };
}

test("opt-in, real TUI, parent-only and pristine synthetic fixture guards", t => {
  assert.throws(() => assertOptIn({}, "tui"), /explicitly/);
  assert.throws(() => assertOptIn({ PI_HERD_RELEASE_SMOKE: "1", PI_HERD_WORKER: "1" }, "tui"), /never a worker/);
  assert.throws(() => assertOptIn({ PI_HERD_RELEASE_SMOKE: "1" }, "print"), /real supported/);
  assertOptIn({ PI_HERD_RELEASE_SMOKE: "1" }, "tui");
  const cwd = fixture(t);
  assertFixture(cwd);
  writeFileSync(join(cwd, "AGENTS.md"), "not the public fixture\n");
  assert.throws(() => assertFixture(cwd), /public fixture/);
  writeFileSync(join(cwd, "unrelated.txt"), "not fixture");
  assert.throws(() => assertFixture(cwd), /isolated/);
});

test("driver checks completed-but-unaccepted, one accepted, both accepted, final release and scoped close", async t => {
  const cwd = fixture(t);
  const host = fakeHost(cwd);
  const evidence = await runReleaseSmoke(host.call, cwd, undefined, budgets);
  assert.equal(evidence.passed, true);
  assert.deepEqual(evidence.jobs, ["job0", "job1", "job2"]);
  assert.match(JSON.stringify(evidence.checks), /0\/2.*1\/2.*zero held/);
  assert.deepEqual(host.calls.filter(c => c.action === "close").map(c => c.jobId), ["job0", "job1", "job2"]);
  assert(!host.calls.some(c => c.all || ["run", "send", "stop"].includes(String(c.action)) && c.name === "herdr"));
});

for (const [fault, message] of [["early", /only 1 accepted/], ["leak", /leaked a reservation/], ["refusal", /approval hook refused/], ["soft", /auth refused/], ["linked-writer", /Multiple links/], ["linked-artifact", /Multiple links/], ["linked-review", /Multiple links/]] as const) {
  test(`driver fails honestly on ${fault}, never closes work on failure`, async t => {
    const cwd = fixture(t);
    const host = fakeHost(cwd, fault);
    await assert.rejects(runReleaseSmoke(host.call, cwd, undefined, budgets), message);
    assert.equal(JSON.parse(readFileSync(join(cwd, "smoke-evidence.json"), "utf8")).passed, false);
    assert(!host.calls.some(c => c.action === "close"));
  });
}

for (const phase of ["idle", "final", "closed"]) {
  for (const seat of ["local", "model"]) {
    test(`${phase} ${seat} seat leak fails even when every queue reservation is released`, async t => {
      const cwd = fixture(t);
      const host = fakeHost(cwd, `${phase}-${seat}`);
      await assert.rejects(runReleaseSmoke(host.call, cwd, undefined, budgets), new RegExp(`zero ${seat} seats`));
      assert.equal(JSON.parse(readFileSync(join(cwd, "smoke-evidence.json"), "utf8")).passed, false);
      assert.equal(host.calls.filter(c => c.action === "close").length, phase === "closed" ? 3 : 0);
      if (phase === "idle") assert(!host.calls.some(c => c.action === "run" || c.action === "spawn"));
    });
  }
}

test("missing independent seat counts fail closed before admission", async t => {
  const cwd = fixture(t);
  const host = fakeHost(cwd, "missing-seats");
  await assert.rejects(runReleaseSmoke(host.call, cwd, undefined, budgets), /zero local seats/);
  assert(!host.calls.some(c => c.action === "run" || c.action === "spawn"));
});

test("queue reservation leak after close cannot pass", async t => {
  const cwd = fixture(t);
  const host = fakeHost(cwd, "closed-queue");
  await assert.rejects(runReleaseSmoke(host.call, cwd, undefined, budgets), /leaked a reservation/);
  assert.equal(host.calls.filter(c => c.action === "close").length, 3);
  assert.equal(JSON.parse(readFileSync(join(cwd, "smoke-evidence.json"), "utf8")).passed, false);
});

test("multiply linked fixture inputs fail preflight without host calls or evidence", async t => {
  for (const file of ["PUBLIC-SMOKE.txt", "AGENTS.md", "a.txt", "b.txt"]) {
    const cwd = fixture(t);
    const outside = fixture(t);
    linkSync(join(cwd, file), join(outside, "alias"));
    const host = fakeHost(cwd);
    await assert.rejects(runReleaseSmoke(host.call, cwd, undefined, budgets), /Multiple links/);
    assert.equal(host.calls.length, 0);
    assert.equal(existsSync(join(cwd, "smoke-evidence.json")), false);
  }
});

test("a new hard link during the read fails final descriptor validation", t => {
  const cwd = fixture(t);
  const outside = fixture(t);
  const stat = fs.fstatSync;
  let calls = 0;
  const mocked = t.mock.method(fs, "fstatSync", (fd: number) => {
    if (++calls === 2) linkSync(join(cwd, "PUBLIC-SMOKE.txt"), join(outside, "alias"));
    return stat(fd);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => assertFixture(cwd), /Multiple links.*after read/);
    assert.equal(calls, 2);
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
});

test("indefinitely queued workers hit the total deadline rather than passing", async t => {
  const cwd = fixture(t);
  const host = fakeHost(cwd, "stuck");
  await assert.rejects(runReleaseSmoke(host.call, cwd, undefined, { ...budgets, totalMs: 20 }), /FAILED/);
  assert.equal(JSON.parse(readFileSync(join(cwd, "smoke-evidence.json"), "utf8")).passed, false);
  assert(!host.calls.some(c => c.action === "accept" || c.action === "close"));
});

test("fixture symlinks and existing evidence cannot be followed or overwritten", async t => {
  const cwd = fixture(t);
  rmSync(join(cwd, "a.txt"));
  symlinkSync(cwd, join(cwd, "a.txt"), process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => assertFixture(cwd));
  const cwd2 = fixture(t);
  writeFileSync(join(cwd2, "smoke-evidence.json"), "preserve");
  await assert.rejects(runReleaseSmoke(fakeHost(cwd2).call, cwd2, undefined, budgets), /isolated/);
  assert.equal(readFileSync(join(cwd2, "smoke-evidence.json"), "utf8"), "preserve");
});

test("missing runtime/soft refusal and hung host calls cannot pass or wait forever", async t => {
  const cwd = fixture(t);
  await assert.rejects(runReleaseSmoke(async () => ({ content: [{ type: "text", text: "No runtime" }], details: {} }), cwd, undefined, budgets), /identify the parent/);
  const cwd2 = fixture(t);
  const start = Date.now();
  await assert.rejects(runReleaseSmoke(() => new Promise(() => {}), cwd2, undefined, { ...budgets, callMs: 10 }), /FAILED/);
  assert(Date.now() - start < 1_000);
});
