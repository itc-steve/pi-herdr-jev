/** Opt-in host extension; never launches anything merely by being imported. */
import assert from "node:assert/strict";
import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, readdirSync, readSync, realpathSync, writeSync, ftruncateSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export const marker = "Public synthetic release smoke fixture v1\n";
type Result = { content: { type: string; text?: string }[]; details?: any; isError?: boolean };
export type HostCall = (name: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<Result>;
const text = (result: Result) => result.content.filter(c => c.type === "text").map(c => c.text ?? "").join("\n");

export function assertOptIn(env: NodeJS.ProcessEnv, mode: string) {
  assert.equal(env.PI_HERD_RELEASE_SMOKE, "1", "Set PI_HERD_RELEASE_SMOKE=1 explicitly");
  assert(!env.PI_HERD_WORKER && !env.PI_HERD_PRIVATE, "Run only in an operator parent, never a worker");
  assert.equal(mode, "tui", "A real supported parent Pi/Herdr TUI is required");
}

function readRegular(path: string) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    assert(stat.isFile() && stat.size <= 4096, `Expected a small regular fixture/output: ${path}`);
    assert.equal(stat.nlink, 1, `Multiple links to fixture/output refused: ${path}`);
    assert.equal(realpathSync(path), resolve(path), `Symlink fixture/output refused: ${path}`);
    const buf = Buffer.alloc(stat.size + 1);
    assert.equal(readSync(fd, buf, 0, buf.length, 0), stat.size, `Fixture/output changed during read: ${path}`);
    assert.equal(fstatSync(fd).nlink, 1, `Multiple links to fixture/output refused after read: ${path}`);
    return buf.toString("utf8", 0, stat.size);
  } finally { closeSync(fd); }
}

export function assertFixture(cwd: string) {
  assert.equal(realpathSync(cwd), resolve(cwd), "Symlink fixture directory refused");
  assert.equal(readRegular(join(cwd, "PUBLIC-SMOKE.txt")), marker);
  assert.deepEqual(readdirSync(cwd).sort(), ["AGENTS.md", "PUBLIC-SMOKE.txt", "a.txt", "b.txt"], "Use a fresh isolated fixture directory, not a source checkout");
  for (const file of ["AGENTS.md", "a.txt", "b.txt"]) {
    const contents = readRegular(join(cwd, file));
    const expected = file === "AGENTS.md" ? readFileSync(new URL("./fixtures/release-smoke/AGENTS.md", import.meta.url), "utf8") : "pending\n";
    assert(contents === expected, `${file} does not match the public fixture`);
  }
}

/** Offline tests inject only the host boundary; live calls use registered tools + approval hooks. */
export async function runReleaseSmoke(call: HostCall, cwd: string, signal?: AbortSignal,
  budgets = { totalMs: 900_000, callMs: 120_000, pollMs: 500, holdMs: 1_500 }) {
  assertFixture(cwd);
  const jobs: string[] = [];
  const checks: string[] = [];
  const evidence: Record<string, unknown> = { passed: false, jobs, checks };
  const deadline = AbortSignal.any([AbortSignal.timeout(budgets.totalMs), ...(signal ? [signal] : [])]);
  // Exclusive creation refuses existing evidence/symlinks; keep the descriptor pinned.
  const evidenceFd = openSync(join(cwd, "smoke-evidence.json"), "wx", 0o600);
  const save = () => {
    const data = JSON.stringify(evidence, null, 2) + "\n";
    ftruncateSync(evidenceFd, 0);
    // Explicit position avoids stale offsets after truncation.
    assert.equal(writeSync(evidenceFd, data, 0, "utf8"), Buffer.byteLength(data), "Incomplete evidence write");
  };
  async function invoke(name: string, args: Record<string, unknown>) {
    const bounded = AbortSignal.any([deadline, AbortSignal.timeout(budgets.callMs)]);
    bounded.throwIfAborted();
    let abort!: () => void;
    try {
      const result = await Promise.race([call(name, args, bounded), new Promise<never>((_, reject) => {
        abort = () => reject(bounded.reason);
        bounded.addEventListener("abort", abort, { once: true });
        if (bounded.aborted) abort();
      })]);
      assert(!result.isError && !result.details?.error, `${name} ${args.action}: ${text(result)}`);
      return result;
    } finally { bounded.removeEventListener("abort", abort); }
  }
  const herd = (args: Record<string, unknown>) => invoke("herd", args);
  async function status() {
    const result = await herd({ action: "status" });
    assert(Array.isArray(result.details?.jobs), "Missing herd status jobs (runtime/hook refusal?)");
    return result;
  }
  function job(result: Result, id: string) {
    const entry = result.details.jobs.find((j: any) => j.jobId === id);
    assert(entry, `Missing job ${id}`);
    assert(!["failed", "blocked", "aborted"].includes(entry.status), `${id}: ${entry.status}; ${text(result)}`);
    return entry;
  }
  function released(result: Result, ids: string[]) {
    for (const id of ids) {
      const entry = job(result, id);
      assert.equal(entry.held, false, `${id} leaked a reservation or missing held status`);
    }
  }
  function zeroReservations(result: Result) {
    released(result, result.details.jobs.map((entry: any) => entry.jobId));
    for (const seat of ["local", "model"]) {
      assert.equal(result.details?.seats?.[seat], 0, `Expected zero ${seat} seats in dedicated idle parent (missing counts fail closed)`);
    }
  }
  async function completed(ids: string[]) {
    while (true) {
      deadline.throwIfAborted();
      const snapshot = await status();
      if (ids.every(id => job(snapshot, id).status === "completed")) {
        released(snapshot, ids);
        return;
      }
      await delay(budgets.pollMs, undefined, { signal: deadline });
    }
  }
  async function heldBehind(reviewer: string, writers: string[], accepted: number) {
    const until = Date.now() + budgets.holdMs;
    do {
      const snapshot = await status();
      for (const [i, id] of writers.entries()) assert.equal(job(snapshot, id).status, i < accepted ? "accepted" : "completed");
      const review = job(snapshot, reviewer);
      assert.equal(review.status, "queued", `Reviewer ran with only ${accepted} accepted writers`);
      assert.match(review.waitReason ?? "", /acceptance required/);
      released(snapshot, [...writers, reviewer]);
      assert(!existsSync(join(String(evidence.runDir), "review.md")), "Reviewer wrote output before dependencies were accepted");
      await delay(budgets.pollMs, undefined, { signal: deadline });
    } while (Date.now() < until);
    checks.push(`reviewer queued: ${accepted}/2 writers accepted; no reservations held`);
    save();
  }
  try {
    const current = await invoke("herdr", { action: "current" });
    const parentPane = current.details?.pane_id ?? current.details?.pane?.pane_id;
    assert.equal(typeof parentPane, "string", "Supported Herdr runtime did not identify the parent terminal");
    const initial = await status();
    assert.equal(initial.details.jobs.length, 0, "Use a dedicated idle parent with no tracked jobs");
    zeroReservations(initial);
    checks.push("dedicated idle parent: zero queue reservations and local/model seats before admission");
    const created = await herd({ action: "run", runAction: "create", name: "release-smoke", goal: "Public synthetic two writers then accepted-dependency reviewer smoke" });
    const run = created.details?.runId;
    assert.equal(typeof run, "string", "Missing run ID");
    assert.equal(typeof created.details?.runDir, "string", "Missing run directory");
    assert.equal(realpathSync(created.details.runDir), resolve(created.details.runDir), "Symlink run directory refused");
    evidence.run = run;
    evidence.runDir = created.details.runDir;
    save();
    async function spawn(task: string, output: string, extra = {}) {
      const result = await herd({ action: "spawn", run, cwd, task, output, ...extra });
      const id = result.details?.jobId;
      assert.equal(typeof id, "string", `Spawn refused: ${text(result)}`);
      assert(!jobs.includes(id), "Duplicate job ID");
      jobs.push(id);
      save();
      assert.equal(result.details.private, false, "Synthetic task must use public routing");
      return id as string;
    }
    const writers: string[] = [];
    for (const name of ["a", "b"]) {
      writers.push(await spawn(`Public synthetic fixture only. Read ${name}.txt and replace pending with exactly ${name.toUpperCase()} followed by one newline. Edit only ${name}.txt. Do not change other files, delegate, commit, or push. Write the output artifact exactly ${name.toUpperCase()}-OK followed by one newline after checking your file.`, `${name}.md`, { owns: `${name}.txt`, label: `Smoke ${name}` }));
    }
    const reviewer = await spawn("Public synthetic report-only review. Read a.txt and b.txt. Verify they contain exactly A and B respectively, each with one trailing newline. Do not edit project files, delegate, commit, or push. If both are correct write the output artifact exactly REVIEW-OK followed by one newline; otherwise report failure.", "review.md", { after: writers.join(","), label: "Smoke review" });
    await completed(writers);
    for (const [i, name] of ["a", "b"].entries()) {
      assert.equal(readRegular(join(cwd, `${name}.txt`)), `${name.toUpperCase()}\n`);
      assert.equal(readRegular(join(String(evidence.runDir), `${name}.md`)), `${name.toUpperCase()}-OK\n`);
      await herd({ action: "collect", jobId: writers[i], run });
    }
    await heldBehind(reviewer, writers, 0);
    await herd({ action: "accept", jobId: writers[0], run });
    await heldBehind(reviewer, writers, 1);
    await herd({ action: "accept", jobId: writers[1], run });
    await completed([reviewer]);
    assert.equal(readRegular(join(String(evidence.runDir), "review.md")), "REVIEW-OK\n");
    await herd({ action: "collect", jobId: reviewer, run });
    await herd({ action: "accept", jobId: reviewer, run });
    const final = await status();
    for (const id of jobs) assert.equal(job(final, id).status, "accepted");
    zeroReservations(final);
    checks.push("all three outputs validated and accepted; zero held queue reservations and local/model seats including final reviewer before close");
    const finalParent = await invoke("herdr", { action: "current" });
    assert.equal(finalParent.details?.pane_id ?? finalParent.details?.pane?.pane_id, parentPane, "Parent terminal identity changed");
    // Close only this invocation's completed jobs, through the normal host guard path.
    for (const id of jobs) {
      const closed = await herd({ action: "close", jobId: id, run });
      assert.equal(closed.details?.jobId, id, `Close refused: ${text(closed)}`);
    }
    zeroReservations(await status());
    checks.push("targeted close completed; zero held queue reservations and local/model seats after close; parent identity preserved (visual focus remains an operator check)");
    evidence.passed = true;
    save();
    return evidence;
  } catch (error) {
    evidence.error = error instanceof Error ? error.message : String(error);
    evidence.cleanup = "Not automatically closed on failure. Inspect herd status/journal and these job IDs; abort/close only smoke jobs. A timed-out spawn may have admitted an additional job: inspect this dedicated run before retrying.";
    save();
    throw new Error(`Release smoke FAILED. Evidence: ${join(cwd, "smoke-evidence.json")}. ${evidence.error}`);
  } finally { closeSync(evidenceFd); }
}

export default function releaseSmokeExtension(pi: ExtensionAPI) {
  let running = false;
  pi.registerTool({
    name: "release_smoke", label: "Release smoke (LIVE)",
    description: "Opt-in source-checkout release smoke. Runs actual public workers, costs provider usage, and requires operator confirmation. Invoke once with confirm=public-synthetic-only in an isolated fixture parent.",
    parameters: Type.Object({ confirm: Type.Literal("public-synthetic-only") }),
    reachesTools: () => ["herd", "herdr"],
    async execute(_id, _args, signal, _update, ctx) {
      assertOptIn(process.env, ctx.mode);
      assert(!running, "Smoke already running");
      assertFixture(ctx.cwd);
      assert.equal(typeof ctx.executeTool, "function", "Pi with guarded nested tool execution is required (tested API: 1.9.1)");
      for (const name of ["herd", "herdr"]) assert(ctx.tools.some(t => t.name === name), `Missing callable ${name}`);
      assert(await ctx.ui.confirm("LIVE release smoke", "Allow 2 public synthetic writers + reviewer, provider usage, and targeted smoke-job cleanup? No private data. Declining fails, never bypasses hooks.", { timeout: 60_000 }), "Operator approval refused or timed out");
      running = true;
      try {
        const evidence = await runReleaseSmoke(async (name, args, bounded) => {
          const outcome = await ctx.executeTool(name, args, { signal: bounded });
          return { ...outcome.result, isError: outcome.isError };
        }, ctx.cwd, signal);
        return { content: [{ type: "text" as const, text: `Release smoke PASS. ${join(ctx.cwd, "smoke-evidence.json")}` }], details: evidence, terminate: true };
      } finally { running = false; }
    },
  });
}
