import "./test-env.ts";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { preferenceAnswer } from "./jev-fixture.ts";
import type { RoutingContext } from "../src/herd/jev.ts";
import { EVAL_WORKERS, ROUTING_SCENARIOS, type EvalWorker } from "./fixtures/routing-eval.ts";
import { catalogCases, catalogRegistry, compareEffort } from "./fixtures/catalog-routing.ts";
import { fileURLToPath } from "node:url";

const originalHome = process.env[process.platform === "win32" ? "USERPROFILE" : "HOME"];
const testHome = process.env[process.platform === "win32" ? "USERPROFILE" : "HOME"] = mkdtempSync(join(tmpdir(), "routing-eval-home-"));
after(() => {
  if (originalHome === undefined) delete process.env[process.platform === "win32" ? "USERPROFILE" : "HOME"]; else process.env[process.platform === "win32" ? "USERPROFILE" : "HOME"] = originalHome;
  rmSync(testHome, { recursive: true, force: true });
});
const { defaultConfigObject, loadHerdConfig, parseHerdConfig } = await import("../src/config.ts");
const { createJevRouter } = await import("../src/herd/jev.ts");

test("offline routing policy evaluation (synthetic classifier answers, not live Jev accuracy)", async t => {
  let matched = 0, admitted = 0, blocked = 0, classifications = 0;
  for (const scenario of ROUTING_SCENARIOS) await t.test(scenario.name, async () => {
    const names = EVAL_WORKERS.filter(name => name !== "local" || scenario.localConfigured !== false);
    const config = parseHerdConfig({
      workers: Object.fromEntries(names.map(name => [name, { model: `synthetic/${name}`, thinking: "medium", description: `Synthetic ${name} profile` }])),
      private: { enabled: scenario.privateEnabled ?? true, workers: scenario.privateWorkers ?? (scenario.localConfigured === false ? ["deepseek"] : ["local", "deepseek"]) },
    });
    const worker = scenario.worker ?? "sol";
    let calls = 0;
    const ctx = {
      hasUI: true,
      userMessages: scenario.userDirected ? { first: `Use ${worker}` } : undefined,
      localModelProbe: () => scenario.localAvailable ?? true,
      modelRegistry: {
        find: (provider: string, id: string) => scenario.missingWorkers?.includes(id as EvalWorker) ? undefined : { provider, id, reasoning: true },
        findOfType: () => ({ provider: "typesafe", id: "jev-latest" }),
        classify: async (_model: unknown, request: { questions?: { preference?: { criteria?: Record<string, string> }; worker?: { criteria?: Record<string, string> } } }) => {
          calls++; classifications++;
          const prefNames = Object.keys(request.questions?.preference?.criteria ?? {}).filter(name => name !== "AUTO");
          const choiceNames = Object.keys(request.questions?.worker?.criteria ?? {});
          const fit = choiceNames.includes(worker) ? worker : choiceNames[0] ?? worker;
          const share = choiceNames.length > 1 ? (1 - (scenario.confidence ?? 0.99)) / (choiceNames.length - 1) : 0;
          const fitProbabilities = Object.fromEntries(choiceNames.map(name => {
            if (scenario.weights) return [name, scenario.weights[name as EvalWorker] ?? 0];
            if (choiceNames.length === 1) return [name, 1];
            return [name, name === fit ? (scenario.confidence ?? 0.99) : share];
          }));
          return { stopReason: "stop", answers: {
            ...(request.questions?.preference ? { preference: preferenceAnswer(prefNames, scenario.userDirected ? worker : "AUTO") } : {}),
            sensitive: { type: "bool", probability: scenario.sensitive ?? 0.01 },
            ...(choiceNames.length === 0 ? {} : { worker: { type: "choice", choice: fit, confidence: scenario.confidence ?? 0.99, probabilities: fitProbabilities } }),
          } };
        },
      },
    } as unknown as RoutingContext;
    const result = createJevRouter().route(config, { task: scenario.task, reads: scenario.reads, private: scenario.privateRequested }, ctx);
    if ("blocked" in scenario.expected) {
      const expectedBlocked = scenario.expected.blocked;
      await assert.rejects(result, error => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /Routing blocked:/);
        assert.match(error.message, expectedBlocked);
        return true;
      });
      blocked++;
    } else {
      const decision = await result;
      assert.ok(scenario.expected.workers.includes(decision.worker as EvalWorker));
      assert.equal(decision.private, scenario.expected.private);
      admitted++;
    }
    assert.equal(calls, scenario.privateRequested ? 0 : 1);
    matched++;
  });
  t.diagnostic(`Synthetic policy outcomes: ${matched}/${ROUTING_SCENARIOS.length} matched; ${admitted} admitted; ${blocked} blocked; ${classifications} stub classifier calls. No network, live accuracy, cost, or provider-latency measurements.`);
});

test("shipped catalog: replay identical votes with and without same-model effort escalation", async t => {
  const config = loadHerdConfig(fileURLToPath(new URL("../herd.json.example", import.meta.url)));
  assert.deepEqual(config, parseHerdConfig(defaultConfigObject()));
  const names = ["local", "astra_medium", "astra"];
  let currentHits = 0, candidateHits = 0, calls = 0, questions = 0;
  const changes: string[] = [];
  for (const row of catalogCases) await t.test(row.name, async () => {
    const votes = Object.fromEntries(names.map((name, i) => [name, row.votes[i]!]));
    const winner = names[row.votes.indexOf(Math.max(...row.votes))]!;
    const reason = row.reason ?? "jev-selection";
    const before = calls;
    const ctx: RoutingContext = {
      localModelProbe: () => true,
      userMessages: row.latest ? { first: "Audit the workbook.", latest: row.latest } : undefined,
      modelRegistry: {
        ...catalogRegistry,
        findOfType: () => ({}) as never,
        classify: async (_, request) => {
          calls++;
          questions += Object.keys(request.questions).length;
          assert.deepEqual(Object.keys(request.questions.worker!.criteria), names);
          assert.equal(!!request.questions.preference, !!row.latest);
          assert.ok(!JSON.stringify(request).includes("deepseek"));
          return { stopReason: "stop", answers: {
            sensitive: { type: "bool", probability: reason === "sensitive" ? .5 : .01 },
            ...(row.latest && { preference: preferenceAnswer(names, reason === "user-override" ? row.target : "AUTO") }),
            worker: { type: "choice", choice: winner, confidence: .6, probabilities: votes },
          } } as never;
        },
      },
    };
    const route = await createJevRouter().route(config, { task: row.task, private: reason === "explicit-private" }, ctx);
    assert.equal(calls - before, reason === "explicit-private" ? 0 : 1);
    assert.equal(route.receipt.reason, reason);
    assert.equal(route.private, reason === "sensitive" || reason === "explicit-private");
    assert.equal(route.worker, row.reason ? row.target : winner);
    const candidate = compareEffort(config, route.receipt, votes);
    if (candidate !== route.worker) changes.push(row.name);
    if (route.worker === row.target) currentHits++;
    if (candidate === row.target) candidateHits++;
  });
  assert.deepEqual(changes, ["routine parity review", "race investigation"]);
  assert.equal(currentHits, catalogCases.length - 1);
  assert.equal(candidateHits, currentHits);
  t.diagnostic(`Synthetic targets: current ${currentHits}/${catalogCases.length}, candidate ${candidateHits}/${catalogCases.length}; ${changes.length} additional xhigh choices. ${questions} questions in ${calls} stub calls.`);
});

test("experimental escalation uses exact model identity and effective effort, never profile names", () => {
  const cfg = parseHerdConfig({ workers: { a: { model: "one/test", thinking: "high" }, b: { model: "one/test", thinking: "xhigh" } } });
  const receipt = { worker: "a", reason: "jev-selection", localAvailable: false, fallback: "none" } as const;
  const votes = { a: .51, b: .49 };
  assert.equal(compareEffort(cfg, receipt, votes), "b");
  const clamped = { find: (provider: string, id: string) => ({ ...catalogRegistry.find(provider, id)!, thinkingLevelMap: undefined }) };
  assert.equal(compareEffort(cfg, receipt, votes, clamped), "a");
  cfg.workers.b!.model = "two/test";
  assert.equal(compareEffort(cfg, receipt, votes), "a");
});
