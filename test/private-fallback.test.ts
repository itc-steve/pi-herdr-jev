import "./test-env.ts";
import { preferenceAnswer } from "./jev-fixture.ts";
import { it, after } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const originalHome = process.env[process.platform === "win32" ? "USERPROFILE" : "HOME"];
const testHome = process.env[process.platform === "win32" ? "USERPROFILE" : "HOME"] = mkdtempSync(join(tmpdir(), "private-fallback-home-"));
after(() => { process.env[process.platform === "win32" ? "USERPROFILE" : "HOME"] = originalHome; rmSync(testHome, { recursive: true, force: true }); });
import assert from "node:assert/strict";
import type { RoutingContext } from "../src/herd/jev.ts";
const { parseHerdConfig } = await import("../src/config.ts");
const { assertPrivateWorkerAuthorized, resolveWorker, formatWorkers } = await import("../src/workers.ts");
const { createJevRouter } = await import("../src/herd/jev.ts");
const { spawnJob } = await import("../src/herd/spawn.ts");
const { createHerdState } = await import("../src/state.ts");
const { createHerdMonitor } = await import("../src/herd/monitor.ts");
const { createLocalStreamLock } = await import("../src/local-lock.ts");
const { createRun } = await import("../src/runs.ts");
const admitted = (worker: string, isPrivate: boolean, reason: string, localAvailable: boolean, fallback = "none") => ({ worker, private: isPrivate, receipt: { worker, reason, localAvailable, fallback } });

const raw = { private: { enabled: true, primary: "local", fallback: "trusted" }, workers: {
  local: { model: "vllm/test", thinking: "medium" },
  trusted: { model: "openrouter/test", thinking: "medium", description: "Trusted private fallback" },
  sol: { model: "openai-codex/test", thinking: "high" },
} };
function context(available: boolean, sensitive = false) {
  let calls = 0, payload: any;
  const ctx = { hasUI: false, ui: {}, localModelProbe: async () => available, modelRegistry: {
    find: (provider: string, id: string) => ({ provider, id, reasoning: true }),
    findOfType: () => ({ provider: "typesafe", id: "jev-latest" }),
    classify: async (_model: unknown, request: any) => {
      calls++; payload = request;
      const choiceNames = Object.keys(request.questions?.worker?.criteria ?? {});
      const choice = choiceNames.includes("sol") ? "sol" : choiceNames[0];
      return { stopReason: "stop", answers: {
        ...(request.questions.preference && { preference: preferenceAnswer(request.state.workers.map((w: any) => w.name)) }),
        sensitive: { type: "bool", probability: sensitive ? 1 : 0 },
        ...(choiceNames.length === 0 ? {} : { worker: { type: "choice", choice, confidence: 1, probabilities: Object.fromEntries(choiceNames.map((name: string) => [name, name === choice ? 1 : 0])) } }),
      } };
    },
  } } as unknown as RoutingContext;
  return { ctx, calls: () => calls, payload: () => payload };
}
it("explicit hosted fallback policy is validated and private-only", async () => {
  for (const allowHostedFallback of [false, true]) {
    const cfg = parseHerdConfig({ ...raw, private: { ...raw.private, allowHostedFallback } });
    assert.equal(cfg.private.allowHostedFallback, allowHostedFallback);
    for (const explicit of [false, true]) for (const available of [false, true]) {
      const c = context(available, !explicit);
      const pending = createJevRouter().route(cfg, { task: "Synthetic", private: explicit }, c.ctx);
      if (!available && !allowHostedFallback) await assert.rejects(pending, /hosted fallback.*disabled/i);
      else assert.equal((await pending).worker, available ? "local" : "trusted");
      assert.equal(c.calls(), explicit ? 0 : 1);
      if (!explicit) assert.ok(!c.payload().state.workers.some((w: any) => w.name === "trusted"));
    }
    if (!allowHostedFallback) {
      assert.throws(() => resolveWorker(cfg, { private: true, worker: "trusted" }), /trusted private worker/);
      assert.match(formatWorkers(cfg), /private hosted fallback=disabled \(busy queues; offline blocks\)/);
      assert.match(formatWorkers(cfg), /public capacity overflow=trusted/);
      assert.match(formatWorkers(cfg), /trusted:.*fallback only/);
    }
    assert.equal((await createJevRouter().route(cfg, { task: "Synthetic" }, context(false).ctx)).worker, "sol");
  }
  for (const allowHostedFallback of [null, "false", 0]) {
    assert.throws(() => parseHerdConfig({ ...raw, private: { ...raw.private, allowHostedFallback } }), /allowHostedFallback/);
  }
  assert.throws(() => parseHerdConfig({ ...raw, private: { enabled: true, workers: ["local", "trusted"], allowHostedFallback: false } }), /cannot be combined/);
});
it("private allowlist defaults local, validates entries and rejects local after a fallback", () => {
  assert.deepEqual(parseHerdConfig({}).private, { enabled: false, primary: "local" });
  assert.deepEqual(parseHerdConfig(raw).private, raw.private);
  for (const policy of [{ primary: null }, { primary: "absent" }, { fallback: "trusted" }, { primary: "local", fallback: "local" }, { primary: "local", fallback: "absent" }, { primary: "local", fallback: [] }, { primary: "local", workers: ["trusted"] }]) {
    assert.throws(() => parseHerdConfig({ ...raw, private: policy }), /private/);
  }
  for (const workers of [null, [], "local", [1], [""], [" local"], ["local", "local"], ["missing"], ["trusted", "local"]]) {
    assert.throws(() => parseHerdConfig({ ...raw, private: { enabled: true, workers } }), /private.workers/);
  }
  const cfg = parseHerdConfig(raw);
  assert.equal(resolveWorker(cfg, { private: true, worker: "trusted" }).local, false);
  for (const opts of [{ worker: "sol" }, { worker: "trusted", model: "openai-codex/test" }, { model: "openrouter/test" }]) {
    assert.throws(() => resolveWorker(cfg, { ...opts, private: true }));
  }
});
it("private dispatch requires both the admitted worker name and unchanged model, never a same-model substitute", () => {
  const cfg = parseHerdConfig({ ...raw, private: { enabled: true, workers: ["sol"] },
    workers: { ...raw.workers, sol: { ...raw.workers.sol, model: raw.workers.trusted.model } } });
  assert.throws(() => assertPrivateWorkerAuthorized(cfg, undefined, raw.workers.trusted.model), /admitted worker identity/);
  assert.throws(() => assertPrivateWorkerAuthorized(cfg, "trusted", raw.workers.trusted.model), /trusted private worker/);
  assert.throws(() => assertPrivateWorkerAuthorized(cfg, "sol", "openrouter/changed"), /different models/);
  assert.throws(() => assertPrivateWorkerAuthorized(cfg, "sol", ""), /admitted .*identity/);
  assert.doesNotThrow(() => assertPrivateWorkerAuthorized(cfg, "sol", raw.workers.trusted.model));
});

for (const revokedAt of ["capacity", "boot"] as const) {
  it(`private spawn rechecks current authorization after ${revokedAt} and never submits elsewhere`, async t => {
    const root = mkdtempSync(join(tmpdir(), "private-dispatch-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const config = parseHerdConfig({ ...raw, sessionDir: root });
    let current = config;
    const revoke = () => { current = structuredClone(config); current.private.allowHostedFallback = false; };
    const runScope = { projectDir: root, sessionId: "synthetic" };
    createRun(root, "private-dispatch", undefined, runScope);
    let created = 0, closed = 0, paneReads = 0;
    const submitted: string[] = [];
    const herdr = {
      kind: "core",
      createWorkerTerminal: async () => { created++; return { address: "synthetic-pane" }; },
      getPaneInfo: async () => {
        if (++paneReads === 3) revoke(); // Final ready check, before submitTaskToPane's settle wait.
        return { pane_id: "synthetic-pane", agent: "pi", agent_status: "idle", state: "live" };
      },
      runInPane: async (_pane: string, task: string) => { submitted.push(task); },
      closePane: async () => { closed++; },
    };
    const monitor = createHerdMonitor({ getMaxConcurrent: () => 1, herdr: () => herdr as never, onComplete: () => {} });
    t.after(() => monitor.dispose());
    if (revokedAt === "capacity") {
      const reserveSlot = monitor.reserveSlot;
      monitor.reserveSlot = async (...args) => { const ticket = await reserveSlot(...args); revoke(); return ticket; };
    }
    const state = createHerdState(), localLock = createLocalStreamLock(1);
    await assert.rejects(spawnJob({ config, getConfig: () => current, runScope, state, localLock, monitor, herdr: herdr as never,
      params: { task: "Synthetic private payload", private: true, worker: "trusted", output: "report.md" },
    }), /trusted private worker/);
    assert.deepEqual(submitted, []);
    assert.equal(created, revokedAt === "boot" ? 1 : 0);
    assert.equal(closed, created);
    assert.equal(Object.keys(state.jobs).length, 1, "denial never allocates a replacement job");
    assert.equal(Object.values(state.jobs)[0]!.model, raw.workers.trusted.model);
    assert.equal(localLock.inUse(), 0);
    assert.equal(monitor.activeCount(), 0);
  });
}

it("explicit private bypasses Jev, prefers healthy local, and uses only a registered trusted fallback", async () => {
  for (const available of [true, false]) {
    const c = context(available);
    assert.deepEqual(await createJevRouter().route(parseHerdConfig(raw), { task: "Synthetic bounded operation", private: true, worker: "sol", model: "evil/test" }, c.ctx), admitted(available ? "local" : "trusted", true, "explicit-private", available, available ? "none" : "trusted"));
    assert.equal(c.calls(), 0);
  }
  const failed = context(true);
  failed.ctx.localModelProbe = () => { throw new Error("unreachable"); };
  assert.equal((await createJevRouter().route(parseHerdConfig(raw), { task: "Synthetic", private: true }, failed.ctx)).worker, "trusted");
  assert.equal(failed.calls(), 0);
  const missingLocal = context(true);
  missingLocal.ctx.modelRegistry.find = ((provider: string, id: string) => provider === "vllm" ? undefined : { provider, id, reasoning: true }) as any;
  assert.equal((await createJevRouter().route(parseHerdConfig(raw), { task: "Synthetic", private: true }, missingLocal.ctx)).worker, "trusted");
  const cfg = parseHerdConfig({ ...raw, private: { enabled: true, workers: ["trusted"] }, workers: { trusted: raw.workers.trusted, sol: raw.workers.sol } });
  const c = context(false);
  assert.equal((await createJevRouter().route(cfg, { task: "Synthetic", private: true }, c.ctx)).worker, "trusted");
  c.ctx.modelRegistry.find = () => undefined;
  await assert.rejects(createJevRouter().route(cfg, { task: "Synthetic", private: true }, c.ctx), /Routing blocked/);
  const localOnly = parseHerdConfig({ ...raw, private: { enabled: true } });
  await assert.rejects(createJevRouter().route(localOnly, { task: "Synthetic", private: true }, context(false).ctx), /Routing blocked/);
});
it("sensitive routing uses fallback, public work follows task fit, and Jev sees no privacy policy metadata", async () => {
  const cfg = parseHerdConfig(raw), c = context(false, true);
  assert.deepEqual(await createJevRouter().route(cfg, { task: "Synthetic", reads: "never-send-file.ts" }, c.ctx), admitted("trusted", true, "sensitive", false, "trusted"));
  const state = c.payload().state;
  assert.equal(state.localAvailable, false);
  assert.ok(!Object.hasOwn(state, "privateWorkers"));
  assert.ok(!Object.hasOwn(state, "privateRequested"));
  assert.ok(state.workers.every((w: any) => !Object.hasOwn(w, "privateEligible")));
  assert.deepEqual(state.workers.map((w: any) => [w.name, w.thinking]), [["local", "medium"], ["sol", "high"]]);
  assert.doesNotMatch(JSON.stringify(c.payload()), /openrouter\/test|"trusted"|Trusted private fallback/);
  assert.equal(state.workers[0].available, false);
  assert.doesNotMatch(JSON.stringify(state), /never-send-file|baseUrl|apiKey|headers|openrouter\//);
  assert.deepEqual(await createJevRouter().route(cfg, { task: "Synthetic" }, context(false).ctx), admitted("sol", false, "only-available", false));
  assert.deepEqual(await createJevRouter().route(cfg, { task: "Synthetic" }, context(true).ctx), admitted("sol", false, "jev-selection", true));
});
it("an unavailable remote profile is left out of task fit; a user request for it still blocks", async () => {
  const c = context(true);
  const find = c.ctx.modelRegistry.find!;
  c.ctx.modelRegistry.find = (provider, id) => provider === "openai-codex" ? undefined : find(provider, id);
  const routed = await createJevRouter().route(parseHerdConfig(raw), { task: "Synthetic broad task" }, c.ctx);
  assert.equal(routed.private, false);
  assert.equal(c.payload().questions.worker, undefined);
  assert.equal(c.payload().state.workers.find((w: any) => w.name === "sol").available, false);
  c.ctx.userMessages = { first: "Use sol" };
  c.ctx.hasUI = true;
  c.ctx.modelRegistry.classify = (async () => ({ stopReason: "stop", answers: {
    preference: preferenceAnswer(["local", "sol"], "sol"), sensitive: { type: "bool", probability: 0 },
    worker: { type: "choice", choice: "local", confidence: 1, probabilities: { local: 1 } },
  } })) as never;
  await assert.rejects(createJevRouter().route(parseHerdConfig(raw), { task: "Synthetic broad task" }, c.ctx), error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /Selected worker unavailable/);
    assert.match(error.message, /Trusted private execution is available \(private=true\)\./);
    assert.match(error.message, /ask_user/);
    return true;
  });
});
it("health deadline bounds an uncooperative probe and malformed sensitive responses fail closed", async () => {
  const cfg = parseHerdConfig(raw), timed = context(false);
  (timed.ctx as any).localModelProbe = () => new Promise(() => {});
  assert.equal((await createJevRouter().route(cfg, { task: "Synthetic", private: true }, timed.ctx)).worker, "trusted");
  assert.equal(timed.calls(), 0);
  const floor = context(true, true);
  const classify = floor.ctx.modelRegistry.classify;
  floor.ctx.modelRegistry.classify = (async (...args: any[]) => {
    const result = await (classify as any)(...args); result.answers.worker.choice = "untrusted"; return result;
  }) as any;
  floor.ctx.hasUI = true;
  await assert.rejects(createJevRouter().route(cfg, { task: "Synthetic" }, floor.ctx), /Invalid classifier response/);
  assert.equal(floor.calls(), 1);
});
it("records an offline local choice as public trusted fallback without payload data", async () => {
  const c = context(false);
  c.ctx.userMessages = { first: "Use local" };
  c.ctx.modelRegistry.classify = async () => ({ stopReason: "stop", answers: {
    preference: preferenceAnswer(["local", "sol"], "local"), sensitive: { type: "bool", probability: 0 },
    worker: { type: "choice", choice: "sol", confidence: 1, probabilities: { sol: 1 } },
  }, rationale: "SYNTHETIC_PROVIDER_PAYLOAD" }) as never;
  for (const allowHostedFallback of [undefined, false, true]) {
    const cfg = parseHerdConfig({ ...raw, private: { ...raw.private, allowHostedFallback } });
    const routed = await createJevRouter().route(cfg, { task: "SYNTHETIC_TASK_PAYLOAD", reads: "SYNTHETIC_READS" }, c.ctx);
    assert.deepEqual(routed.receipt, { worker: "trusted", reason: "offline-local-trusted-fallback", localAvailable: false,
      fallback: "trusted", requestedWorker: "local", selectedWorker: "local" });
    assert.equal(routed.private, false);
    assert.doesNotMatch(JSON.stringify(routed), /SYNTHETIC|rationale|probabilit|answers/);
  }
});
it("direct public spawn with incidental markers reaches ordinary validation, not a private gate", async () => {
  for (const enabled of [false, true]) for (const text of ["Synthetic [PRIVATE:test]", "Synthetic [REDACTED:test]", "sk-" + "synthetic".repeat(5)]) {
    for (const field of ["task", "reads"] as const) {
      const config = parseHerdConfig({ ...raw, private: { enabled } });
      // Missing output stops before boot while proving markers do not impose privacy.
      await assert.rejects(spawnJob({ config, params: { task: "Synthetic", [field]: text } } as never), /Async spawn requires output=/);
    }
  }
});
it("direct explicit-private spawn still rejects disabled protection before boot", async () => {
  const config = parseHerdConfig({ ...raw, private: { enabled: false } });
  await assert.rejects(spawnJob({ config, params: { task: "Synthetic", private: true } } as never), /private spawn is not enabled/);
});
it("aborts uncooperative admission health checks without classification or fallback", async () => {
  const c = context(true), abort = new AbortController();
  (c.ctx as any).localModelProbe = () => new Promise(() => {});
  const pending = createJevRouter().route(parseHerdConfig(raw), { task: "Synthetic", private: true }, c.ctx, abort.signal);
  abort.abort(); await assert.rejects(pending, /abort/i); assert.equal(c.calls(), 0);
});
