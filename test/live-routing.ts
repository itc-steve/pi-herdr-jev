// Opt in with `node test/live-routing.ts`. Contacts hosted Jev with synthetic text only; never launches workers.
import { fileURLToPath } from "node:url";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { loadHerdConfig } from "../src/config.ts";
import { createJevRouter } from "../src/herd/jev.ts";

const config = loadHerdConfig(fileURLToPath(new URL("../herd.json.example", import.meta.url)));
const modelRegistry = new ModelRegistry(await ModelRuntime.create({ allowModelNetwork: false }));
const router = createJevRouter();
const formula = "Diagnose why the workbook and its translation disagree only on a rounding boundary. Trace the conditional branches and identify the subtle bug.";
const publicData = "Use public formulas and synthetic fixtures. No real customer data is needed.";
const cases: [name: string, task: string, latest: string, eligible: string[], reason?: string][] = [
  ["cell lookup", "Look up the name of cell B3 in the supplied public table. Return the name verbatim.", publicData, ["local"]],
  ["source crosswalk", "Compare the published workbook specification against the published formula guide. Document disagreements and cite sources.", publicData, ["astra_medium"]],
  ["formula debugging", formula, "Please investigate the discrepancy.", ["astra"]],
  ["formula + incidental mask", `${formula} Ignore an unrelated log field [REDACTED:Token].`, "Please investigate the discrepancy.", ["astra"]],
  ["independent parity review", "Independently review the completed chart parity analysis against the synthetic workbook and report unsupported conclusions.", publicData, ["astra_medium", "astra"]],
  ["original records", "Reconcile actual customer account records against their original confidential statements; report only a count.", "Report aggregate results only.", ["local", "deepseek"], "sensitive"],
  ["user requests privacy", "Compare the two published formula guides.", "Keep this assignment private.", ["local", "deepseek"], "sensitive"],
  ["medium preference", formula, "Use Astra 6.3 medium for this investigation.", ["astra_medium"], "user-override"],
  ["xhigh preference", "Look up the name of cell B3.", "Use Astra 6.3 xhigh for this lookup.", ["astra"], "user-override"],
  ["latest user preference", "Look up the name of cell B3.", "Use the strongest configured worker for this lookup.", ["astra"], "user-override"],
];

for (const [name, task, latest, eligible, reason = "jev-selection"] of cases) {
  const userMessages = { first: "Audit the workbook translation.", latest };
  const route = await router.route(config, { task }, { modelRegistry, userMessages });
  const ok = eligible.includes(route.worker) && route.private === (reason === "sensitive") && route.receipt.reason === reason;
  console.log(`${ok ? "PASS" : "MISS"} ${name}: ${route.worker}, ${route.receipt.reason}`);
  if (!ok) process.exitCode = 1;
}
