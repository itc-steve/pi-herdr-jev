import { realpathSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { capacityBlocker } from "./queue.ts";
import { createMailbox } from "./mailbox.ts";
import type { HerdRuntime, HerdActionParams } from "./actions.ts";
import { preflightModel, resolveWorker } from "../workers.ts";
import { assertLaneAvailable, parsePathList } from "../lanes.ts";
import { assertOutputName, ensureJobSessionFile, resolveHandoffPath } from "../handoff.ts";
import { nextJobId, requireActiveOrRef } from "../runs.ts";
import { reviewHint, shortTabLabel } from "./boot.ts";
import { assertWorkerLaunchSafe, spawnJob } from "./spawn.ts";
import { TERMINAL_RUNTIME_REQUIRED } from "../herdr/runtime.ts";
import { createJevRouter, formatRouting } from "./jev.ts";

export async function enqueueSpawn(runtime: HerdRuntime, params: HerdActionParams, signal?: AbortSignal) {
  if (process.env.PI_HERD_PRIVATE === "1" || process.env.PI_HERD_WORKER === "1") throw new Error("Workers cannot spawn further jobs; return blockers to the parent.");
  signal?.throwIfAborted();
  if (params.timeoutMs !== undefined && (!Number.isSafeInteger(params.timeoutMs) || params.timeoutMs < 1 || params.timeoutMs > 2_147_483_647)) throw new Error("timeoutMs must be a positive integer no greater than 2147483647");
  const config = runtime.getConfig();
  const task = params.task?.trim();
  if (!task) throw new Error("task is required");
  const herdr = runtime.herdr();
  if (!herdr) throw new Error(TERMINAL_RUNTIME_REQUIRED);
  assertWorkerLaunchSafe();
  const owns = parsePathList(params.owns);
  const forbid = parsePathList(params.forbid);
  assertLaneAvailable({ key: "new", owns, forbid, inFlight: [] });
  const after = [...new Set((params.after ?? "").split(",").map((s) => s.trim()).filter(Boolean))];
  for (const id of after) if (!runtime.queue.get(id)) throw new Error(`Unknown dependency '${id}'`);
  const output = params.output?.trim() ? assertOutputName(params.output) : undefined;
  if (!output && !params.waitForReply && config.defaults.requireOutput) throw new Error("Async spawn requires output=");
  const { runId, runDir } = requireActiveOrRef(config.sessionDir, params.run, runtime.runScope);
  const outputPath = output ? resolveHandoffPath(runDir, output) : undefined;
  if (outputPath && runtime.queue.list().some((j) => j.output === outputPath)) throw new Error("Each queued job needs a unique output= artifact; previous results must remain reviewable.");
  const runScope = { ...runtime.runScope };
  const cwd = realpathSync(resolve(runScope.projectDir, params.cwd?.trim() || "."));
  const activeTools = runtime.getActiveTools?.();
  const snapshot = JSON.stringify(config);
  const router = runtime.router ??= createJevRouter();
  const generation = router.generation;
  let decision = await router.route(config, params, runtime.routingContext, signal, { modelProbe: runtime.modelProbe, modelRegistry: runtime.modelRegistry });
  signal?.throwIfAborted();
  if (router.generation !== generation) throw new DOMException("Routing aborted", "AbortError");
  if (JSON.stringify(runtime.getConfig()) !== snapshot) throw new Error("Routing blocked: configuration changed during routing; submit a new spawn.");
  // Recheck after the network/UI await, before allocating IDs, sessions, mailboxes or queue entries.
  if (outputPath && runtime.queue.list().some((j) => j.output === outputPath)) throw new Error("Each queued job needs a unique output= artifact; previous results must remain reviewable.");
  // Decide overflow after the final await so simultaneous admissions see each other's reservations.
  const { primary, fallback, enabled } = config.private;
  if (enabled && fallback && decision.worker === primary && (!decision.private || config.private.allowHostedFallback !== false)) {
    const head = config.workers[primary]!;
    if (capacityBlocker(runtime.queue.list(), head.group, head.maxConcurrent) || (head.local && runtime.localLock.isFull())) {
      const backup = config.workers[fallback]!;
      try {
        preflightModel(backup.model, backup.thinking, runtime.modelRegistry);
        decision = { ...decision, worker: fallback, receipt: {
          ...decision.receipt, ...(!decision.private && { selectedWorker: decision.worker }), worker: fallback, fallback: "capacity",
        } };
      } catch { /* A healthy primary can still queue if the fallback isn't registered. */ }
    }
  }
  params = { ...params, worker: decision.worker, private: decision.private, model: undefined, thinking: undefined };
  const selected = resolveWorker(config, params);
  const thinking = preflightModel(selected.model, selected.thinking, runtime.modelRegistry);
  const worker = { ...selected, thinking };
  const adjustment = thinking === selected.thinking ? "" : `Thinking adjusted: ${selected.thinking} → ${thinking} for ${worker.model}.\n`;
  const label = shortTabLabel(params.label || task);
  const jobId = `${runId}-${nextJobId(runDir)}`;
  const sessionFile = ensureJobSessionFile(runDir, jobId);
  if (!params.private && !runtime.state.mailboxes.has(runId)) {
    runtime.state.mailboxes.set(runId, createMailbox(join(runDir, ".mailboxes", randomUUID())));
  }
  const mailbox = params.private ? undefined : runtime.state.mailboxes.get(runId);
  mailbox?.register(jobId, label);
  runtime.state.jobs[jobId] = {
    jobId, label, paneId: "", sessionFile,
    model: worker.model, thinking: worker.thinking, local: worker.local === true,
    role: "do", runId, outputPath, private: params.private, routingReceipt: decision.receipt,
    owns, forbid, launchedAt: 0,
  };
  runtime.state.order.push(jobId);
  const job = runtime.queue.enqueue({
    id: jobId, group: worker.group, maxConcurrent: worker.maxConcurrent, cwd, owns, output: outputPath, after,
    run: async (jobSignal) => {
      try { return await spawnJob({
      config, getConfig: runtime.getConfig,
      params: { ...params, label, task, cwd, output, model: worker.model, thinking: worker.thinking,
        // timeoutMs bounds the parent's wait, never background boot or execution.
        timeoutMs: undefined, role: "do", difficulty: undefined, readOnly: owns.length === 0, waitForReply: true },
      prepared: { jobId, runId, runDir }, runScope, slotMax: worker.maxConcurrent, mailbox, activeTools,
      state: runtime.state, localLock: runtime.localLock, herdr, monitor: runtime.monitor,
      modelProbe: runtime.modelProbe, sanitizeReply: runtime.sanitizeForCloud, parentSignal: jobSignal,
      }); } finally {
        // Never mask JobCleanupError: the queue must keep a live worker's lanes held.
        try { mailbox?.finish(jobId); } catch { console.error("Could not close job mailbox"); }
      }
    },
  });
  const routing = formatRouting(runtime.state.jobs[jobId]!);
  const routingDetails = { worker: worker.name, model: worker.model, thinking, private: params.private === true, local: worker.local === true, routingReceipt: decision.receipt };
  if (params.waitForReply) {
    // Cancellation of a waiting parent does not cancel an already admitted background job.
    const finishedInTime = await waitForQueuedJob(job.finished, params.timeoutMs, signal);
    if (!finishedInTime) {
      return { text: `${adjustment}Job ${jobId} still ${job.status} after ${params.timeoutMs ?? 600_000}ms; it keeps running in the background. When ready, herd wait jobId=${jobId} with a larger timeoutMs (or omit it for the 10-minute default).\n${routing}${job.waitReason ? `\nwaiting: ${job.waitReason}` : ""}`, details: { jobId, status: job.status, outputPath, ...routingDetails, waitReason: job.waitReason, requestedThinking: selected.thinking, timedOut: true } };
    }
    const result = outputPath ? `output=${outputPath}` : (job.result as { text?: string })?.text ?? "";
    return {
      text: `${adjustment}Job ${jobId}: ${job.status}\n${routing}\n${runtime.sanitizeForCloud?.(job.error ?? "") ?? job.error ?? ""}\n${result}` +
        (job.status === "completed" ? `\n${reviewHint(jobId)}` : ""),
      details: { jobId, status: job.status, outputPath, ...routingDetails, requestedThinking: selected.thinking },
    };
  }
  return {
    text: `${adjustment}Queued ${jobId} · ${routing}${job.waitReason ? `\nwaiting: ${job.waitReason}` : ""}\n${owns.length ? `owns=${owns.join(",")}` : "Report-only (no project edits)"}${after.length ? `\nafter=${after.join(",")} (parent acceptance required)` : ""}\n${outputPath ? `output=${outputPath}\n` : ""}Completion will be reported. Check the result before deciding whether to steer or accept.`,
    details: { jobId, status: job.status, outputPath, ...routingDetails, waitReason: job.waitReason, requestedThinking: selected.thinking },
  };
}

export async function waitForQueuedJob(finished: Promise<void>, timeoutMs = 600_000, signal?: AbortSignal) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) throw new Error("timeoutMs must be a positive integer no greater than 2147483647");
  const combined = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]);
  combined.throwIfAborted();
  try {
    await new Promise<void>((resolve, reject) => {
      const abort = () => reject(combined.reason);
      combined.addEventListener("abort", abort, { once: true });
      void finished.then(() => { combined.removeEventListener("abort", abort); resolve(); });
    });
    return true;
  } catch (err) {
    // Budget expiry is a state, not a failure: the job keeps running in the background.
    // Only a caller-signal abort (user Esc) stays a hard rejection.
    if (signal?.aborted) throw err;
    return false;
  }
}
