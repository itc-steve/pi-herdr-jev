import "./test-env.ts";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { preferenceAnswer } from "./jev-fixture.ts";
import type { RoutingContext } from "../src/herd/jev.ts";
import { EVAL_WORKERS, ROUTING_SCENARIOS, type EvalWorker } from "./fixtures/routing-eval.ts";

const originalHome = process.env[process.platform === "win32" ? "USERPROFILE" : "HOME"];
const testHome = process.env[process.platform === "win32" ? "USERPROFILE" : "HOME"] = mkdtempSync(join(tmpdir(), "routing-eval-home-"));
after(() => {
  if (originalHome === undefined) delete process.env[process.platform === "win32" ? "USERPROFILE" : "HOME"]; else process.env[process.platform === "win32" ? "USERPROFILE" : "HOME"] = originalHome;
  rmSync(testHome, { recursive: true, force: true });
});
const { parseHerdConfig } = await import("../src/config.ts");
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
            preference: preferenceAnswer(prefNames, scenario.userDirected ? worker : "AUTO"),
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
