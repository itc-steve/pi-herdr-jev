import "./test-env.ts";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as runs from "../src/runs.ts";
import { executeHerd, type HerdRuntime } from "../src/herd/actions.ts";
import { spawnJob } from "../src/herd/spawn.ts";
import { parseHerdConfig } from "../src/config.ts";
import { createHerdState } from "../src/state.ts";
import { createJobQueue } from "../src/herd/queue.ts";
import { routingFixture } from "./jev-fixture.ts";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "herd-isolation-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const a = join(root, "one", "project"), b = join(root, "two", "project");
  mkdirSync(a, { recursive: true }); mkdirSync(b, { recursive: true });
  return { root, a: { projectDir: realpathSync(a), sessionId: "parent-a" }, b: { projectDir: realpathSync(b), sessionId: "parent-b" } };
}

test("shared storage cannot redirect another project's default run", t => {
  const { root, a, b } = fixture(t);
  const first = runs.createRun(root, "safe-money", undefined, a);
  const second = runs.createRun(root, "kvm-check", undefined, b);
  assert.equal(runs.getActiveRun(root, a), first.runId);
  assert.equal(runs.requireActiveOrRef(root, undefined, b).runId, second.runId);
  assert.deepEqual(runs.listRuns(root, a), [first.runId]);
  for (const ref of [second.runId, "kvm-check", "kvm"]) {
    assert.throws(() => runs.requireActiveOrRef(root, ref, a), /project|Unknown run/);
    assert.throws(() => runs.setActiveRun(root, ref, a), /project|Unknown run/);
  }
  assert.equal(runs.requireActiveOrRef(root, first.runId, a).runId, first.runId);
  assert.throws(() => runs.requireActiveOrRef(root, "safe-money", a), /exact run ID/);
});

test("same basename, task and date produce distinct project-aware IDs; sessions isolate pointers", t => {
  const { root, a, b } = fixture(t);
  const otherSession = { ...a, sessionId: "parent-c" };
  const first = runs.createRun(root, "same-task", undefined, a);
  assert.equal(runs.getActiveRun(root, otherSession), null);
  const second = runs.createRun(root, "same-task", undefined, b);
  const third = runs.createRun(root, "same-task", undefined, otherSession);
  assert.equal(new Set([first.runId, second.runId, third.runId]).size, 3);
  assert.notEqual(first.runId.split("_")[1], second.runId.split("_")[1], "path hashes distinguish identical basenames");
  assert.equal(first.runId.split("_")[1], third.runId.split("_")[1]);
  for (const run of [first, second, third]) assert.match(run.runId, /_project-[a-f0-9]+_same-task_/);
  assert.equal(first.meta.projectDir, a.projectDir);
  assert.equal(runs.getActiveRun(root, { ...a }), first.runId); // reload
  assert.equal(runs.getActiveRun(root, otherSession), third.runId);
  runs.setActiveRun(root, first.runId, otherSession); // explicit same-project sharing
  assert.equal(runs.getActiveRun(root, otherSession), first.runId);
});

test("concurrent parent processes in one project persist independent pointers", async t => {
  const { root, a } = fixture(t);
  const script = `import { createRun } from ${JSON.stringify(new URL("../src/runs.ts", import.meta.url).href)};
    console.log(createRun(process.argv[1], "same-task", undefined, JSON.parse(process.argv[2])).runId);`;
  const scopes = Array.from({ length: 4 }, (_, i) => ({ ...a, sessionId: `parallel-parent-${i}` }));
  const results = await Promise.all(scopes.map(scope => promisify(execFile)(process.execPath,
    ["--experimental-strip-types", "--input-type=module", "-e", script, root, JSON.stringify(scope)])));
  const ids = results.map(result => result.stdout.trim());
  assert.equal(new Set(ids).size, scopes.length);
  scopes.forEach((scope, i) => assert.equal(runs.getActiveRun(root, scope), ids[i]));
});

test("legacy global pointer and unowned history are never adopted or modified", t => {
  const { root, a } = fixture(t);
  const legacy = join(root, "runs", "2020-01-01_legacy");
  mkdirSync(legacy, { recursive: true });
  const meta = '{"id":"2020-01-01_legacy","name":"legacy"}';
  writeFileSync(join(legacy, "meta.json"), meta);
  const pointer = join(root, "runs", ".active");
  writeFileSync(pointer, "2020-01-01_legacy\n");
  assert.equal(runs.getActiveRun(root, a), null);
  assert.deepEqual(runs.listRuns(root, a), []);
  assert.throws(() => runs.requireActiveOrRef(root, undefined, a), /herd run create/);
  assert.throws(() => runs.requireActiveOrRef(root, "2020-01-01_legacy", a), /provenance.*herd run create/);
  runs.createRun(root, "new", undefined, a);
  assert.equal(readFileSync(pointer, "utf8"), "2020-01-01_legacy\n");
  assert.equal(readFileSync(join(legacy, "meta.json"), "utf8"), meta);
});

test("all action entry points reject foreign and partial refs before allocation", async t => {
  const { root, a, b } = fixture(t);
  const config = parseHerdConfig({ sessionDir: root });
  const foreign = runs.createRun(root, "foreign", undefined, b);
  const queue = createJobQueue();
  t.after(() => queue.dispose());
  const runtime = { runScope: a, getConfig: () => config, state: createHerdState(), queue, herdr: () => ({}) } as unknown as HerdRuntime;
  const created = await executeHerd(runtime, { action: "run", runAction: "create", name: "mine", cwd: b.projectDir });
  const ownId = created.details.runId as string;
  assert.equal(runs.getActiveRun(root, a), ownId, "worker cwd override cannot change parent run ownership");
  for (const ref of [foreign.runId, "foreign", "fore"]) {
    for (const params of [
      { action: "run", runAction: "use" }, { action: "run", runAction: "show" },
      { action: "journal" }, { action: "peers" }, { action: "messages" },
      { action: "spawn", task: "synthetic", output: "out.md", cwd: b.projectDir },
    ]) await assert.rejects(executeHerd(runtime, { ...params, run: ref }), /project|Unknown run/);
    await assert.rejects(spawnJob({ config, runScope: a, params: { task: "synthetic", output: "out.md", run: ref }, herdr: {} } as Parameters<typeof spawnJob>[0]), /project|Unknown run/);
  }
  const list = await executeHerd(runtime, { action: "run", runAction: "list" });
  assert.ok(list.text.includes(ownId)); assert.ok(!list.text.includes(foreign.runId));
  await executeHerd(runtime, { action: "run", runAction: "use", run: ownId });
  assert.match((await executeHerd(runtime, { action: "run", runAction: "show", run: ownId })).text, /projectDir/);
  assert.deepEqual(runtime.state.jobs, {});
  runtime.state.jobs.foreign = { jobId: "foreign", runId: foreign.runId, sessionFile: join(foreign.runDir, "sessions", "foreign.jsonl") } as any;
  const job = queue.enqueue({ id: "foreign", group: "test", maxConcurrent: 1, owns: [], after: [], cwd: b.projectDir, run: async () => {} });
  await job.finished;
  await assert.rejects(executeHerd(runtime, { action: "message", jobId: "foreign", text: "Synthetic note" }), /another project/);
  await assert.rejects(executeHerd(runtime, { action: "accept", jobId: "foreign" }), /another project/);
});

test("admission pins parent scope and output before routing even when active run changes", async t => {
  const { root, a, b } = fixture(t);
  const first = runs.createRun(root, "first", undefined, a);
  const config = parseHerdConfig({ sessionDir: root, workers: { sol: { model: "cloud/test", thinking: "high" } } });
  const queue = createJobQueue();
  t.after(() => queue.dispose());
  const hold = queue.enqueue({ id: "hold", group: "test", maxConcurrent: 1, cwd: a.projectDir, owns: [], after: [], run: async () => {} });
  await hold.finished; // completed but not accepted keeps the child queued
  const runtime = { runScope: a, getConfig: () => config, state: createHerdState(), queue, herdr: () => ({}),
    routingContext: routingFixture(["sol"]), modelRegistry: { find: () => ({ provider: "cloud", id: "test", reasoning: true }) },
  } as unknown as HerdRuntime;
  const pending = executeHerd(runtime, { action: "spawn", task: "synthetic", output: "out.md", after: "hold", cwd: b.projectDir });
  const second = runs.createRun(root, "second", undefined, a);
  const result = await pending;
  const job = runtime.state.jobs[result.details.jobId as string]!;
  assert.equal(job.runId, first.runId);
  assert.equal(runs.jobRunDir(job), first.runDir);
  assert.equal(result.details.outputPath, join(first.runDir, "out.md"));
  assert.equal(queue.get(job.jobId)!.cwd, b.projectDir);
  assert.equal(runs.getActiveRun(root, a), second.runId);
});

test("canonical cwd resolves symlinks without folding Linux case", t => {
  const { root, a } = fixture(t);
  const alias = join(root, "alias");
  symlinkSync(a.projectDir, alias, process.platform === "win32" ? "junction" : "dir");
  assert.deepEqual(runs.createRunScope(alias, "parent-a"), runs.createRunScope(a.projectDir, "parent-a"));
  if (process.platform === "linux") {
    const upper = join(root, "Case"), lower = join(root, "case");
    mkdirSync(upper); mkdirSync(lower);
    assert.notEqual(runs.createRunScope(upper, "p").projectDir, runs.createRunScope(lower, "p").projectDir);
  }
  if (process.platform === "win32") {
    assert.deepEqual(runs.createRunScope(a.projectDir.replaceAll("\\", "/"), "p"), runs.createRunScope(a.projectDir, "p"));
    assert.deepEqual(runs.createRunScope(a.projectDir.toUpperCase(), "p"), runs.createRunScope(a.projectDir, "p"));
  }
});
