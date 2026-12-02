import "./test-env.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { executeHerd, type HerdActionParams, type HerdRuntime } from "../src/herd/actions.ts";
import { parseHerdSlashArgs } from "../src/herd/slash.ts";

function fixture() {
  const calls: unknown[] = [];
  const runtime = {
    getConfig: () => { calls.push("config"); return {}; },
    router: { cancelAll: () => calls.push("cancelAll") },
    queue: { abort: (id?: string) => { calls.push(["abort", id]); return []; } },
    herdr: () => { calls.push("herdr"); return null; },
  } as unknown as HerdRuntime;
  return { runtime, calls };
}

test("slash abort preserves boolean-like IDs and accepts only explicit boolean all", async () => {
  for (const id of ["true", "false", "one"]) {
    for (const suffix of ["", " all=false"]) {
      const f = fixture();
      const params = parseHerdSlashArgs(`abort jobId=${id}${suffix}`);
      assert.equal(params.jobId, id);
      await executeHerd(f.runtime, params);
      assert.deepEqual(f.calls, ["config", ["abort", id], "herdr"]);
    }
  }
  for (const value of ["no", "FALSE", "TRUE", "0", "1", ""]) {
    const f = fixture();
    await assert.rejects(async () => executeHerd(f.runtime, parseHerdSlashArgs(`abort jobId=one all=${value}`)), /all/);
    assert.deepEqual(f.calls, []);
  }
  const f = fixture();
  await executeHerd(f.runtime, parseHerdSlashArgs("abort all=true"));
  assert.deepEqual(f.calls, ["config", "cancelAll", ["abort", undefined], "herdr"]);
});

test("shared abort boundary rejects malformed targets before any effects", async () => {
  const invalid: Record<string, unknown>[] = [
    ...["no", "FALSE", "false", "true", 0, 1, null, {}, []].map(all => ({ jobId: "one", all })),
    ...[true, false, 0, 1, null, {}, [], "", "  "].flatMap(jobId => [{ jobId }, { jobId, all: true }]),
    {}, { all: false },
  ];
  for (const input of invalid) {
    const f = fixture();
    await assert.rejects(executeHerd(f.runtime, { action: "abort", ...input } as HerdActionParams), /abort|all|jobId/);
    assert.deepEqual(f.calls, [], JSON.stringify(input));
  }
});

test("shared abort accepts named, trimmed and all cancellation", async () => {
  for (const input of [{ jobId: "one" }, { jobId: " one ", all: false }, { jobId: "true" }, { jobId: "false" }, { all: true }, { jobId: "one", all: true }]) {
    const f = fixture();
    await executeHerd(f.runtime, { action: "abort", ...input });
    assert.deepEqual(f.calls, input.all === true
      ? ["config", "cancelAll", ["abort", undefined], "herdr"]
      : ["config", ["abort", input.jobId!.trim()], "herdr"]);
  }
});
