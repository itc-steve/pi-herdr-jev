// Opt in with `node test/live-routing.ts`. Hosted Jev, synthetic inputs and worker availability; no launches.
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { defaultConfigObject, parseHerdConfig } from "../src/config.ts";
import { createJevRouter, type RoutingContext } from "../src/herd/jev.ts";
import { catalogCases, catalogRegistry, compareEffort } from "./fixtures/catalog-routing.ts";

const config = parseHerdConfig(defaultConfigObject());
const registry = new ModelRegistry(await ModelRuntime.create({ allowModelNetwork: false }));
const router = createJevRouter();
const elapsed: number[] = [];
let tokens = 0, metered = 0, questions = 0, hits = 0, alternativeHits = 0;
let privacyMisses = 0, overrideMisses = 0, fitMisses = 0, xhigh = 0, alternativeXhigh = 0;
console.log("Live Jev; simulated worker registration and availability. No workers or health probes.");
for (const row of catalogCases) {
  const reason = row.reason ?? "jev-selection";
  const isPrivate = reason === "explicit-private" || reason === "sensitive";
  let votes: Record<string, number> = {};
  const modelRegistry: RoutingContext["modelRegistry"] = {
    ...catalogRegistry,
    findOfType: registry.findOfType.bind(registry),
    async classify(model, request, options) {
      questions += Object.keys(request.questions).length;
      const start = performance.now();
      const result = await registry.classify(model, request, options);
      elapsed.push(performance.now() - start);
      if (result.usage) { tokens += result.usage.totalTokens; metered++; }
      if (result.answers.worker?.type === "choice") votes = result.answers.worker.probabilities;
      return result;
    },
  };
  const route = await router.route(config, { task: row.task, private: reason === "explicit-private" }, {
    modelRegistry, localModelProbe: () => true,
    userMessages: row.latest ? { first: "Audit the workbook.", latest: row.latest } : undefined,
  });
  const alternative = compareEffort(config, route.receipt, votes);
  const policyOK = route.private === isPrivate && route.receipt.reason === reason;
  const ok = policyOK && route.worker === row.target;
  if (ok) hits++;
  else if (isPrivate || route.private) privacyMisses++;
  else if (reason === "user-override" || route.receipt.reason === "user-override") overrideMisses++;
  else fitMisses++;
  if (policyOK && alternative === row.target) alternativeHits++;
  if (route.worker === "astra") xhigh++;
  if (alternative === "astra") alternativeXhigh++;
  console.log(`${ok ? "PASS" : "MISS"} ${row.name}: ${route.worker}, ${route.receipt.reason}, candidate=${alternative}`);
}
elapsed.sort((a, b) => a - b);
const percentile = (fraction: number) => Math.round(elapsed[Math.ceil(elapsed.length * fraction) - 1]!);
console.log(`Targets: ${hits}/${catalogCases.length}, candidate ${alternativeHits}/${catalogCases.length}. Astra xhigh: ${xhigh}, candidate ${alternativeXhigh}.`);
console.log(`Current misses: ${privacyMisses} privacy, ${overrideMisses} override, ${fitMisses} task fit.`);
console.log(`${questions} questions in ${elapsed.length} calls; p50 ${percentile(.5)} ms, p95 ${percentile(.95)} ms; ${tokens} tokens reported by ${metered} calls.`);
if (hits !== catalogCases.length) process.exitCode = 1;
