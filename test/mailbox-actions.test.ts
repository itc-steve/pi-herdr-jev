import "./test-env.ts";
import { runScope } from "./run-scope.ts";
import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createMailbox } from "../src/herd/mailbox.ts";
import { executeHerd, type HerdRuntime } from "../src/herd/actions.ts";
import { createHerdState } from "../src/state.ts";
import { createJobQueue } from "../src/herd/queue.ts";
import { readJournal } from "../src/journal.ts";
import { createRun } from "../src/runs.ts";
import { parseHerdConfig } from "../src/config.ts";
import { parseHerdSlashArgs } from "../src/herd/slash.ts";
import { assertOutputName, buildHandoffKick } from "../src/handoff.ts";

it("exposes scoped peer discovery, messages, parent log and private denial", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "herd-mail-actions-"));
  const oldPrivate = process.env.PI_HERD_PRIVATE;
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    if (oldPrivate === undefined) delete process.env.PI_HERD_PRIVATE; else process.env.PI_HERD_PRIVATE = oldPrivate;
  });
  const config = parseHerdConfig({ sessionDir: root });
  const { runId, runDir } = createRun(root, "messages", undefined, runScope);
  const box = createMailbox(join(runDir, "mail"));
  box.register("a", "Frontend"); box.register("b", "Backend");
  box.activate("a"); box.activate("b");
  const state = createHerdState(); state.mailboxes.set(runId, box);
  for (const jobId of ["a", "b", "private"]) state.jobs[jobId] = {
    jobId, runId, label: jobId, private: jobId === "private", paneId: "", workspaceId: "", sessionFile: join(runDir, "sessions", `${jobId}.jsonl`),
    model: "cloud/test", thinking: "off", local: false, role: "do", launchedAt: 0,
  };
  const runtime = { runScope, getConfig: () => config, state } as HerdRuntime;
  const child = { ...runtime, workerMailbox: { box, jobId: "a" } };
  assert.match((await executeHerd(child, { action: "peers" })).text, /Backend/);
  const sent = await executeHerd(child, { action: "message", jobId: "b", text: "What fields?" });
  assert.equal(sent.details.status, "queued");
  assert.match((await executeHerd(runtime, { action: "messages", run: runId })).text, /a → b/);
  await assert.rejects(executeHerd(child, { action: "peers", run: "another" }), /another run/);
  await assert.rejects(executeHerd(runtime, { action: "message", jobId: "private", text: "hello" }), /private target/);
  await assert.rejects(executeHerd(runtime, { action: "message", jobId: "../bad", text: "hello" }), /Unknown/);
  box.finish("b");
  assert.equal((await executeHerd(child, { action: "message", jobId: "b", text: "Late question" })).details.status, "recipient-finished");
  process.env.PI_HERD_PRIVATE = "1";
  for (const action of ["peers", "message", "messages"]) await assert.rejects(executeHerd(child, { action, jobId: "b", text: "private note" }), /Private workers/);
});

it("explicit private messages cannot enter active parent or peer mailboxes", async t => {
  const root = mkdtempSync(join(tmpdir(), "herd-private-message-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = parseHerdConfig({ sessionDir: root });
  const { runId, runDir } = createRun(root, "messages", undefined, runScope);
  const box = createMailbox(join(runDir, "mail"));
  box.register("a", "Sender"); box.register("b", "Recipient");
  box.activate("a"); box.activate("b");
  const state = createHerdState(); state.mailboxes.set(runId, box);
  state.jobs.b = {
    jobId: "b", runId, label: "Recipient", private: false, paneId: "synthetic", workspaceId: "",
    sessionFile: join(runDir, "sessions", "b.jsonl"), model: "cloud/test", thinking: "off", local: false, role: "do", launchedAt: 0,
  };
  const queue = createJobQueue();
  let release!: () => void;
  const job = queue.enqueue({ id: "b", group: "g", maxConcurrent: 1, cwd: root, owns: [], after: [], run: () => new Promise<void>(resolve => { release = resolve; }) });
  t.after(async () => { release(); await job.finished; queue.dispose(); });
  await new Promise(resolve => setImmediate(resolve));
  const runtime = { runScope, getConfig: () => config, state, queue,
    herdr: () => { assert.fail("private message must not dispatch to a terminal"); },
  } as unknown as HerdRuntime;
  const finished = job.finished;
  const journal = readJournal(runDir);
  for (const sender of [runtime, { ...runtime, workerMailbox: { box, jobId: "a" } }]) {
    await assert.rejects(executeHerd(sender, {
      action: "message", jobId: "b", private: true, text: "Inspect confidential records by reference and report only counts.",
    }), /spawn.*private=true/i);
    assert.deepEqual(box.messages(), []);
    assert.equal(job.status, "running");
    assert.equal(job.finished, finished);
    assert.equal(job.held, true);
    assert.deepEqual(readJournal(runDir), journal);
  }
});

it("removed messaging slash routes are unknown; worker instructions expose messaging without changing authority", () => {
  for (const input of ['message jobId=b text="Which fields?"', "messages run=demo", "peers"]) {
    assert.throws(() => parseHerdSlashArgs(input), /Unknown \/herd subcommand/);
  }
  for (const path of [".mailboxes/overwrite.json", "./.mailboxes/overwrite.json", ".//.mailboxes/overwrite.json"]) {
    assert.throws(() => assertOutputName(path), /reserved/);
  }
  const kick = buildHandoffKick({ task: "Implement frontend", runDir: "/run", reads: [], readOnly: false, messaging: true });
  assert.match(kick, /herd peers/);
  assert.match(kick, /advisory/);
  const privateKick = buildHandoffKick({ task: "Count records", runDir: "/run", reads: [], private: true, messaging: true });
  assert.ok(!privateKick.includes("herd peers"));
});
