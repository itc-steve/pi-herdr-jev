import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export type ModelProbeFn = (modelId: string, signal?: AbortSignal) => Promise<boolean> | boolean;
export class PreflightError extends Error {}

/** Content-free OpenAI-compatible model-list check. Never resolve auth or expose endpoint/error bodies. */
export function createLocalModelProbe(registry?: Pick<ExtensionContext["modelRegistry"], "find">, request: typeof fetch = fetch): ModelProbeFn {
  return async (modelId, signal) => {
    signal?.throwIfAborted();
    try {
      const slash = modelId.indexOf("/");
      if (slash < 1) return false;
      const model = registry?.find(modelId.slice(0, slash), modelId.slice(slash + 1));
      if (!model) return false;
      const url = new URL(model.baseUrl.replace(/\/$/, "") + "/models");
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return false;
      // shortcut: authenticated model-list routes count as unavailable; add Pi-managed auth when needed.
      const response = await request(url, { method: "GET", redirect: "error", signal: AbortSignal.any([AbortSignal.timeout(2_000), ...(signal ? [signal] : [])]) });
      if (!response.ok) { await response.body?.cancel(); return false; }
      const result: unknown = await response.json();
      return !!result && typeof result === "object" && "data" in result && Array.isArray(result.data) &&
        result.data.some((entry: unknown) => !!entry && typeof entry === "object" && "id" in entry && entry.id === model.id);
    } catch {
      signal?.throwIfAborted();
      return false;
    }
  };
}

export async function preflightLocalModel(opts: {
  model: string;
  enabled: boolean;
  probe?: ModelProbeFn;
  signal?: AbortSignal;
}): Promise<void> {
  if (!opts.enabled || !opts.probe) return;
  if (!await opts.probe(opts.model, opts.signal)) {
    throw new PreflightError("Local model unavailable; check the configured model and local server. No job replay or automatic post-launch fallback.");
  }
}
