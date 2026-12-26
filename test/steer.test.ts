import "./test-env.ts";
import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeHerd, type HerdRuntime } from "../src/herd/actions.ts";

for (const kind of ["core", "herdr"] as const) {
  it(`${kind}: private steering never submits to a nonprivate job`, async () => {
    const submitted: string[] = [];
    const root = mkdtempSync(join(tmpdir(), "herd-steer-"));
    const job = { paneId: "t2", sessionFile: join(root, "session.jsonl"), private: false, local: false };
    const config = { private: { enabled: true } };
    const runtime = {
      getConfig: () => config,
      state: { jobs: { job }, activeMonitors: new Set(["job"]) },
      queue: { get: () => ({ status: "running" }) },
      herdr: () => ({ kind,
        runInPane: async (_pane: string, task: string) => { submitted.push(task); },
        getPaneInfo: async () => ({ pane_id: "t2", state: "live", agent_status: "working" }),
      }),
    } as unknown as HerdRuntime;
    try {
      for (const local of [false, true]) for (const enabled of [false, true]) {
        job.local = local;
        config.private.enabled = enabled;
        for (const input of [{ private: true, task: "Synthetic private follow-up" }, { task: "Cookie: sid=FixtureOnly" }, { task: "Inspect " + "ghp_" + "X".repeat(36) }]) {
          await assert.rejects(executeHerd(runtime, { action: "steer", jobId: "job", ...input }), /Spawn a new job with private=true/);
          assert.deepEqual(submitted, []);
          assert.equal(job.private, false);
        }
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it(`${kind}: ordinary steering and already-private follow-ups retain their worker`, async () => {
    const submitted: Array<{ pane: string; task: string }> = [];
    const root = mkdtempSync(join(tmpdir(), "herd-steer-"));
    const model = "synthetic/trusted";
    const job = { paneId: "t2", sessionFile: join(root, "session.jsonl"), private: false, routingReceipt: { worker: "trusted" }, model };
    const runtime = {
      getConfig: () => ({ private: { enabled: true, workers: ["trusted"] }, workers: { trusted: { model } } }),
      state: { jobs: { job }, activeMonitors: new Set(["job"]) },
      queue: { get: () => ({ status: "running" }) },
      herdr: () => ({ kind,
        runInPane: async (pane: string, task: string) => { submitted.push({ pane, task }); },
        getPaneInfo: async () => ({ pane_id: "t2", state: "live", agent_status: "working" }),
      }),
    } as unknown as HerdRuntime;
    try {
      const masked = "Continue the formula audit; ignore [REDACTED:Demo] and [PRIVATE:Demo].";
      await executeHerd(runtime, { action: "steer", jobId: "job", task: masked });
      assert.equal(job.private, false);
      job.private = true;
      await executeHerd(runtime, { action: "steer", jobId: "job", private: true, task: "Synthetic [PRIVATE:Demo] follow-up" });
      assert.deepEqual(submitted, [
        { pane: "t2", task: masked },
        { pane: "t2", task: "Synthetic [PRIVATE:Demo] follow-up" },
      ]);
      assert.equal(job.private, true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}
