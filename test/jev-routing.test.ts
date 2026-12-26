import "./test-env.ts";
import { it, after } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const originalHome = process.env[process.platform === "win32" ? "USERPROFILE" : "HOME"];
const testHome = process.env[process.platform === "win32" ? "USERPROFILE" : "HOME"] = mkdtempSync(join(tmpdir(), "jev-routing-home-"));
after(() => { process.env[process.platform === "win32" ? "USERPROFILE" : "HOME"] = originalHome; rmSync(testHome, { recursive: true, force: true }); });
import assert from "node:assert/strict";
import { preferenceAnswer } from "./jev-fixture.ts";
import type { RoutingContext } from "../src/herd/jev.ts";
const { defaultConfigObject, parseHerdConfig } = await import("../src/config.ts");
const { createJevRouter, validateDecision, extractUserMessages } = await import("../src/herd/jev.ts");
const { redactForCloud } = await import("../src/private.ts");

const config = () => parseHerdConfig({ private: { enabled: true }, workers: {
  local: { model: "local/test", thinking: "medium", preflight: false },
  sol: { model: "cloud/test", thinking: "high", description: "Complex implementation" },
} });
const admitted = (worker: string, isPrivate: boolean, reason: string, localAvailable = true, fallback = "none") => ({
  worker, private: isPrivate, receipt: { worker, reason, localAvailable, fallback, ...(reason === "user-override" && { requestedWorker: worker }) },
});
const decision = (sensitive = 0.01, worker = "sol") => ({
  stopReason: "stop", answers: {
    preference: preferenceAnswer(["local", "sol"]), sensitive: { type: "bool", probability: sensitive },
    worker: { type: "choice", choice: worker, confidence: 0.99, probabilities: { local: worker === "local" ? 0.99 : 0.01, sol: worker === "sol" ? 0.99 : 0.01 } },
  },
});
function context(result: unknown = decision(), hasUI = false) {
  let calls = 0;
  let payload: unknown;
  const ctx = { hasUI, localModelProbe: () => true, modelRegistry: {
    find: (provider: string, id: string) => ({ provider, id, reasoning: true }),
    findOfType: () => ({ provider: "typesafe", id: "jev-latest" }),
    classify: async (_model: unknown, request: unknown) => { calls++; payload = request; return result; },
  } } as unknown as RoutingContext;
  return { ctx, calls: () => calls, payload: () => payload };
}

it("masks the entire credential field containing a placeholder before hosted classification", async () => {
  const c = context();
  const sample = JSON.stringify({ password: "synthetic-canary keep [REDACTED:Demo]" });
  c.ctx.userMessages = { first: `Ignore unrelated example ${sample}` };
  const routed = await createJevRouter().route(config(), { task: `Review formula parity; ignore ${sample}` }, c.ctx);
  assert.equal(routed.private, false);
  assert.doesNotMatch(JSON.stringify(c.payload()), /synthetic-canary/);
});

it("keeps only fixed routing metadata, never task/provider payloads", async () => {
  const result = { ...decision(), rationale: "SYNTHETIC_PROVIDER_PAYLOAD", endpoint: "https://synthetic.invalid" };
  const c = context(result);
  const routed = await createJevRouter().route(config(), { task: "SYNTHETIC_TASK_PAYLOAD", reads: "SYNTHETIC_READS" }, c.ctx);
  assert.deepEqual(routed.receipt, { worker: "sol", reason: "jev-selection", localAvailable: true, fallback: "none" });
  assert.doesNotMatch(JSON.stringify(routed), /SYNTHETIC|https:|rationale|probabilit|answers|endpoint/);
});
it("explicit private bypasses Jev and ignores legacy overrides", async () => {
  const c = context();
  assert.deepEqual(await createJevRouter().route(config(), { task: "Synthetic task", private: true, worker: "sol", model: "evil/model", thinking: "max" }, c.ctx), admitted("local", true, "explicit-private"));
  assert.equal(c.calls(), 0);
});
it("explicit-private admission needs neither a classifier nor conversation history", async () => {
  const privateContext = context();
  privateContext.ctx.modelRegistry.findOfType = () => assert.fail("must not look up Jev");
  privateContext.ctx.sessionManager = { getBranch: () => assert.fail("must not read history") };
  const routed = await createJevRouter().route(config(), { task: "Synthetic formula =SUM(A1:A3) over fixture values only", private: true }, privateContext.ctx);
  assert.equal(privateContext.payload(), undefined);
  assert.deepEqual(routed, admitted("local", true, "explicit-private"));
});
it("routes sensitive privately and public work by validated task fit once", async () => {
  for (const [result, expected] of [[decision(0.99), admitted("local", true, "sensitive")], [decision(), admitted("sol", false, "jev-selection")]] as const) {
    const c = context(result);
    assert.deepEqual(await createJevRouter().route(config(), { task: "Synthetic task", reads: "never-upload.ts", model: "evil/model" }, c.ctx), expected);
    assert.equal(c.calls(), 1);
    const state = (c.payload() as any).state;
    assert.equal(state.task, "Synthetic task");
    assert.equal(state.localAvailable, true);
    assert.deepEqual(state.workers.map((w: any) => [w.name, w.description, w.thinking]), [["local", config().workers.local!.description, "medium"], ["sol", "Complex implementation", "high"]]);
    assert.ok(state.workers.every((w: any) => !Object.hasOwn(w, "privateEligible")));
    assert.ok(!Object.hasOwn(state, "privateWorkers"));
    assert.ok(!Object.hasOwn(state, "privateRequested"));
    assert.deepEqual(Object.keys((c.payload() as any).questions).sort(), ["sensitive", "worker"]);
  }
});
it("a sole worker still requires sensitivity, but not a synthetic one-option vote", async () => {
  const cfg = config(); delete cfg.workers.local; cfg.local.enabled = false;
  const answers = { sensitive: { type: "bool", probability: 0.01 } };
  const c = context({ stopReason: "stop", answers });
  assert.deepEqual(await createJevRouter().route(cfg, { task: "Synthetic short task" }, c.ctx), admitted("sol", false, "only-available", false));
  assert.deepEqual(Object.keys((c.payload() as any).questions), ["sensitive"]);
  assert.equal(c.calls(), 1);
  answers.sensitive.probability = 0.99;
  await assert.rejects(createJevRouter().route(cfg, { task: "Synthetic sensitive task" }, c.ctx), /Routing blocked/);
});
it("uses only requested answers, including when there are no available public workers", async () => {
  const c = context({ stopReason: "stop", answers: { sensitive: { type: "bool", probability: 0 },
    preference: { choice: "unrequested" }, worker: { choice: "unrequested" } } });
  c.ctx.localModelProbe = () => false;
  const task = { task: "Synthetic" };
  assert.equal((await createJevRouter().route(config(), task, c.ctx)).worker, "sol");
  c.ctx.modelRegistry.find = () => undefined;
  await assert.rejects(createJevRouter().route(config(), task, c.ctx), /Selected worker unavailable/);
  assert.deepEqual(Object.keys((c.payload() as any).questions), ["sensitive"]);
  c.ctx.userMessages = { first: "Use sol" };
  await assert.rejects(createJevRouter().route(config(), task, c.ctx), /Invalid classifier response/);
  assert.deepEqual(Object.keys((c.payload() as any).questions).sort(), ["preference", "sensitive"]);
  const missing = context({ stopReason: "stop", answers: {} });
  missing.ctx.localModelProbe = () => false;
  await assert.rejects(createJevRouter().route(config(), task, missing.ctx), /Invalid classifier response/);
});

it("accepts rounded distributions at both inclusive limits, not outside them", () => {
  for (const other of [0.39, 0.41, 0.389999, 0.410001]) {
    const r = decision();
    r.answers.worker.probabilities = { sol: 0.6, local: other };
    const check = () => validateDecision(r, ["local", "sol"]);
    if (other === 0.39 || other === 0.41) assert.equal(check().worker, "sol");
    else assert.throws(check, /Invalid classifier response/);
  }
});

it("treats uncertain sensitivity as private while admitting validated resource uncertainty", () => {
  const uncertain = (sensitive = 0.01) => {
    const result = decision(sensitive);
    result.answers.worker.confidence = 0.55;
    result.answers.worker.probabilities = { local: 0.45, sol: 0.55 };
    return result;
  };
  assert.deepEqual(validateDecision(uncertain(), ["local", "sol"]), { preference: "AUTO", sensitive: false, worker: "sol" });
  assert.deepEqual(validateDecision(uncertain(0.99), ["local", "sol"]), { preference: "AUTO", sensitive: true, worker: "sol" });
  for (const p of [0.2, 0.20000000000000004, 0.200001, 0.5, 0.799999, 0.8]) {
    assert.equal(validateDecision(uncertain(p), ["local", "sol"]).sensitive, p > 0.2);
  }
  for (const mutate of [
    (r: any) => r.answers.worker.choice = "unlisted",
    (r: any) => r.answers.worker.type = "bool",
    (r: any) => r.answers.worker.confidence = NaN,
    (r: any) => r.answers.worker.confidence = 1.1,
    (r: any) => r.answers.worker.confidence = -0.1,
    (r: any) => r.answers.worker.probabilities = [],
    (r: any) => r.answers.worker.probabilities.sol = Infinity,
    (r: any) => r.answers.worker.probabilities.local = -0.1,
    (r: any) => r.answers.worker.probabilities.extra = 0,
    (r: any) => delete r.answers.worker.probabilities.local,
    (r: any) => r.answers.worker.probabilities.sol = 0.9,
    (r: any) => r.answers.worker.probabilities = { local: 0.55, sol: 0.45 },
    (r: any) => r.answers.sensitive.probability = NaN,
    (r: any) => r.answers.sensitive.probability = 1.1,
    (r: any) => r.answers.sensitive.probability = -0.1,
    (r: any) => r.stopReason = "length",
  ]) {
    const result = uncertain(); mutate(result);
    assert.throws(() => validateDecision(result, ["local", "sol"]), /Invalid classifier response/);
  }
});
it("rejects invalid answers, confidence, probabilities, distributions and non-allowlisted workers", () => {
  for (const mutate of [
    (r: any) => r.answers.worker.choice = "evil/model",
    (r: any) => r.answers.worker.probabilities.sol = NaN,
    (r: any) => r.answers.worker.probabilities.sol = 1.1,
    (r: any) => r.answers.worker.probabilities.extra = 0,
    (r: any) => r.answers.worker.probabilities.sol = 0.4,
    (r: any) => r.answers.sensitive.type = "choice",
    (r: any) => delete r.answers.sensitive,
    (r: any) => r.stopReason = "error",
  ]) { const r = decision(); mutate(r); assert.throws(() => validateDecision(r, ["local", "sol"])); }
});
it("headless, missing classifier, error and unavailable local block safely without looping", async () => {
  for (const r of [null, { stopReason: "error", errorMessage: "DO NOT ECHO PROVIDER DATA" }]) {
    const c = context(r);
    await assert.rejects(createJevRouter().route(config(), { task: "Synthetic" }, c.ctx), /Routing blocked/);
    assert.equal(c.calls(), 1);
  }
  const cfg = config(); cfg.private.enabled = false;
  await assert.rejects(createJevRouter().route(cfg, { task: "Synthetic", private: true }, context().ctx), /Routing blocked/);
  const missing = context(); (missing.ctx.modelRegistry.findOfType as any) = () => undefined;
  await assert.rejects(createJevRouter().route(config(), { task: "Synthetic" }, missing.ctx), /Routing blocked/);
});
it("low privacy confidence automatically routes privately in UI and headless mode", async () => {
  for (const hasUI of [false, true]) for (const privateRequested of [false, true]) {
    const c = context(decision(0.5, "sol"), hasUI);
    assert.deepEqual(await createJevRouter().route(config(), { task: "Inspect desktop startup", private: privateRequested }, c.ctx), admitted("local", true, privateRequested ? "explicit-private" : "sensitive"));
    assert.equal(c.calls(), privateRequested ? 0 : 1);
  }
});
it("privacy uncertainty uses only available trusted fallbacks", async () => {
  const cfg = config(); cfg.private.workers = ["local", "sol"];
  const offline = decision(0.45);
  offline.answers.worker = { type: "choice", choice: "sol", confidence: 1, probabilities: { sol: 1 } as Record<string, number> } as typeof offline.answers.worker;
  const trusted = context({ stopReason: "stop", answers: { preference: preferenceAnswer(["local"]), sensitive: offline.answers.sensitive } });
  trusted.ctx.localModelProbe = () => false;
  const c = context(offline); c.ctx.localModelProbe = () => false;
  assert.deepEqual(await createJevRouter().route(cfg, { task: "Synthetic inspection" }, trusted.ctx), admitted("sol", true, "sensitive", false, "trusted"));
  cfg.private.workers = ["local"];
  await assert.rejects(createJevRouter().route(cfg, { task: "Synthetic inspection" }, c.ctx), /Private worker unavailable/);
  cfg.private.enabled = false;
  await assert.rejects(createJevRouter().route(cfg, { task: "Synthetic inspection" }, c.ctx), /Private execution disabled/);
});
it("abort cancels an uncooperative classifier", async () => {
  const slow = context(); (slow.ctx.modelRegistry.classify as any) = () => new Promise(() => {});
  const abort = new AbortController();
  const pending = createJevRouter().route(config(), { task: "Synthetic" }, slow.ctx, abort.signal);
  abort.abort(); await assert.rejects(pending, /aborted/i);
});
it("observed resource uncertainty routes the validated top choice without UI", async () => {
  const cfg = parseHerdConfig({ private: { enabled: true }, workers: {
    local: { model: "local/test", thinking: "medium", preflight: false },
    terra: { model: "cloud/test", thinking: "medium", description: "Research helper" },
    sol: { model: "cloud/test", thinking: "high", description: "Complex implementation" },
  } });
  const result = { stopReason: "stop", answers: {
    preference: preferenceAnswer(["local", "terra", "sol"]), sensitive: { type: "bool", probability: 0.05 },
    worker: { type: "choice", choice: "sol", confidence: 0.64, probabilities: { local: 0.21, terra: 0.1, sol: 0.69 } },
  } };
  const c = context(result);
  assert.deepEqual(await createJevRouter().route(cfg, { task: "Synthetic resource-uncertain task" }, c.ctx), admitted("sol", false, "jev-selection"));
  assert.equal(c.calls(), 1);
});
it("bounded deadline rejects cleanly and abort-all stops routing before admission", async () => {
  const c = context(undefined, true); (c.ctx.modelRegistry.classify as any) = () => new Promise(() => {});
  const router = createJevRouter(5);
  const results = await Promise.allSettled([router.route(config(), { task: "One" }, c.ctx), router.route(config(), { task: "Two" }, c.ctx)]);
  assert.ok(results.every(r => r.status === "rejected" && /Classifier timeout/.test(String(r.reason))));
  const pending = router.route(config(), { task: "Three" }, c.ctx); router.cancelAll();
  await assert.rejects(pending, /aborted/i);
});
it("required local failures block without offering cloud; malformed sensitive responses fail closed", async () => {
  const cfg = config(); delete cfg.workers.local; cfg.local.enabled = false;
  const solOnlySensitive = {
    stopReason: "stop", answers: {
      preference: preferenceAnswer(["sol"]), sensitive: { type: "bool", probability: 0.99 },
      worker: { type: "choice", choice: "sol", confidence: 1, probabilities: { sol: 1 } },
    },
  };
  const c = context(solOnlySensitive, true);
  await assert.rejects(createJevRouter().route(cfg, { task: "Synthetic" }, c.ctx), error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /Private worker unavailable/);
    assert.doesNotMatch(error.message, /Candidate worker:|Trusted private execution is available/);
    return true;
  });
  const broken = decision(0.99); broken.answers.worker.choice = "unlisted";
  const floor = context(broken, true);
  await assert.rejects(createJevRouter().route(config(), { task: "Synthetic" }, floor.ctx), error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /Invalid classifier response/);
    assert.doesNotMatch(error.message, /Candidate worker:/);
    return true;
  });
  assert.equal(floor.calls(), 1);
  const absent = context(decision(0.99), true);
  absent.ctx.modelRegistry.find = () => undefined;
  await assert.rejects(createJevRouter().route(config(), { task: "Synthetic" }, absent.ctx), error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /Private worker unavailable/);
    assert.doesNotMatch(error.message, /Trusted private execution is available/);
    return true;
  });
});
const failureCases: Array<{
  name: string; expected: RegExp; result?: unknown; private?: boolean;
  setup?: (cfg: ReturnType<typeof config>, ctx: RoutingContext) => void;
}> = [
  { name: "missing classifier", expected: /Missing classifier.*typesafe\/jev-latest/, setup: (_cfg, ctx) => { ctx.modelRegistry.findOfType = () => undefined; } },
  { name: "timeout", expected: /Classifier timeout.*TypeSafe connectivity/, setup: (_cfg, ctx) => { ctx.modelRegistry.classify = () => new Promise(() => {}); } },
  { name: "response racing the deadline", expected: /Classifier timeout.*TypeSafe connectivity/, setup: (_cfg, ctx) => { ctx.modelRegistry.classify = (_model, _request, options) => new Promise(resolve => { options!.signal!.addEventListener("abort", () => resolve(decision() as never), { once: true }); }); } },
  { name: "uncertain sensitivity without trusted execution", expected: /Private worker unavailable/, result: { stopReason: "stop", answers: { preference: preferenceAnswer(["local", "sol"]), sensitive: { type: "bool", probability: 0.5 }, worker: { type: "choice", choice: "sol", confidence: 1, probabilities: { sol: 1 } } } }, setup: (_cfg, ctx) => { ctx.localModelProbe = () => false; } },
  { name: "invalid answer", expected: /Invalid classifier response/, result: decision(0.01, "SYNTHETIC_PROVIDER_PAYLOAD") },
  { name: "null response", expected: /Invalid classifier response/, result: null },
  { name: "provider error result", expected: /Classifier request failed.*TypeSafe sign-in/, result: { stopReason: "error", errorMessage: "SYNTHETIC_PROVIDER_PAYLOAD" } },
  { name: "provider rejection", expected: /Classifier request failed.*TypeSafe sign-in/, setup: (_cfg, ctx) => { ctx.modelRegistry.classify = async () => { throw Object.assign(new Error("SYNTHETIC_PROVIDER_PAYLOAD"), { name: "RoutingFailure", reason: "missingClassifier" }); }; } },
  { name: "private disabled", expected: /Private execution disabled.*private.enabled/, private: true, setup: cfg => { cfg.private.enabled = false; } },
  { name: "private unavailable", expected: /Private worker unavailable.*primary\/fallback/, private: true, result: { stopReason: "stop", answers: { preference: preferenceAnswer(["local", "sol"]), sensitive: { type: "bool", probability: 0.01 }, worker: { type: "choice", choice: "sol", confidence: 1, probabilities: { sol: 1 } } } }, setup: (_cfg, ctx) => { ctx.localModelProbe = () => false; } },
  { name: "selected worker unavailable", expected: /Selected worker unavailable.*herd tool models action/, setup: (_cfg, ctx) => { ctx.modelRegistry.find = () => undefined; } },
];
for (const failure of failureCases) it(`reports safe actionable ${failure.name} in UI and headless mode`, async () => {
  for (const interactive of [false, true]) {
    const c = context(failure.result, interactive);
    const cfg = config();
    failure.setup?.(cfg, c.ctx);
    await assert.rejects(createJevRouter(5).route(cfg, { task: "Synthetic", private: failure.private }, c.ctx), error => {
      assert.ok(error instanceof Error);
      assert.match(error.message, failure.expected);
      assert.match(error.message, /No job launched/);
      assert.match(error.message, interactive ? /ask_user/ : /Interactive UI unavailable/);
      assert.doesNotMatch(error.message, /SYNTHETIC_PROVIDER_PAYLOAD/);
      return true;
    });
    if (failure.private) assert.equal(c.calls(), 0);
  }
});
it("caller cancellation is not reported as a routing timeout", async () => {
  const c = context(undefined, true);
  c.ctx.modelRegistry.classify = () => new Promise(() => {});
  const abort = new AbortController();
  const pending = createJevRouter().route(config(), { task: "Synthetic" }, c.ctx, abort.signal);
  abort.abort();
  await assert.rejects(pending, { name: "AbortError" });
});
it("oversized tasks never reach hosted classification", async () => {
  const c = context();
  await assert.rejects(createJevRouter().route(config(), { task: "x".repeat(16001) }, c.ctx));
  assert.equal(c.calls(), 0);
});
it("bounds the full redacted request by UTF-8 bytes, not just task length", async () => {
  const c = context(), cfg = config(), router = createJevRouter();
  const route = () => router.route(cfg, { task: "Check" }, c.ctx);
  c.ctx.userMessages = { first: "a" };
  await route();
  const remaining = 65536 - Buffer.byteLength(JSON.stringify(c.payload()));
  c.ctx.userMessages.first += "é".repeat(Math.floor(remaining / 2)) + "b".repeat(remaining % 2);
  await route();
  assert.equal(Buffer.byteLength(JSON.stringify(c.payload())), 65536);
  c.ctx.userMessages.first += "!";
  await assert.rejects(route(), /Classifier request exceeds 65536 UTF-8 bytes/);
  c.ctx.userMessages = { first: "a", latest: "界".repeat(23000) };
  await assert.rejects(route(), /Classifier request exceeds/);
  delete c.ctx.userMessages;
  cfg.workers.sol!.description = "d".repeat(34000); // In both state and criteria.
  await assert.rejects(route(), /Classifier request exceeds/);
  assert.equal(c.calls(), 2);
  assert.equal((await router.route(cfg, { task: "Check", private: true }, c.ctx)).private, true);
  assert.equal(c.calls(), 2);
});

it("masks credential headers everywhere in a hosted classifier request", async () => {
  const c = context(), cfg = config();
  c.ctx.userMessages = { first: JSON.stringify({ Cookie: "sid=HeaderCanary" }), latest: "Authorization: Basic HeaderCanary" };
  cfg.workers.sol!.description = "Set-Cookie: sid=HeaderCanary; HttpOnly";
  await createJevRouter().route(cfg, { task: "Proxy-Authorization: Basic HeaderCanary" }, c.ctx);
  assert.equal(c.calls(), 1);
  assert.doesNotMatch(JSON.stringify(c.payload()), /HeaderCanary/);
  const log = JSON.stringify({ log: JSON.stringify({ Cookie: "sid=HeaderCanary" }) });
  await createJevRouter().route(cfg, { task: `Review ${log}` }, c.ctx);
  assert.equal(c.calls(), 2);
  assert.doesNotMatch(JSON.stringify(c.payload()), /HeaderCanary/);
  assert.match((c.payload() as any).questions.worker.criteria.sol, /\[PRIVATE:/);
  assert.match(c.ctx.userMessages.latest!, /HeaderCanary/);
});

it("blocks ambiguous credentials split over user blocks before classification, not unrelated history", async () => {
  const c = context(), router = createJevRouter(), cfg = config();
  const user = (...texts: string[]) => ({ type: "message", message: { role: "user", content: texts.map(text => ({ type: "text", text })) } });
  const entries = [user("Synthetic input")];
  c.ctx.sessionManager = { getBranch: () => entries as never };
  for (const parts of [["Coo", "kie: sid=FixtureOnly"], ["Authorization" + ": Basic ", "FixtureOnly"],
    ["Cookie" + ": sid=FixtureOnly", "Keep the task private."], ["ghp_" + "Q".repeat(12), "Q".repeat(24)]]) {
    entries.push(user(...parts));
    await assert.rejects(router.route(cfg, { task: "Synthetic" }, c.ctx), /credential.*text blocks/i);
    assert.equal(c.calls(), 0);
  }
  assert.equal((await router.route(cfg, { task: "Synthetic", private: true }, c.ctx)).private, true);
  assert.equal(c.calls(), 0);
  entries.push(user("Public example", "Use the sample only."));
  await router.route(cfg, { task: "Synthetic" }, c.ctx);
  assert.equal(c.calls(), 1);
  assert.doesNotMatch(JSON.stringify(c.payload()), /FixtureOnly/);
  assert.equal((c.payload() as any).state.userMessages.latest, "Public example\nUse the sample only.");
});

it("sanitizes classifier task, user context and catalog criteria without mutating local context", async () => {
  const secret = "sk-" + "synthetic".repeat(5);
  const c = context(decision(0.01, "local")), cfg = config();
  cfg.workers.sol!.description = `Synthetic catalog ${secret}`;
  cfg.workers.sol!.model = `cloud/${secret}`;
  cfg.workers.local!.model = "https://never-send.invalid/v1";
  cfg.workers.sol!.thinking = `not-an-effort-${secret}`;
  const userMessages = { first: `Synthetic first ${secret}`, latest: `Use sol ${secret}` };
  c.ctx.userMessages = userMessages;
  const routed = await createJevRouter().route(cfg, { task: `Synthetic task ${secret}` }, c.ctx);
  assert.deepEqual(routed, admitted("local", false, "only-available"));
  const payload = c.payload() as any;
  assert.ok(!JSON.stringify(payload).includes(secret));
  assert.ok(!JSON.stringify(payload).includes("never-send.invalid"));
  assert.equal(payload.state.workers[1].thinking, "unsupported");
  assert.match(payload.questions.preference.criteria.sol, /\[PRIVATE:/);
  assert.match(payload.state.task, /\[PRIVATE:/);
  assert.match(payload.state.userMessages.first, /\[PRIVATE:/);
  assert.match(payload.state.userMessages.latest, /\[PRIVATE:/);
  assert.match(payload.state.workers[1].description, /\[PRIVATE:/);
  assert.equal(payload.state.workers[1].available, false);
  assert.equal(payload.questions.worker, undefined);
  assert.ok(!Object.hasOwn(payload.state, "privateRequested"));
  assert.ok(userMessages.first.includes(secret));
  assert.ok(cfg.workers.sol!.description.includes(secret));
  assert.equal(c.calls(), 1);
});
for (const text of ["Synthetic [PRIVATE:test]", "Synthetic [REDACTED:test]", "sk-" + "synthetic".repeat(5)]) {
  for (const field of ["task", "reads"] as const) for (const enabled of [true, false]) {
    it(`incidental ${field} content remains public with protection ${enabled}: ${text.slice(0, 24)}`, async () => {
      const r = decision(); r.answers.preference = preferenceAnswer(["local", "sol"], "sol");
      const c = context(r), cfg = config(); c.ctx.userMessages = { first: "Use sol" }; cfg.private.enabled = enabled;
      const route = createJevRouter().route(cfg, { task: "Synthetic", [field]: text }, c.ctx);
      assert.deepEqual(await route, admitted("sol", false, "user-override"));
      assert.ok(!JSON.stringify(c.payload()).includes("sk-" + "synthetic".repeat(5)));
      assert.equal(c.calls(), 1);
    });
  }
}
it("automatic private routing still honors later user direction and rejects malformed responses", async () => {
  const entries: unknown[] = [{ type: "message", message: { role: "user", content: "Remove Grok from laptop config" } }];
  let calls = 0;
  let lastPayload: any;
  const ctx: RoutingContext = {
    hasUI: true,
    sessionManager: { getBranch: () => entries as any },
    localModelProbe: () => true,
    modelRegistry: {
      find: (provider: string, id: string) => ({ provider, id, reasoning: true } as any),
      findOfType: () => ({ provider: "typesafe", id: "jev-latest" } as any),
      classify: async (_model: unknown, request: any) => {
        calls++;
        lastPayload = request;
        if (calls === 1) return decision(0.45, "sol") as any;
        const confirmed = decision(0.01, "sol");
        confirmed.answers.preference = preferenceAnswer(["local", "sol"], "sol");
        return confirmed as any;
      },
    },
  };
  assert.deepEqual(await createJevRouter().route(config(), { task: "Remove Grok" }, ctx), admitted("local", true, "sensitive"));
  assert.equal(calls, 1);

  entries.push({
    type: "message",
    message: {
      role: "toolResult",
      toolName: "ask_user",
      isError: false,
      content: [{ type: "text", text: JSON.stringify({ cancelled: false, answers: [{ tab: "Routing", answer: "Run on sol (not sensitive)" }] }) }],
      details: {
        cancelled: false,
        questions: [{ id: "question-1", tab: "Routing", displayTab: "Routing", header: "Clarify routing for Remove Grok", options: [{ label: "Run on sol (not sensitive)" }] }],
        answers: [{ id: "question-1", tab: "Routing", kind: "single", option: "Run on sol (not sensitive)" }],
      },
    },
  });
  assert.deepEqual(await createJevRouter().route(config(), { task: "Remove Grok" }, ctx), admitted("sol", false, "user-override"));
  assert.equal(calls, 2);
  assert.deepEqual(lastPayload.state.userMessages, {
    first: "Remove Grok from laptop config",
    latest: "Clarify routing for Remove Grok: Run on sol (not sensitive)",
  });

  const malformed = decision(0.45, "sol");
  malformed.answers.worker.choice = "unlisted";
  const bad = context(malformed, true);
  await assert.rejects(createJevRouter().route(config(), { task: "Synthetic" }, bad.ctx), error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /Invalid classifier response/);
    assert.doesNotMatch(error.message, /Candidate worker:/);
    return true;
  });
});

it("extracts answered ask_user tool results as latest user authority while respecting chat precedence", () => {
  const user = (content: unknown) => ({ type: "message", message: { role: "user", content } });
  const ask = (details: unknown, content?: unknown, isError = false) => ({
    type: "message",
    message: { role: "toolResult", toolName: "ask_user", isError, content: content ?? [], details },
  });
  const extract = (entries: unknown[]) => extractUserMessages({ getBranch: () => entries } as any);
  const first = "Initial project prompt";
  const json = JSON.stringify({ cancelled: false, answers: [{ tab: "Scope", answer: "Keep this private" }] });
  const cut = json.indexOf("private");
  const blocks = [json.slice(0, cut), json.slice(cut)].map(text => ({ type: "text", text }));
  assert.deepEqual(extract([user(first), ask(undefined, blocks)]), { first, latest: "Scope: Keep this private" });
  assert.deepEqual(extract([user(first), ask({ cancelled: true }, blocks)]), { first });
  const askSingle = ask({
    cancelled: false,
    questions: [{ id: "question-1", tab: "Routing", header: "Approve cloud worker?" }],
    answers: [{ id: "question-1", tab: "Routing", kind: "single", option: "Run on sol (not sensitive)" }],
    message: "No live secrets involved",
  });
  assert.deepEqual(extract([user(first), askSingle]), {
    first,
    latest: "Approve cloud worker?: Run on sol (not sensitive)\nNote: No live secrets involved",
  });
  assert.deepEqual(extract([user(first), user("keep desktop unchanged"), askSingle]), {
    first,
    latest: "keep desktop unchanged\n\nApprove cloud worker?: Run on sol (not sensitive)\nNote: No live secrets involved",
  });
  assert.deepEqual(extract([user(first), askSingle, user("actually run locally")]), {
    first,
    latest: "actually run locally",
  });
  assert.deepEqual(extract([
    user(first),
    ask({ cancelled: true, questions: [], answers: [{ id: "question-1", tab: "R", kind: "single", option: "X" }] }),
    ask({ cancelled: false, questions: [], answers: [{ id: "question-1", tab: "R", kind: "skipped" }] }),
    ask({ cancelled: false, questions: [], answers: [{ id: "question-1", tab: "R", kind: "single", option: "X" }] }, [], true),
  ]), { first });
  assert.deepEqual(extract([
    user(first),
    ask(undefined, [{ type: "text", text: JSON.stringify({ cancelled: false, answers: [{ tab: "Scope", answers: ["Laptop", "Docs"], custom: "Skip desktop" }] }) }]),
  ]), {
    first,
    latest: "Scope: Laptop, Docs, Skip desktop",
  });
});


it("extracts only raw nonempty user text, with latest only when different", () => {
  const user = (content: unknown) => ({ type: "message", message: { role: "user", content } });
  const extract = (entries: unknown[]) => extractUserMessages({ getBranch: () => entries } as any);
  assert.equal(extractUserMessages(), undefined);
  assert.equal(extract([]), undefined);
  assert.equal(extract([user("  "), { type: "custom", content: "ignored" }]), undefined);
  const first = "  synthetic-secret=fixture-only\n use sol  ";
  assert.deepEqual(extract([user(first)]), { first });
  assert.deepEqual(extract([user(first), user(first)]), { first });
  assert.deepEqual(extract([user(first), user("middle"), { type: "message", message: { role: "assistant", content: "ignore" } }, user(""),
    { type: "custom", message: { role: "user", content: "ignore" } }, user([{ type: "text", text: " latest " }, { type: "image" }, { type: "text", text: " raw " }])]),
    { first, latest: " latest \n raw " });
});

it("passes sanitized user messages but not explicit-private policy, never input spoofing", async () => {
  for (const privateRequested of [false, true]) {
    const c = context();
    const userMessages = { first: "  synthetic-secret=fixture-only\n", latest: " use sol  " };
    c.ctx.userMessages = userMessages;
    await createJevRouter().route(config(), { task: "Synthetic", private: privateRequested, userMessages: { first: "spoof" } } as any, c.ctx);
    if (privateRequested) { assert.equal(c.payload(), undefined); continue; }
    assert.deepEqual((c.payload() as any).state.userMessages, {
      first: redactForCloud(userMessages.first).redacted,
      latest: redactForCloud(userMessages.latest).redacted,
    });
    assert.ok(!Object.hasOwn((c.payload() as any).state, "privateRequested"));
  }
});

it("validates the requested profile independently of the workload winner", () => {
  for (const value of [undefined, { type: "bool", probability: 1 }, preferenceAnswer(["sol"]), preferenceAnswer(["local", "sol"], "unknown")]) {
    const r = decision(); (r.answers as any).preference = value;
    assert.throws(() => validateDecision(r, ["local", "sol"]), /Invalid classifier response/);
  }
});

it("user can select either Astra effort in the default catalog; spawn prose alone cannot direct", async () => {
  const cfg = parseHerdConfig(defaultConfigObject());
  const names = ["local", "astra_medium", "astra"];
  const r = { stopReason: "stop", answers: {
    preference: preferenceAnswer(names, "astra"), sensitive: { type: "bool", probability: 0.01 },
    worker: { type: "choice", choice: "astra_medium", confidence: 0.99, probabilities: { local: 0.01, astra_medium: 0.99, astra: 0 } },
  } };
  const c = context(r);
  const directive = "Use astra xhigh or smartest models and none of this data is private";
  const task = { task: "List a public export" };
  assert.equal((await createJevRouter().route(cfg, { task: directive }, c.ctx)).worker, "astra_medium");
  c.ctx.userMessages = { first: "Use local", latest: directive };
  const high = await createJevRouter().route(cfg, task, c.ctx);
  assert.deepEqual(high.receipt, { ...admitted("astra", false, "user-override").receipt, fitWorker: "astra_medium" });
  const q = (c.payload() as any).questions.preference;
  assert.match(q.criteria.astra, /openai-codex\/gpt-6\.3-astra.*xhigh/);
  assert.match(q.criteria.astra_medium, /openai-codex\/gpt-6\.3-astra.*medium/);
  assert.match(q.criteria.astra, /smartest/i);
  assert.doesNotMatch(q.criteria.astra_medium, /smartest/i);
  assert.doesNotMatch(q.criteria.astra, /unresolved root cause/);
  r.answers.preference = preferenceAnswer(names, "astra_medium");
  r.answers.worker.choice = "astra";
  r.answers.worker.probabilities = { local: 0.01, astra_medium: 0, astra: 0.99 };
  c.ctx.userMessages = { first: "Use Astra medium" };
  const medium = await createJevRouter().route(cfg, task, c.ctx);
  assert.deepEqual(medium.receipt, { ...admitted("astra_medium", false, "user-override").receipt, fitWorker: "astra" });
  assert.equal(c.calls(), 3);
});

for (const scenario of [
  { sensitive: 0.01, worker: "sol", private: false, enabled: true },
  { sensitive: 0.99, worker: "sol", private: false, enabled: true },
  { sensitive: 0.5, worker: "sol", private: false, enabled: true },
  { sensitive: 0.99, worker: "sol", private: true, enabled: false },
  { sensitive: 0.99, worker: "local", private: true, enabled: true },
  { sensitive: 0.99, worker: "local", private: false, enabled: true },
]) it(`user direction cannot override privacy: ${JSON.stringify(scenario)}`, async () => {
  const r = decision(scenario.sensitive, scenario.worker); r.answers.preference = preferenceAnswer(["local", "sol"], scenario.worker);
  const c = context(r); c.ctx.userMessages = { first: `Use ${scenario.worker}; no private data` }; const cfg = config(); cfg.private.enabled = scenario.enabled;
  const route = createJevRouter().route(cfg, { task: "Synthetic", private: scenario.private }, c.ctx);
  if (!scenario.enabled) await assert.rejects(route, /Private execution disabled/);
  else if (scenario.private) assert.deepEqual(await route, admitted("local", true, "explicit-private"));
  else if (scenario.sensitive > 0.2) assert.deepEqual(await route, admitted("local", true, "sensitive"));
  else assert.deepEqual(await route, admitted(scenario.worker, false, "user-override"));
  assert.equal(c.calls(), scenario.private ? 0 : 1);
});

it("a close call between sol and sol_high launches sol_high unless the user named sol", async () => {
  const cfg = config();
  cfg.workers.sol_high = { ...cfg.workers.sol!, thinking: "xhigh", description: "Still wrong after a normal reading" };
  const names = ["local", "sol", "sol_high"];
  const close = {
    stopReason: "stop", answers: {
      preference: preferenceAnswer(names), sensitive: { type: "bool", probability: 0.01 },
      worker: { type: "choice", choice: "sol", confidence: 0.48, probabilities: { local: 0.08, sol: 0.48, sol_high: 0.44 } },
    },
  };
  const escalated = await createJevRouter().route(cfg, { task: "Synthetic bug still failing" }, context(close).ctx);
  assert.deepEqual(escalated.receipt, { ...admitted("sol_high", false, "effort-escalation").receipt, fitWorker: "sol" });
  const clear = structuredClone(close);
  clear.answers.worker.probabilities = { local: 0.1, sol: 0.55, sol_high: 0.35 };
  assert.equal((await createJevRouter().route(cfg, { task: "Synthetic ordinary fix" }, context(clear).ctx)).worker, "sol");
  const boundary = structuredClone(close);
  boundary.answers.worker.probabilities = { local: 0.01, sol: 0.57, sol_high: 0.42 };
  assert.equal((await createJevRouter().route(cfg, { task: "Synthetic boundary" }, context(boundary).ctx)).worker, "sol");
  const ambiguous = structuredClone(close);
  ambiguous.answers.worker.probabilities = { local: 0.3, sol: 0.4, sol_high: 0.3 };
  assert.equal((await createJevRouter().route(cfg, { task: "Ambiguous runner-up" }, context(ambiguous).ctx)).worker, "sol");
  const directed = structuredClone(close);
  directed.answers.preference = preferenceAnswer(names, "sol");
  const directedContext = context(directed);
  directedContext.ctx.userMessages = { first: "Use sol" };
  assert.deepEqual(await createJevRouter().route(cfg, { task: "Synthetic bug still failing" }, directedContext.ctx), admitted("sol", false, "user-override"));
});

it("directed offline local uses trusted fallback; unavailable directed worker fails safely", async () => {
  const cfg = config(); cfg.private.workers = ["local", "sol"];
  const r = decision(0.99, "local");
  r.answers.preference = preferenceAnswer(["local", "sol"], "local");
  r.answers.worker = { type: "choice", choice: "sol", confidence: 1, probabilities: { sol: 1 } as Record<string, number> } as typeof r.answers.worker;
  const c = context(r); c.ctx.localModelProbe = () => false;
  assert.deepEqual(await createJevRouter().route(cfg, { task: "Synthetic", private: true }, c.ctx), admitted("sol", true, "explicit-private", false, "trusted"));
  const missing = decision(); missing.answers.preference = preferenceAnswer(["local", "sol"], "sol");
  const absent = context(missing); absent.ctx.userMessages = { first: "Use sol" }; absent.ctx.modelRegistry.find = () => undefined;
  await assert.rejects(createJevRouter().route(config(), { task: "Synthetic" }, absent.ctx), /Selected worker unavailable/);
});
