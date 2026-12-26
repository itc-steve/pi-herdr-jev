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
        preference: preferenceAnswer(["local"]), sensitive: { type: "bool", probability: sensitivity },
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
  assert.equal(classifierCalls, 0);
  assert.equal(result.details.worker, "trusted"); assert.equal(allocations, 1);
  assert.equal(state.jobs[result.details.jobId as string]!.private, true);
  assert.equal(state.jobs[result.details.jobId as string]!.local, false);
  assert.deepEqual(state.jobs[result.details.jobId as string]!.routingReceipt, { worker: "trusted", reason: "explicit-private", localAvailable: false, fallback: "trusted" });
  assert.deepEqual(result.details.routingReceipt, state.jobs[result.details.jobId as string]!.routingReceipt);
  assert.match(result.text, /private\/remote.*explicit-private.*local=unavailable.*fallback=trusted/);
  assert.equal(state.mailboxes.size, 0);
  sensitivity = 0.5;
  const automatic = await executeHerd(runtime, { ...params, private: false, output: "uncertain.md" });
  assert.equal(classifierCalls, 1);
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

it("concurrent admissions overflow only at the primary cap and keep the fallback's own limit", async t => {
  const root = mkdtempSync(join(tmpdir(), "herd-overflow-"));
  const config = parseHerdConfig({ sessionDir: root, private: { enabled: true, primary: "local", fallback: "trusted" }, workers: {
    local: { model: "local/test", thinking: "high", maxConcurrent: 2 },
    trusted: { model: "remote/test", thinking: "high", maxConcurrent: 1 },
  } });
  createRun(root, "overflow", undefined, runScope);
  const queue = createJobQueue();
  t.after(() => { queue.dispose(); rmSync(root, { recursive: true, force: true }); });
  // Exercise the real scheduler/receipts but hold the terminal boundary until abort.
  const enqueue = queue.enqueue;
  queue.enqueue = input => enqueue({ ...input, run: signal => new Promise<void>(done => signal.addEventListener("abort", () => done(), { once: true })) });
  let classifications = 0, sensitivity = 0;
  const registry = {
    find: (provider: string, id: string) => ({ provider, id, reasoning: true }),
    findOfType: () => ({}),
    classify: async (_model: unknown, { questions }: { questions: Record<string, unknown> }) => {
      classifications++;
      return { stopReason: "stop", answers: {
        ...(questions.preference ? { preference: preferenceAnswer(["local"], "local") } : {}),
        sensitive: { type: "bool", probability: sensitivity },
      } };
    },
  };
  const runtime = { runScope, queue, localLock: createLocalStreamLock(2), state: createHerdState(), getConfig: () => config, monitor: { activeCount: () => 0 },
    herdr: () => ({}), modelRegistry: registry, routingContext: { modelRegistry: registry }, modelProbe: () => true,
  } as unknown as HerdRuntime;
  const spawn = (n: number, privateJob = true) => executeHerd(runtime, { action: "spawn", task: "Synthetic", private: privateJob, output: `${n}.md` });
  const [first, second, overflow] = await Promise.all([spawn(1), spawn(2), spawn(3)]);
  assert.deepEqual([first, second, overflow].map(r => r.details.worker), ["local", "local", "trusted"]);
  assert.deepEqual(overflow.details.routingReceipt, { worker: "trusted", reason: "explicit-private", localAvailable: true, fallback: "capacity" });
  assert.equal(runtime.state.mailboxes.size, 0);
  const publicOverflow = await spawn(4, false);
  assert.equal(publicOverflow.details.worker, "trusted");
  assert.equal(publicOverflow.details.private, false);
  assert.deepEqual(publicOverflow.details.routingReceipt, { worker: "trusted", selectedWorker: "local", reason: "only-available", localAvailable: true, fallback: "capacity" });
  assert.match(publicOverflow.text, /worker=trusted.*only-available.*selected=local.*fallback=capacity/);
  assert.match(String(publicOverflow.details.waitReason), /capacity in group trusted/);
  assert.equal(classifications, 1);
  const id = String(first.details.jobId);
  queue.abort(id); await queue.get(id)!.finished;
  assert.equal((await spawn(5)).details.worker, "local");
  config.private.allowHostedFallback = false;
  runtime.routingContext!.userMessages = { first: "Use local" };
  const publicWithPrivateFallbackDisabled = await spawn(11, false);
  assert.equal(publicWithPrivateFallbackDisabled.details.worker, "trusted");
  assert.equal(publicWithPrivateFallbackDisabled.details.private, false);
  const explanation = /worker=trusted.*user-override.*requested=local.*selected=local.*fallback=capacity/;
  assert.match(publicWithPrivateFallbackDisabled.text, explanation);
  assert.match((await executeHerd(runtime, { action: "status" })).text, explanation);
  delete runtime.routingContext!.userMessages;
  for (const inferred of [false, true]) {
    if (inferred) sensitivity = 1;
    const queued = await spawn(inferred ? 8 : 7, !inferred);
    assert.equal(queued.details.worker, "local");
    assert.equal(queued.details.private, true);
    assert.equal((queued.details.routingReceipt as any).fallback, "none");
    assert.match(String(queued.details.waitReason), /capacity in group local/);
  }
  runtime.modelProbe = () => false;
  const beforeBlocked = Object.keys(runtime.state.jobs).length;
  for (const explicit of [false, true]) await assert.rejects(spawn(explicit ? 10 : 9, explicit), /hosted fallback.*disabled/i);
  assert.equal(Object.keys(runtime.state.jobs).length, beforeBlocked);
  assert.equal(runtime.state.mailboxes.size, 1, "only public overflow creates a mailbox");
  runtime.modelProbe = () => true;
  config.private = { enabled: true, workers: ["local", "trusted"] };
  const legacy = await spawn(6);
  assert.equal(legacy.details.worker, "local", "legacy trust does not opt in to hosted overflow");
  assert.match(String(legacy.details.waitReason), /capacity in group local/);
});

for (const revoked of ["disabled", "fallback", "worker", "model"] as const) {
  it(`queued private admission blocks dispatch after current authorization changes: ${revoked}`, async t => {
    const root = mkdtempSync(join(tmpdir(), "jev-revoked-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    let config = parseHerdConfig({ sessionDir: root, private: { enabled: true, primary: "local", fallback: "trusted" }, workers: {
      local: { model: "local/test", thinking: "medium" }, trusted: { model: "remote/test", thinking: "high" },
    } });
    createRun(root, "revoked", undefined, runScope);
    let dispatch: ((signal: AbortSignal) => Promise<unknown>) | undefined;
    const runtime = { runScope, getConfig: () => config, state: createHerdState(), herdr: () => ({}),
      queue: { list: () => [], enqueue: (input: { run: typeof dispatch }) => { dispatch = input.run; return { status: "queued" }; } },
      modelProbe: () => false,
      modelRegistry: { find: (provider: string, id: string) => ({ provider, id, reasoning: true }) },
    } as unknown as HerdRuntime;
    const admitted = await executeHerd(runtime, { action: "spawn", private: true, task: "Synthetic", output: "report.md" });
    assert.equal(admitted.details.worker, "trusted");
    config = structuredClone(config);
    if (revoked === "disabled") config.private.enabled = false;
    if (revoked === "fallback") config.private.allowHostedFallback = false;
    if (revoked === "worker") config.private = { enabled: true, workers: ["local"] };
    if (revoked === "model") config.workers.trusted!.model = "remote/changed";
    await assert.rejects(dispatch!(new AbortController().signal), /private|authorized|different models/i);
    assert.equal(runtime.state.jobs[String(admitted.details.jobId)]!.paneId, "");
    assert.equal(Object.keys(runtime.state.jobs).length, 1, "denial never replays on another worker");
    assert.equal(runtime.state.mailboxes.size, 0);
  });
}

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
  const runtime = { runScope, getConfig: () => config, queue, state: createHerdState(), herdr: () => ({}), localLock: createLocalStreamLock(1), monitor: { activeCount: () => 0 }, router: createJevRouter(), routingContext: ctx,
    modelProbe: () => true,
    modelRegistry: { find: (provider: string, id: string) => ({ provider, id, reasoning: true }) },
  } as unknown as HerdRuntime;
  t.after(() => { runtime.router!.cancelAll(); queue.dispose(); rmSync(root, { recursive: true, force: true }); });
  const params = { action: "spawn", task: "Synthetic broad implementation", output: "one.md", after: "hold", cwd: root, worker: "evil", model: "evil/model", thinking: "max" };
  const before = readdirSync(runDir);
  runtime.routingContext!.userMessages = { first: "x".repeat(65536), latest: "Keep this private" };
  await assert.rejects(executeHerd(runtime, params), /Classifier request exceeds.*No job launched/);
  assert.equal(calls, 0);
  assert.equal(runtime.state.mailboxes.size, 0);
  assert.deepEqual(readdirSync(runDir), before);
  delete runtime.routingContext!.userMessages;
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
  runtime.routingContext!.userMessages = { first: "Use sol" };
  const classify = ctx.modelRegistry.classify;
  ctx.modelRegistry.classify = async () => {
    const result = await classify();
    result.answers.preference = preferenceAnswer(["local", "sol"], "sol");
    return result;
  };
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
