import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type {
  CatalogEntry,
  HerdConfig,
  HerdDefaults,
  IsolationMode,
  LocalConfig,
  PrivateConfig,
  ResultDelivery,
  Role,
  WorkerConfig,
} from "./types.ts";

const DEFAULT_MAX_MODEL_CONCURRENT = 2;
const DEFAULT_TIMEOUT_MS = 600_000;
const DEFAULT_LOCAL_MODEL = "sglang/RadixArk/Qwen4-35B-A3B-NVFP4";

const DO_ALIASES = new Set(["do"]);
const THINK_ALIASES = new Set([
  "think",
  "review",
  "plan",
  "architect",
  "verify",
]);

/**
 * Competing herdr / ask-user extension basenames — refuse to load if found in Pi settings.
 * Scopes are intentionally anonymized; matching is by package basename (see
 * isCompetingPackageName) so any scope of a listed name is detected.
 */
export const COMPETING_PACKAGE_NAMES = [
  "pi-herdr",
  "pi-ask-complete",
  "pi-custom-herdr",
] as const;

/** Match a full package name (scoped or unscoped) against the competing basenames. */
export function isCompetingPackageName(name: string): boolean {
  const base = name.split("/").pop() ?? "";
  return (COMPETING_PACKAGE_NAMES as readonly string[]).includes(base);
}

export function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}

export function defaultHerdPath(): string {
  return resolve(getAgentDir(), "herd.json");
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function isIsolation(value: unknown): value is IsolationMode {
  return value === "none" || value === "worktree";
}

function normalizeEntry(raw: unknown, index: number, bucket: string): CatalogEntry {
  if (!raw || typeof raw !== "object") {
    throw new Error(`herd.json ${bucket}[${index}] must be an object`);
  }
  const obj = raw as Record<string, unknown>;
  const model = typeof obj.model === "string" ? obj.model.trim() : "";
  const thinking = typeof obj.thinking === "string" ? obj.thinking.trim() : "";
  if (!model || !thinking) {
    throw new Error(
      `herd.json ${bucket}[${index}] requires non-empty model and thinking`,
    );
  }
  const entry: CatalogEntry = { model, thinking };
  if (typeof obj.local === "boolean") entry.local = obj.local;
  return entry;
}

function normalizeBucket(raw: unknown, bucket: string): CatalogEntry[] {
  if (raw == null) return [];
  if (!Array.isArray(raw)) {
    throw new Error(`herd.json "${bucket}" must be an array`);
  }
  return raw.map((item, i) => normalizeEntry(item, i, bucket));
}

function normalizeResultDelivery(raw: unknown): ResultDelivery {
  return raw === "full" ? "full" : "pointer";
}

function normalizeLocal(raw: unknown): LocalConfig {
  const obj =
    raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const model =
    typeof obj.model === "string" && obj.model.trim()
      ? obj.model.trim()
      : DEFAULT_LOCAL_MODEL;
  const thinking =
    typeof obj.thinking === "string" && obj.thinking.trim()
      ? obj.thinking.trim()
      : "xhigh";
  return {
    enabled: obj.enabled !== false,
    model,
    thinking,
    preflight: obj.preflight !== false,
  };
}

function normalizePrivate(raw: unknown, catalog: Record<string, WorkerConfig>): PrivateConfig {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : undefined;
  if (raw != null && obj === undefined) {
    throw new Error('herd.json "private" must be an object');
  }
  const enabled = obj?.enabled;
  if (enabled !== undefined && typeof enabled !== "boolean") {
    throw new Error("herd.json private.enabled must be a boolean");
  }
  const allowHostedFallback = obj?.allowHostedFallback;
  if (allowHostedFallback !== undefined && typeof allowHostedFallback !== "boolean") throw new Error("herd.json private.allowHostedFallback must be a boolean");
  const policy = allowHostedFallback === undefined ? {} : { allowHostedFallback };
  if (obj?.workers === undefined) {
    const { primary, fallback } = obj ?? {};
    if (primary === undefined && fallback === undefined) return { enabled: enabled === true, primary: "local", ...policy };
    if (typeof primary !== "string" || !Object.hasOwn(catalog, primary)) throw new Error("herd.json private.primary must name a configured worker");
    if (fallback === undefined) return { enabled: enabled === true, primary, ...policy };
    if (typeof fallback !== "string" || !Object.hasOwn(catalog, fallback) || fallback === primary || fallback === "local") throw new Error("herd.json private.fallback must name a distinct configured non-local worker");
    return { enabled: enabled === true, primary, fallback, ...policy };
  }
  if (obj.primary !== undefined || obj.fallback !== undefined || allowHostedFallback !== undefined) throw new Error("herd.json private.workers cannot be combined with private.primary, private.fallback or private.allowHostedFallback");
  const workers = obj.workers;
  if (!Array.isArray(workers) || !workers.length || workers.some((name) => typeof name !== "string" || !/^[a-z][a-z0-9_-]*$/.test(name)) || new Set(workers).size !== workers.length) {
    throw new Error("herd.json private.workers must be a nonempty array of unique worker names");
  }
  if (workers.indexOf("local") > 0) throw new Error("herd.json private.workers must put local first");
  if (workers.some(name => !Object.hasOwn(catalog, name))) throw new Error("herd.json private.workers must name configured workers");
  return { enabled: enabled === true, workers: [...workers] };
}

function normalizeDefaults(raw: unknown): HerdDefaults {
  const obj =
    raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const timeoutMs = obj.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : obj.timeoutMs;
  if (typeof timeoutMs !== "number" || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new Error("herd.json defaults.timeoutMs must be an integer between 1 and 2147483647");
  }
  return {
    isolation: isIsolation(obj.isolation) ? obj.isolation : "none",
    timeoutMs,
    waitForReply: obj.waitForReply === true,
    requireOutput: obj.requireOutput !== false,
    resultDelivery: normalizeResultDelivery(obj.resultDelivery),
    triggerTurnOnResult: obj.triggerTurnOnResult !== false,
  };
}

/** Old easy/medium/hard catalogs → think rank (hard, then remote medium, then remote easy). */
function foldThink(
  obj: Record<string, unknown>,
  localModel: string,
): CatalogEntry[] {
  if (obj.think != null) return normalizeBucket(obj.think, "think");
  const seen = new Set<string>();
  const out: CatalogEntry[] = [];
  for (const name of ["hard", "medium", "easy"] as const) {
    for (const e of normalizeBucket(obj[name], name)) {
      if (e.local === true || e.model === localModel) continue;
      if (seen.has(e.model)) continue;
      seen.add(e.model);
      out.push({ model: e.model, thinking: e.thinking });
    }
  }
  return out;
}

/**
 * Resolve spawn role. Default do (local).
 * One-release shim: difficulty=easy|medium → do, hard → think.
 */
export function resolveRole(opts: {
  role?: string;
  difficulty?: string;
}): { role: Role; shim?: string } {
  const roleRaw = opts.role?.trim().toLowerCase();
  if (roleRaw) {
    if (DO_ALIASES.has(roleRaw)) return { role: "do" };
    if (THINK_ALIASES.has(roleRaw)) return { role: "think" };
    throw new Error(
      `role must be do|think (aliases: review, plan, architect, verify); got '${opts.role}'`,
    );
  }
  const d = opts.difficulty?.trim().toLowerCase();
  if (!d) return { role: "do" };
  if (d === "easy" || d === "medium") {
    return { role: "do", shim: `difficulty=${d} → do` };
  }
  if (d === "hard") return { role: "think", shim: "difficulty=hard → think" };
  throw new Error(
    `difficulty shim accepts easy|medium|hard (got '${opts.difficulty}'). Prefer role=do|think.`,
  );
}

function normalizeWorkers(raw: unknown, local: LocalConfig, localMax: number, legacy: CatalogEntry[]): Record<string, WorkerConfig> {
  const workers: Record<string, WorkerConfig> = Object.create(null);
  if (raw == null) {
    if (local.enabled) workers.local = { model: local.model, thinking: local.thinking, local: true, maxConcurrent: localMax, group: "local", description: "Small, bounded tasks and private customer/PII/secret operations." };
    for (const entry of legacy) {
      if (entry.model === local.model || Object.values(workers).some((w) => w.model === entry.model)) continue;
      const base = /grok|xai/i.test(entry.model) ? "grok" : /codex|openai/i.test(entry.model) ? "codex" : "cloud";
      let name = base;
      for (let n = 2; workers[name]; n++) name = `${base}${n}`;
      workers[name] = { ...entry, local: false, maxConcurrent: 1, group: base, description: "General-purpose implementation, investigation, or review." };
    }
    return workers;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error('herd.json "workers" must be an object');
  for (const [name, value] of Object.entries(raw)) {
    if (!/^[a-z][a-z0-9_-]*$/.test(name) || ["constructor", "prototype", "__proto__"].includes(name)) throw new Error(`Invalid worker name '${name}'`);
    const entry = normalizeEntry(value, 0, `workers.${name}`);
    const obj = value as Record<string, unknown>;
    const cap = obj.maxConcurrent ?? (name === "local" ? localMax : 1);
    if (typeof cap !== "number" || !Number.isSafeInteger(cap) || cap < 1) throw new Error(`workers.${name}.maxConcurrent must be a positive integer`);
    if (entry.local === true && name !== "local") throw new Error("Only worker 'local' may be trusted as local");
    workers[name] = {
      ...entry, local: name === "local", maxConcurrent: cap,
      group: name === "local" ? "local" : typeof obj.group === "string" && obj.group.trim() ? obj.group.trim() : name,
      description: typeof obj.description === "string" ? obj.description : name === "local" ? "Small bounded tasks; private customer information, PII, and secrets." : "General-purpose implementation, investigation, or review.",
    };
    if (name !== "local" && workers[name]!.group === "local") throw new Error("Cloud workers cannot share the local group");
  }
  if (!Object.keys(workers).length) throw new Error("workers must define at least one worker");
  return workers;
}

/** Parse a herd.json object into a validated HerdConfig. */
export function parseHerdConfig(raw: unknown): HerdConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("herd.json must be a JSON object");
  }
  const obj = raw as Record<string, unknown>;

  const sessionDir =
    typeof obj.sessionDir === "string" && obj.sessionDir.trim()
      ? obj.sessionDir.trim()
      : resolve(getAgentDir(), "herd");

  const sudo = obj.sudo === undefined ? "local" : obj.sudo;
  if (sudo !== "local" && sudo !== "all") throw new Error('herd.json sudo must be "local" or "all"');

  const capacity = obj.maxModelConcurrent === undefined ? DEFAULT_MAX_MODEL_CONCURRENT : obj.maxModelConcurrent;
  if (typeof capacity !== "number" || !Number.isSafeInteger(capacity) || capacity < 1) {
    throw new Error("herd.json maxModelConcurrent must be a positive integer");
  }
  let maxModelConcurrent = capacity;

  const local = normalizeLocal(obj.local);
  /** Local model is the implicit do head — drop duplicates from do[]. */
  const doModels = normalizeBucket(obj.do, "do").filter(
    (e) => !(local.enabled && e.model === local.model),
  );
  const think = foldThink(obj, local.model);
  const workers = normalizeWorkers(obj.workers, local, maxModelConcurrent, [...doModels, ...think]);
  const privateConfig = normalizePrivate(obj.private, workers);
  if (obj.workers != null) {
    const worker = workers.local;
    local.enabled = !!worker;
    if (worker) {
      local.model = worker.model;
      local.thinking = worker.thinking;
      maxModelConcurrent = worker.maxConcurrent;
      const rawLocal = (obj.workers as Record<string, Record<string, unknown>>).local;
      local.preflight = rawLocal?.preflight !== false;
    }
  }

  if (!Object.keys(workers).length) {
    throw new Error(
      "herd.json must enable local or define at least one think or do model",
    );
  }

  return {
    sessionDir,
    sessionPolicy: "per-job",
    sudo,
    maxModelConcurrent,
    local,
    workers,
    do: doModels,
    think,
    private: privateConfig,
    defaults: normalizeDefaults(obj.defaults),
  };
}

export function loadHerdConfig(path = defaultHerdPath()): HerdConfig {
  const abs = expandHome(path);
  if (!existsSync(abs)) {
    return parseHerdConfig(defaultConfigObject());
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(abs, "utf8"));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to parse ${abs}: ${msg}`);
  }
  return parseHerdConfig(raw);
}

/** Ensure config exists on disk (call from models/run/list — not on import). */
export function ensureHerdConfigFile(path = defaultHerdPath()): HerdConfig {
  const abs = expandHome(path);
  if (!existsSync(abs)) {
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, `${JSON.stringify(defaultConfigObject(), null, 2)}\n`);
  }
  return loadHerdConfig(abs);
}

export function defaultConfigObject(): Record<string, unknown> {
  return {
    sudo: "local",
    workers: {
      local: { model: DEFAULT_LOCAL_MODEL, thinking: "xhigh", maxConcurrent: 2, preflight: true, description: "The task is a lookup, extraction, format, rename, or exact one-file edit the parent already specified. No design, implementation, debugging, tests, review, or research." },
      deepseek: { model: "openrouter/deepseek/deepseek-v4.1-flash", thinking: "high", maxConcurrent: 2, group: "openrouter", description: "Public fallback only; private fallback requires explicit allowHostedFallback opt-in." },
      astra_medium: { model: "openai-codex/gpt-6.3-astra", thinking: "medium", maxConcurrent: 4, group: "codex", description: "Research, source comparison, documentation, routine implementation, refactoring, tests and review when the approach is clear." },
      astra: { model: "openai-codex/gpt-6.3-astra", thinking: "xhigh", maxConcurrent: 4, group: "codex", description: "Debug a subtle bug or race with an unresolved root cause, review a high-risk change, or decide between competing designs across systems." },
    },
    private: { enabled: true, primary: "local", fallback: "deepseek", allowHostedFallback: false },
    defaults: {
      timeoutMs: DEFAULT_TIMEOUT_MS,
      requireOutput: true,
      resultDelivery: "pointer",
      triggerTurnOnResult: true,
    },
  };
}

export function sessionDirAbs(config: HerdConfig): string {
  return expandHome(config.sessionDir);
}
