import "./test-env.ts";
import { preferenceAnswer } from "./jev-fixture.ts";
import { runScope } from "./run-scope.ts";
import { it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HerdRuntime } from "../src/herd/actions.ts";
const originalHome = process.env[process.platform === "win32" ? "USERPROFILE" : "HOME"];
const testHome = process.env[process.platform === "win32" ? "USERPROFILE" : "HOME"] = mkdtempSync(join(tmpdir(), "jev-admission-home-"));
after(() => { process.env[process.platform === "win32" ? "USERPROFILE" : "HOME"] = originalHome; rmSync(testHome, { recursive: true, force: true }); });
const { executeHerd } = await import("../src/herd/actions.ts");
const { createJevRouter } = await import("../src/herd/jev.ts");
const { parseHerdConfig } = await import("../src/config.ts");
const { createRun } = await import("../src/runs.ts");
const { createHerdState } = await import("../src/state.ts");
const { createJobQueue } = await import("../src/herd/queue.ts");
const { createLocalStreamLock } = await import("../src/local-lock.ts");

it("private health cancellation/failure allocates nothing; offline admission selects only trusted remote without a mailbox", async t => {
  const root = mkdtempSync(join(tmpdir(), "jev-private-health-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = parseHerdConfig({ sessionDir: root, private: { enabled: true, workers: ["local", "trusted"] }, workers: {
    local: { model: "vllm/synthetic", thinking: "medium", preflight: false },
    trusted: { model: "openrouter/synthetic", thinking: "high", group: "openrouter", maxConcurrent: 2 },
  } });
  const { runDir } = createRun(root, "private-health", undefined, runScope), state = createHerdState();
  let allocations = 0, classifierCalls = 0, sensitivity = 0;
  const registry = {
    find: (provider: string, id: string) => ({ provider, id, reasoning: true }),
    findOfType: () => ({ provider: "typesafe", id: "jev-latest" }),
    classify: async (_model: unknown, request: any) => {
      classifierCalls++;
      const choiceNames = Object.keys(request.questions?.worker?.criteria ?? {});
      const choice = choiceNames.includes("trusted") ? "trusted" : choiceNames[0];
      return { stopReason: "stop", answers: {
        preference: preferenceAnswer(["local", "trusted"]), sensitive: { type: "bool", probability: sensitivity },
        ...(choiceNames.length === 0 ? {} : { worker: { type: "choice", choice, confidence: 1, probabilities: Object.fromEntries(choiceNames.map((name: string) => [name, name === choice ? 1 : 0])) } }),
      } };
    },
  };
  const runtime = { runScope, getConfig: () => config, state, herdr: () => ({}), router: createJevRouter(),
    queue: { list: () => [], enqueue: () => { allocations++; return { status: "queued" }; } },
    modelProbe: () => new Promise<boolean>(() => {}),
    modelRegistry: registry, routingContext: { hasUI: false, ui: {}, modelRegistry: registry },
  } as unknown as HerdRuntime;
  const before = readdirSync(runDir, { recursive: true }), abort = new AbortController();
  const params = { action: "spawn", private: true, task: "Synthetic", output: "private.md", cwd: root };
  const pending = executeHerd(runtime, params, abort.signal);
  await new Promise(setImmediate); abort.abort();
  await assert.rejects(pending, /abort/i);
  assert.equal(allocations, 0); assert.deepEqual(state.jobs, {}); assert.deepEqual(readdirSync(runDir, { recursive: true }), before);
  assert.equal(classifierCalls, 0);
  runtime.modelProbe = () => false;
  const result = await executeHerd(runtime, params);
  assert.equal(classifierCalls, 1);
  assert.equal(result.details.worker, "trusted"); assert.equal(allocations, 1);
  assert.equal(state.jobs[result.details.jobId as string]!.private, true);
  assert.equal(state.jobs[result.details.jobId as string]!.local, false);
  assert.deepEqual(state.jobs[result.details.jobId as string]!.routingReceipt, { worker: "trusted", reason: "explicit-private", localAvailable: false, fallback: "trusted" });
  assert.deepEqual(result.details.routingReceipt, state.jobs[result.details.jobId as string]!.routingReceipt);
  assert.match(result.text, /private\/remote.*explicit-private.*local=unavailable.*fallback=trusted/);
  assert.equal(state.mailboxes.size, 0);
  sensitivity = 0.5;
  const automatic = await executeHerd(runtime, { ...params, private: false, output: "uncertain.md" });
  assert.equal(classifierCalls, 2);
  assert.equal(allocations, 2);
  assert.equal(automatic.details.worker, "trusted");
  assert.equal(automatic.details.private, true);
  assert.equal(state.jobs[automatic.details.jobId as string]!.private, true);
  assert.deepEqual(automatic.details.routingReceipt, { worker: "trusted", reason: "sensitive", localAvailable: false, fallback: "trusted" });
  assert.equal(state.mailboxes.size, 0);
  config.private.workers = ["local"];
  const after = readdirSync(runDir, { recursive: true });
  await assert.rejects(executeHerd(runtime, { ...params, output: "blocked.md" }), /Routing blocked/);
  assert.equal(allocations, 2); assert.deepEqual(readdirSync(runDir, { recursive: true }), after);
});

it("masked placeholders and incidental tokens admit publicly even with private execution disabled", async t => {
  const root = mkdtempSync(join(tmpdir(), "jev-private-floor-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = parseHerdConfig({ sessionDir: root, private: { enabled: true }, workers: {
    local: { model: "local/test", thinking: "medium", preflight: false },
    sol: { model: "cloud/test", thinking: "high" },
  } });
  const { runDir } = createRun(root, "private-floor", undefined, runScope);
  let allocations = 0, calls = 0;
  const registry = {
    find: (provider: string, id: string) => ({ provider, id, reasoning: true }),
    findOfType: () => ({ provider: "typesafe", id: "jev-latest" }),
    classify: async () => { calls++; return { stopReason: "stop", answers: {
      preference: preferenceAnswer(["local", "sol"], "sol"), sensitive: { type: "bool", probability: 0 },
      worker: { type: "choice", choice: "sol", confidence: 1, probabilities: { local: 0, sol: 1 } },
    } }; },
  };
  const runtime = { runScope, getConfig: () => config, state: createHerdState(), herdr: () => ({}), router: createJevRouter(),
    queue: { list: () => [], enqueue: () => { allocations++; return { status: "queued" }; } },
    modelProbe: () => true, modelRegistry: registry, routingContext: { modelRegistry: registry, userMessages: { first: "Use sol" } },
  } as unknown as HerdRuntime;
  for (const text of ["Synthetic [PRIVATE:test]", "Synthetic [REDACTED:test]", "sk-" + "synthetic".repeat(5)]) {
    for (const field of ["task", "reads"] as const) {
      for (const enabled of [false, true]) {
        const params = { action: "spawn", task: "Synthetic", [field]: text, output: `public-${allocations}.md`, cwd: root };
        config.private.enabled = enabled;
        const count = allocations;
        const result = await executeHerd(runtime, params);
        assert.equal(result.details.worker, "sol");
        assert.equal(result.details.private, false);
        assert.equal(allocations, count + 1);
        assert.equal(Object.keys(runtime.state.jobs).length, count + 1);
      }
    }
  }
  assert.equal(calls, 12);
});

it("awaited routing admits once, rechecks output/config/cancel, and never writes on failure", async t => {
  const env = [process.env.PI_HERD_WORKER, process.env.PI_HERD_PRIVATE];
  delete process.env.PI_HERD_WORKER; delete process.env.PI_HERD_PRIVATE;
  t.after(() => { ["PI_HERD_WORKER", "PI_HERD_PRIVATE"].forEach((key, i) => env[i] === undefined ? delete process.env[key] : process.env[key] = env[i]); });
  const root = mkdtempSync(join(tmpdir(), "jev-admit-"));
  const config = parseHerdConfig({ sessionDir: root, private: { enabled: true }, workers: { local: { model: "local/test", thinking: "medium", preflight: false }, sol: { model: "cloud/test", thinking: "high" } } });
  const { runDir } = createRun(root, "synthetic", undefined, runScope);
  const queue = createJobQueue();
  queue.enqueue({ id: "hold", group: "hold", maxConcurrent: 1, owns: [], cwd: root, after: [], run: async signal => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))) });
  let calls = 0;
  const releases: Array<() => void> = [];
  const ctx = { hasUI: false, ui: {}, modelRegistry: {
    findOfType: () => ({ provider: "typesafe", id: "jev-latest" }),
    classify: async () => { calls++; await new Promise<void>(r => releases.push(r)); return { stopReason: "stop", answers: { preference: preferenceAnswer(["local", "sol"]), sensitive: { type: "bool", probability: 0.01 }, worker: { type: "choice", choice: "sol", confidence: 0.99, probabilities: { local: 0.01, sol: 0.99 } } } }; },
  } };
  const runtime = { runScope, getConfig: () => config, queue, state: createHerdState(), herdr: () => ({}), localLock: createLocalStreamLock(1), router: createJevRouter(), routingContext: ctx,
    modelProbe: () => true,
    modelRegistry: { find: (provider: string, id: string) => ({ provider, id, reasoning: true }) },
  } as unknown as HerdRuntime;
  t.after(() => { runtime.router!.cancelAll(); queue.dispose(); rmSync(root, { recursive: true, force: true }); });
  const params = { action: "spawn", task: "Synthetic broad implementation", output: "one.md", after: "hold", cwd: root, worker: "evil", model: "evil/model", thinking: "max" };
  const before = readdirSync(runDir);
  const first = executeHerd(runtime, params);
  const second = executeHerd(runtime, params);
  assert.equal(Object.keys(runtime.state.jobs).length, 0);
  assert.deepEqual(readdirSync(runDir), before);
  await new Promise(setImmediate);
  releases.shift()!(); const result = await first;
  assert.equal(result.details.worker, "sol"); assert.equal(result.details.thinking, "high");
  const receipt = { worker: "sol", reason: "jev-selection", localAvailable: true, fallback: "none" };
  assert.deepEqual(runtime.state.jobs[result.details.jobId as string]!.routingReceipt, receipt, "receipt exists at admission, before boot");
  assert.deepEqual(result.details.routingReceipt, receipt);
  assert.ok(result.text.includes(`waiting: ${runtime.queue.get(result.details.jobId as string)!.waitReason}`));
  const status = await executeHerd(runtime, { action: "status" });
  assert.match(status.text, /worker=sol.*cloud\/test:high.*public\/remote.*jev-selection/);
  assert.ok(status.text.includes(runtime.queue.get(result.details.jobId as string)!.waitReason!));
  const statusJob = (status.details.jobs as Array<Record<string, unknown>>).find(j => j.jobId === result.details.jobId)!;
  assert.deepEqual(statusJob.routingReceipt, receipt);
  assert.equal(statusJob.waitReason, runtime.queue.get(result.details.jobId as string)!.waitReason);
  releases.shift()!(); await assert.rejects(second, /unique output/);
  assert.equal(calls, 2); assert.equal(Object.keys(runtime.state.jobs).length, 1);
  const changed = executeHerd(runtime, { ...params, output: "changed.md" });
  await new Promise(setImmediate);
  config.workers.sol!.model = "cloud/changed"; releases.shift()!();
  await assert.rejects(changed, /configuration changed/i);
  const aborted = executeHerd(runtime, { ...params, output: "abort.md" });
  await executeHerd(runtime, { action: "abort", all: true });
  await assert.rejects(aborted, /aborted/i);
  assert.equal(Object.keys(runtime.state.jobs).length, 1);
  const beforeFailure = readdirSync(runDir, { recursive: true });
  const find = runtime.modelRegistry!.find;
  runtime.modelRegistry!.find = (provider, id) => provider === "cloud" ? undefined : find(provider, id);
  const missingModel = executeHerd(runtime, { ...params, output: "missing-model.md" });
  await new Promise(setImmediate); releases.shift()!();
  await assert.rejects(missingModel, /Routing blocked/);
  assert.equal(Object.keys(runtime.state.jobs).length, 1);
  assert.deepEqual(readdirSync(runDir, { recursive: true }), beforeFailure);
  runtime.modelRegistry!.find = find;
  ctx.modelRegistry.classify = async () => { throw new Error("SYNTHETIC PROVIDER PAYLOAD MUST NOT ECHO"); };
  await assert.rejects(executeHerd(runtime, { ...params, output: "error.md" }), error => {
    assert.match(String(error), /Routing blocked/); assert.doesNotMatch(String(error), /PROVIDER PAYLOAD/); return true;
  });
  assert.deepEqual(readdirSync(runDir, { recursive: true }), beforeFailure);
  const beforeGuard = calls;
  process.env.PI_HERD_WORKER = "1";
  await assert.rejects(executeHerd(runtime, { ...params, output: "child.md" }), /Workers cannot spawn/);
  delete process.env.PI_HERD_WORKER;
  assert.equal(calls, beforeGuard);
});
