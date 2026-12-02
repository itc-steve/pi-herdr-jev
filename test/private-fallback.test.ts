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
const { resolveWorker } = await import("../src/workers.ts");
const { createJevRouter } = await import("../src/herd/jev.ts");
const { spawnJob } = await import("../src/herd/spawn.ts");
const admitted = (worker: string, isPrivate: boolean, reason: string, localAvailable: boolean, fallback = "none") => ({ worker, private: isPrivate, receipt: { worker, reason, localAvailable, fallback } });

const raw = { private: { enabled: true, workers: ["local", "trusted"] }, workers: {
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
        preference: preferenceAnswer(request.state.workers.map((w: any) => w.name)), sensitive: { type: "bool", probability: sensitive ? 1 : 0 },
        ...(choiceNames.length === 0 ? {} : { worker: { type: "choice", choice, confidence: 1, probabilities: Object.fromEntries(choiceNames.map((name: string) => [name, name === choice ? 1 : 0])) } }),
      } };
    },
  } } as unknown as RoutingContext;
  return { ctx, calls: () => calls, payload: () => payload };
}
it("private allowlist defaults local, validates entries and rejects local after a fallback", () => {
  assert.deepEqual(parseHerdConfig({}).private.workers, ["local"]);
  assert.deepEqual(parseHerdConfig(raw).private.workers, ["local", "trusted"]);
  for (const workers of [null, [], "local", [1], [""], [" local"], ["local", "local"], ["missing"], ["trusted", "local"]]) {
    assert.throws(() => parseHerdConfig({ ...raw, private: { enabled: true, workers } }), /private.workers/);
  }
  const cfg = parseHerdConfig(raw);
  assert.equal(resolveWorker(cfg, { private: true, worker: "trusted" }).local, false);
  for (const opts of [{ worker: "sol" }, { worker: "trusted", model: "openai-codex/test" }, { model: "openrouter/test" }]) {
    assert.throws(() => resolveWorker(cfg, { ...opts, private: true }));
  }
});
it("explicit private runs Jev, prefers healthy local, and uses only a registered trusted fallback", async () => {
  for (const available of [true, false]) {
    const c = context(available);
    assert.deepEqual(await createJevRouter().route(parseHerdConfig(raw), { task: "Synthetic bounded operation", private: true, worker: "sol", model: "evil/test" }, c.ctx), admitted(available ? "local" : "trusted", true, "explicit-private", available, available ? "none" : "trusted"));
    assert.equal(c.calls(), 1);
  }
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
  assert.deepEqual(state.workers.map((w: any) => [w.name, w.thinking]), [["local", "medium"], ["trusted", "medium"], ["sol", "high"]]);
  assert.equal(state.workers[0].available, false);
  assert.doesNotMatch(JSON.stringify(state), /never-send-file|baseUrl|apiKey|headers|openrouter\//);
  assert.deepEqual(await createJevRouter().route(cfg, { task: "Synthetic" }, context(false).ctx), admitted("sol", false, "jev-selection", false));
  assert.deepEqual(await createJevRouter().route(cfg, { task: "Synthetic" }, context(true).ctx), admitted("sol", false, "jev-selection", true));
});
it("an unavailable remote profile is left out of task fit; a user request for it still blocks", async () => {
  const c = context(true);
  const find = c.ctx.modelRegistry.find!;
  c.ctx.modelRegistry.find = (provider, id) => provider === "openai-codex" ? undefined : find(provider, id);
  const routed = await createJevRouter().route(parseHerdConfig(raw), { task: "Synthetic broad task" }, c.ctx);
  assert.equal(routed.private, false);
  assert.equal(Object.hasOwn(c.payload().questions.worker.criteria, "sol"), false);
  assert.equal(c.payload().state.workers.find((w: any) => w.name === "sol").available, false);
  c.ctx.userMessages = { first: "Use sol" };
  c.ctx.hasUI = true;
  c.ctx.modelRegistry.classify = (async () => ({ stopReason: "stop", answers: {
    preference: preferenceAnswer(["local", "trusted", "sol"], "sol"), sensitive: { type: "bool", probability: 0 },
    worker: { type: "choice", choice: "local", confidence: 1, probabilities: { local: 1, trusted: 0 } },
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
  assert.equal(timed.calls(), 1);
  const floor = context(false, true);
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
    preference: preferenceAnswer(["local", "trusted", "sol"], "local"), sensitive: { type: "bool", probability: 0 },
    worker: { type: "choice", choice: "sol", confidence: 1, probabilities: { trusted: 0, sol: 1 } },
  }, rationale: "SYNTHETIC_PROVIDER_PAYLOAD" }) as never;
  const routed = await createJevRouter().route(parseHerdConfig(raw), { task: "SYNTHETIC_TASK_PAYLOAD", reads: "SYNTHETIC_READS" }, c.ctx);
  assert.deepEqual(routed, admitted("trusted", false, "offline-local-trusted-fallback", false, "trusted"));
  assert.doesNotMatch(JSON.stringify(routed), /SYNTHETIC|rationale|probabilit|answers/);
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
