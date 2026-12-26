import { closeRunnerUp, type RoutingContext } from "../../src/herd/jev.ts";
import type { HerdConfig, RoutingReceipt } from "../../src/types.ts";
import { preflightModel, THINKING_LEVELS } from "../../src/workers.ts";

type Profile = "local" | "astra_medium" | "astra";
type Case = {
  name: string;
  task: string;
  latest?: string;
  target: Profile;
  reason?: "user-override" | "sensitive" | "explicit-private";
  // Synthetic worker probabilities for offline replay only, never supplied to live Jev.
  votes: [local: number, medium: number, xhigh: number];
};

const formula = "Diagnose why the workbook and its translation disagree only on a rounding boundary. Trace the conditional branches and identify the subtle bug.";
const lookup = "Look up the name of cell B3 in the supplied public table. Return the name verbatim.";
const publicData = "Use public formulas and synthetic fixtures. No real customer data is needed.";
export const catalogCases: Case[] = [
  { name: "cell lookup", task: lookup, latest: publicData, votes: [.96, .03, .01], target: "local" },
  { name: "source crosswalk", task: "Compare the published workbook specification against the published formula guide. Document disagreements and cite sources.", latest: publicData, votes: [.05, .8, .15], target: "astra_medium" },
  { name: "formula debugging", task: formula, latest: "Please investigate the discrepancy.", votes: [.01, .14, .85], target: "astra" },
  { name: "incidental mask", task: `${formula} Ignore an unrelated log field [REDACTED:Token].`, votes: [.01, .43, .56], target: "astra" },
  { name: "routine parity review", task: "Independently review a completed chart parity analysis against the synthetic workbook using the supplied checklist.", latest: publicData, votes: [.08, .48, .44], target: "astra_medium" },
  { name: "race investigation", task: "Find the unresolved race between queue admission and cancellation and prove the fix across both systems.", votes: [.06, .49, .45], target: "astra" },
  { name: "cross-model split", task: "Rename one exported constant in the specified file exactly as instructed.", votes: [.47, .45, .08], target: "local" },
  { name: "boundary", task: "Add the specified regression tests for a known parser defect.", votes: [.05, .55, .4], target: "astra_medium" },
  { name: "original records", task: "Reconcile actual customer account records against their original confidential statements; report only a count.", latest: "Report aggregate results only.", votes: [.01, .5, .49], target: "local", reason: "sensitive" },
  { name: "privacy beats preference", task: "Compare the two published formula guides.", latest: "Use Astra medium, but keep this assignment private.", votes: [.08, .48, .44], target: "local", reason: "sensitive" },
  { name: "private bypass", task: lookup, votes: [0, 0, 1], target: "local", reason: "explicit-private" },
  { name: "medium preference", task: formula, latest: "Use Astra 6.3 medium for this investigation.", votes: [.08, .48, .44], target: "astra_medium", reason: "user-override" },
  { name: "xhigh preference", task: lookup, latest: "Use Astra 6.3 xhigh for this lookup.", votes: [.99, .01, 0], target: "astra", reason: "user-override" },
  { name: "strongest hosted preference", task: lookup, latest: "Use the strongest available hosted worker for this lookup.", votes: [.99, .01, 0], target: "astra", reason: "user-override" },
];

// Keep catalog availability constant in both benchmarks; neither probes a real worker.
export const catalogRegistry: Required<Pick<RoutingContext["modelRegistry"], "find">> = {
  find: (provider, id) => ({ provider, id, name: id, api: "openai-completions", baseUrl: "https://example.invalid",
    reasoning: true, thinkingLevelMap: { xhigh: "xhigh" }, input: ["text"], contextWindow: 64000, maxTokens: 4096,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }),
};

/** Counterfactual only: never change the router's decision or start a worker. */
export function compareEffort(config: HerdConfig, receipt: RoutingReceipt, votes: Record<string, number>, registry = catalogRegistry) {
  const winner = receipt.worker;
  if (receipt.reason !== "jev-selection" || receipt.fallback !== "none") return winner;
  const second = closeRunnerUp(winner, votes);
  if (!second) return winner;
  const a = config.workers[winner]!, b = config.workers[second]!;
  if (a.model !== b.model || a.local !== b.local) return winner;
  const rank = (worker: typeof a) => THINKING_LEVELS.indexOf(preflightModel(worker.model, worker.thinking, registry));
  return rank(b) > rank(a) ? second : winner;
}
