import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { clampThinkingLevel } from "@earendil-works/pi-ai/models";
import type { HerdConfig, PrivateConfig, WorkerConfig } from "./types.ts";

type ModelRegistry = Pick<ExtensionContext["modelRegistry"], "find">;
export const THINKING_LEVELS: readonly string[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** Registry lookup only: no authentication resolution or server health request. */
export function preflightModel(model: string, thinking: string, registry: ModelRegistry | undefined): ModelThinkingLevel {
  if (!THINKING_LEVELS.includes(thinking)) throw new Error(`Invalid thinking '${thinking}'. Use ${THINKING_LEVELS.join("|")}.`);
  if (!registry) throw new Error("herd spawn requires the Pi model registry; pass ctx.modelRegistry to executeHerd.");
  const slash = model.indexOf("/");
  if (slash < 1 || slash === model.length - 1) throw new Error(`Model '${model}' must be an exact provider/model ID.`);
  const found = registry.find(model.slice(0, slash), model.slice(slash + 1));
  if (!found) throw new Error(`Unknown model '${model}' in the Pi model registry. Check herd models and the Pi model configuration.`);
  return clampThinkingLevel(found, thinking as ModelThinkingLevel);
}

export function privateWorkerNames(policy: PrivateConfig): string[] {
  return policy.workers ?? [policy.primary ?? "local", ...(policy.fallback && policy.allowHostedFallback !== false ? [policy.fallback] : [])];
}

/** Eligibility to ask a human, not authorization for private data or automatic failover. */
export function canRequestSudo(config: HerdConfig, model: string | undefined): boolean {
  if (!model) return false;
  if (config.sudo === "all" || (config.local.enabled && model === config.local.model)) return true;
  const { fallback, workers } = config.private;
  const fallbacks = fallback ? [fallback] : workers?.slice(1) ?? [];
  return fallbacks.some(name => config.workers[name]?.model === model);
}

/** Resolve the worker selected at admission; no second routing pass. */
export function resolveWorker(config: HerdConfig, opts: {
  worker?: string; model?: string; thinking?: string; private?: boolean;
}): WorkerConfig & { name: string } {
  const trusted = privateWorkerNames(config.private);
  const name = opts.worker?.trim() || (opts.private ? trusted[0] : undefined);
  const model = opts.model?.trim();
  if (opts.private && !config.private.enabled) throw new Error('private spawn requires "private": { "enabled": true }');
  if (opts.private && (!name || !trusted.includes(name))) throw new Error("Private tasks require an explicitly trusted private worker (default: local worker only).");
  if (opts.private && name === "local" && !config.local.enabled) throw new Error("private spawn requires local.enabled=true for the local worker");
  if (name && !config.workers[name]) throw new Error(`Unknown worker '${name}'. Use herd models.`);
  if (name && model && config.workers[name]!.model !== model) throw new Error("worker and model select different models; provide only one.");
  const found = name ? [name, config.workers[name]!] as const : Object.entries(config.workers).find(([, w]) => w.model === model);
  if (!found && !model) throw new Error("Choose worker= explicitly (see herd models), or pass model=. No automatic local assignment.");
  if (found) return { ...found[1], name: found[0], thinking: opts.thinking ?? found[1].thinking };
  // Exact-model escape hatch shares the provider's existing subscription group when known.
  const provider = model!.split("/")[0]!;
  const peer = Object.values(config.workers).find((w) => w.model.split("/")[0] === provider);
  return { name: model!, model: model!, thinking: opts.thinking ?? "medium", local: false, maxConcurrent: peer?.maxConcurrent ?? 1, group: peer?.group ?? provider, description: "Explicit model override" };
}

/** Revalidate an admitted identity, never select a replacement for a private payload. */
export function assertPrivateWorkerAuthorized(config: HerdConfig, worker: string | undefined, model: string): void {
  if (!worker?.trim() || !model?.trim()) throw new Error("Private dispatch requires the admitted worker identity and model; no payload was sent.");
  resolveWorker(config, { private: true, worker, model });
}

export function formatWorkers(config: HerdConfig, registry?: ModelRegistry): string {
  const [primary, ...legacyFallbacks] = privateWorkerNames(config.private);
  const fallbacks = config.private.fallback ? [config.private.fallback] : legacyFallbacks;
  return ["herd workers — Jev selects public profiles; configured thinking retained", ...Object.entries(config.workers).map(([name, w]) => {
    let diagnostic = "";
    if (registry) {
      try { diagnostic = ` · registered; effective thinking=${preflightModel(w.model, w.thinking, registry)}`; }
      catch (error) { diagnostic = ` · ${error instanceof Error ? error.message : String(error)}`; }
    }
    return `${name}: ${w.model}:${w.thinking} · ${w.maxConcurrent} concurrent · group=${w.group}${diagnostic}${name === primary ? " · private primary" : fallbacks.includes(name) ? " · fallback only" : ""}\n  ${w.description}`;
  }),
    ...(process.platform === "linux" ? [`sudo: ${config.sudo === "all" ? "all models" : "local + configured fallback"} · human approval per command in an interactive Linux Herdr/Ovis terminal`] : []),
    registry ? "Model registry checked; authentication and server health not checked." : "Model registry not checked (no registry supplied); effective thinking, authentication and server health not checked.",
    `private: ${config.private.enabled ? "on" : "off"} · primary=${primary} · fallback=${fallbacks.join(",") || "none"} · private hosted fallback=${config.private.allowHostedFallback === false ? "disabled (busy queues; offline blocks)" : config.private.fallback ? "allowed" : "legacy ordered trust"} · public capacity overflow=${config.private.fallback ?? "off"} · local health checked before admission; no post-launch replay · queued jobs wait for capacity and accepted dependencies`,
  ].join("\n");
}
