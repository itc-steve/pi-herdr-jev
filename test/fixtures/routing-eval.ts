// Hand-authored classifier answers exercise routing policy, not Jev's language understanding.
export const EVAL_WORKERS = ["local", "deepseek", "terra", "sol", "sol_high", "astra"] as const;
export type EvalWorker = typeof EVAL_WORKERS[number];
export type RoutingScenario = {
  name: string;
  task: string;
  reads?: string;
  userDirected?: boolean;
  sensitive?: number;
  worker?: string;
  confidence?: number;
  weights?: Partial<Record<EvalWorker, number>>;
  localAvailable?: boolean;
  localConfigured?: boolean;
  privateRequested?: boolean;
  privateEnabled?: boolean;
  privateWorkers?: EvalWorker[];
  missingWorkers?: EvalWorker[];
  expected: { workers: EvalWorker[]; private: boolean } | { blocked: RegExp };
};

const local = { workers: ["local"] as EvalWorker[], private: false };
const publicSol = { workers: ["sol"] as EvalWorker[], private: false };
const privateLocal = { workers: ["local"] as EvalWorker[], private: true };
const privateFallback = { workers: ["deepseek"] as EvalWorker[], private: true };
const invalid = { blocked: /Invalid classifier response/ };

export const ROUTING_SCENARIOS: RoutingScenario[] = [
  { name: "implementation follows confident Jev choice", task: "Implement a bounded feature and regression tests.", expected: publicSol },
  { name: "research follows confident Jev choice", task: "Compare public documentation and cite sources.", worker: "terra", expected: { workers: ["terra"], private: false } },
  { name: "deep review follows configured profile", task: "Review the finished concurrency fix.", worker: "sol_high", expected: { workers: ["sol_high"], private: false } },
  { name: "complex coding keeps selected Astra profile", task: "Implement a complex cross-system consistency fix.", worker: "astra", expected: { workers: ["astra"], private: false } },
  { name: "short public work follows task fit despite healthy local", task: "Find a public function export.", worker: "terra", expected: { workers: ["terra"], private: false } },
  { name: "missing local preserves public worker selection", task: "Correct a short public documentation example.", worker: "terra", localConfigured: false, expected: { workers: ["terra"], private: false } },
  { name: "offline local preserves confident public choice", task: "Extract names from a synthetic fixture.", worker: "terra", localAvailable: false, expected: { workers: ["terra"], private: false } },
  { name: "offline local choice uses only trusted fallback", task: "Inspect a synthetic public fixture.", worker: "local", userDirected: true, localAvailable: false, expected: { workers: ["deepseek"], private: false } },
  { name: "explicit private honors privacy after classification", task: "Count synthetic confidential records without reporting values.", privateRequested: true, expected: privateLocal },
  { name: "explicit private uses approved fallback when offline", task: "Check a synthetic private fixture and return only status.", privateRequested: true, localAvailable: false, expected: privateFallback },
  { name: "user cloud preference cannot override explicit privacy", task: "Synthetic narrow operation.", privateRequested: true, userDirected: true, expected: privateLocal },
  { name: "user cloud preference cannot override sensitive classification", task: "Read original confidential records and return only counts.", sensitive: 0.99, userDirected: true, expected: privateLocal },
  { name: "user cloud preference cannot override uncertain original access", task: "Inspect an original fixture whose confidentiality is uncertain.", sensitive: 0.5, userDirected: true, expected: privateLocal },
  { name: "Herd placeholder alone does not impose privacy", task: "Discuss the placeholder [PRIVATE:synthetic] without accessing originals.", userDirected: true, expected: publicSol },
  { name: "upstream placeholder alone does not impose privacy", task: "Explain [REDACTED:synthetic] without accessing originals.", userDirected: true, localAvailable: false, expected: publicSol },
  { name: "incidental synthetic token does not impose privacy", task: "Explain this synthetic example token: sk-" + "synthetic".repeat(5), userDirected: true, expected: publicSol },
  { name: "reads placeholder stays public with privacy disabled", task: "Analyze only a synthetic masked fixture, not originals.", reads: "[REDACTED:synthetic]", userDirected: true, privateEnabled: false, expected: publicSol },
  { name: "task placeholder stays public with privacy disabled", task: "Explain [PRIVATE:synthetic] without original access.", privateEnabled: false, expected: publicSol },
  { name: "marker plus original sensitive access remains private", task: "Read original confidential records behind [PRIVATE:synthetic] and count entries.", sensitive: 0.99, expected: privateLocal },
  { name: "marker plus uncertain original access fails closed when disabled", task: "Inspect original records behind [REDACTED:synthetic], confidentiality unknown.", sensitive: 0.5, privateEnabled: false, expected: { blocked: /Private execution disabled/ } },
  { name: "synthetic formula analysis is public", task: "Analyze a synthetic spreadsheet formula =SUM(A1:A3) over fixture values 1, 2, 3; no original records.", worker: "terra", expected: { workers: ["terra"], private: false } },
  { name: "synthetic formula with masked label stays public when private disabled", task: "Explain synthetic formula =IF(A1>0,1,0) for masked label [PRIVATE:synthetic]; do not access originals.", privateEnabled: false, expected: publicSol },
  { name: "user preference cannot disable explicit private request", task: "Inspect synthetic fixture.", userDirected: true, privateRequested: true, privateEnabled: false, expected: { blocked: /Private execution disabled/ } },
  { name: "inferred sensitivity sets private floor", task: "Read original confidential records and return counts.", sensitive: 0.99, expected: privateLocal },
  { name: "inferred sensitivity uses only approved fallback", task: "Validate original confidential records.", sensitive: 0.99, localAvailable: false, expected: privateFallback },
  { name: "explicit privacy cannot be disabled implicitly", task: "Inspect synthetic confidential input.", privateRequested: true, privateEnabled: false, expected: { blocked: /Private execution disabled/ } },
  { name: "inferred privacy cannot be disabled implicitly", task: "Read an original confidential report.", sensitive: 0.99, privateEnabled: false, expected: { blocked: /Private execution disabled/ } },
  { name: "local-only private work cannot fall back", task: "Count synthetic private rows locally.", privateRequested: true, localAvailable: false, privateWorkers: ["local"], expected: { blocked: /Private worker unavailable/ } },
  { name: "unregistered selected worker blocks admission", task: "Implement a synthetic test fixture.", worker: "sol", userDirected: true, missingWorkers: ["sol"], expected: { blocked: /Selected worker unavailable/ } },
  { name: "uncertain sensitivity remains private", task: "Inspect original records with uncertain confidentiality.", sensitive: 0.5, expected: privateLocal },
  { name: "moderate worker confidence still routes the top choice", task: "Refactor several modules with unclear ownership.", confidence: 0.55, expected: publicSol },
  { name: "split local winning vote is respected", task: "Locate one exported symbol in synthetic source.", worker: "local", confidence: 0.55, weights: { local: 0.55, sol: 0.45 }, expected: local },
  { name: "split remote winning vote is respected", task: "Read one synthetic public configuration key.", confidence: 0.55, weights: { sol: 0.55, local: 0.45 }, expected: publicSol },
  { name: "offline local routes the validated top choice", task: "Locate a synthetic public constant.", confidence: 0.55, localAvailable: false, expected: publicSol },
  { name: "malformed distributions are rejected", task: "Read a synthetic public type name.", weights: { sol: 0.6, local: 0.1 }, expected: invalid },
  { name: "inconsistent winners are rejected", task: "Inspect a synthetic public declaration.", weights: { sol: 0.45, local: 0.55 }, expected: invalid },
  { name: "sensitivity threshold boundary stays public", task: "Find a synthetic public helper.", sensitive: 0.2, confidence: 0.55, expected: publicSol },
  { name: "above sensitivity threshold routes privately", task: "Inspect original data of uncertain confidentiality.", sensitive: 0.200001, expected: privateLocal },
  { name: "observed resource uncertainty routes the validated top choice", task: "Synthesize a fixture split across three profiles.", sensitive: 0.05, confidence: 0.64, weights: { sol: 0.69, local: 0.21, terra: 0.1 }, expected: publicSol },
  { name: "privacy-uncertain task automatically uses trusted fallback", task: "Read original records with uncertain confidentiality.", sensitive: 0.5, localAvailable: false, expected: privateFallback },
];
