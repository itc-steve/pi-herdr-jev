import { statSync } from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { HerdConfig } from "../types.ts";
import { ensureHerdConfigFile } from "../config.ts";
import { assertPrivateWorkerAuthorized, formatWorkers } from "../workers.ts";
import { enqueueSpawn, waitForQueuedJob } from "./enqueue.ts";
import type { JobQueue } from "./queue.ts";
import {
  createRun,
  formatRunInfo,
  formatRunList,
  requireActiveOrRef,
  setActiveRun,
  assertRunProject,
  jobRunDir,
  type RunScope,
} from "../runs.ts";
import { acceptedJobIds, appendJournal, completedJobIds } from "../journal.ts";
import type { LocalStreamLock } from "../local-lock.ts";
import type { HerdState } from "../state.ts";
import { startReviewDiff, finishReviewDiff, invalidateReviewDiff, reviewDiffPointer } from "./review-diff.ts";
import type { ModelProbeFn } from "../local/preflight.ts";
import { normalizeStatus, paneHasAgent, type HerdrClient } from "../herdr/client.ts";
import { TERMINAL_RUNTIME_REQUIRED } from "../herdr/runtime.ts";
import type { HerdMonitor } from "./monitor.ts";
import {
  collectReply,
  reviewHint,
  stopAgentInPane,
  submitTaskToPane,
  waitForJobIdle,
  taskPreview,
} from "./boot.ts";
import { countSessionEntries } from "../readback.ts";
import { redactForCloud } from "../private.ts";
import { formatMessages, validateMessageText } from "./mailbox.ts";
import { JobCleanupError } from "./queue.ts";
import type { WorkerMailbox } from "./mailbox-worker.ts";
import { formatRouting, type createJevRouter, type RoutingContext } from "./jev.ts";

export type HerdActionParams = {
  action: string;
  task?: string;
  text?: string;
  worker?: string;
  after?: string;
  role?: string;
  difficulty?: string;
  model?: string;
  thinking?: string;
  label?: string;
  run?: string;
  runAction?: string;
  name?: string;
  goal?: string;
  reads?: string;
  output?: string;
  owns?: string;
  forbid?: string;
  waitForReply?: boolean;
  /** Require trusted private workers; routing preferences cannot override privacy. Requires private.enabled. */
  private?: boolean;
  jobId?: string;
  all?: boolean;
  timeoutMs?: number;
  cwd?: string;
};

export type HerdRuntime = {
  runScope: RunScope;
  getConfig: () => HerdConfig;
  getActiveTools?: () => string[];
  state: HerdState;
  localLock: LocalStreamLock;
  herdr: () => HerdrClient | null;
  monitor: HerdMonitor;
  queue: JobQueue;
  modelProbe?: ModelProbeFn;
  modelRegistry?: Pick<ExtensionContext["modelRegistry"], "find">;
  workerMailbox?: WorkerMailbox;
  router?: ReturnType<typeof createJevRouter>;
  routingContext?: RoutingContext;
  /** Redaction for cloud parents; set by index.ts. Identity when absent. */
  sanitizeForCloud?: (text: string) => string;
};

// Remember every observed identity across failed closes, including lost removal replies.
const recoveredCorePanes = new WeakMap<HerdState["jobs"][string], Set<string>>();

const SETTLED_STATUSES = new Set(["completed", "accepted", "failed"]);

/** Parent follow-up into a settled worker's existing pane/session. Null if the job is not settled. */
async function continueSettledJob(
  runtime: HerdRuntime,
  action: string,
  jobId: string,
  task: string,
  signal?: AbortSignal,
): Promise<{ text: string; details: Record<string, unknown> } | null> {
  const queued = runtime.queue.get(jobId);
  if (!queued || !SETTLED_STATUSES.has(queued.status)) return null;
  const job = runtime.state.jobs[jobId];
  const herdr = runtime.herdr();
  if (!herdr) throw new Error(TERMINAL_RUNTIME_REQUIRED);
  if (!job?.paneId) throw new Error("Worker pane is gone; spawn a new job to continue.");
  signal?.throwIfAborted();
  const pane = await herdr.getPaneInfo(job.paneId, signal);
  signal?.throwIfAborted();
  if (!pane || ("state" in pane && pane.state === "finished") || !paneHasAgent(pane)) {
    throw new Error("Worker pane is gone; spawn a new job to continue.");
  }
  const agentStatus = normalizeStatus(pane.agent_status);
  if (agentStatus !== "idle" && agentStatus !== "done") {
    throw new Error(`Worker is ${agentStatus}; wait until it settles before continuing.`);
  }

  const config = runtime.getConfig();
  const authorizePrivate = () => {
    if (job.private) assertPrivateWorkerAuthorized(runtime.getConfig(), job.routingReceipt?.worker, job.model);
  };
  authorizePrivate();
  // Recheck after IPC: another follow-up may have already resumed this job.
  if (!SETTLED_STATUSES.has(queued.status)) throw new Error("Job is already active");
  const runDir = jobRunDir(job);
  assertRunProject(runDir, runtime.runScope);
  try {
    appendJournal(runDir, {
      jobId, model: job.model, thinking: job.thinking, role: job.role, taskPreview: "",
      status: "resumed", finishedAt: new Date().toISOString(),
    });
  } catch {
    throw new Error("Could not record continuation; job remains settled. Retry after fixing journal storage.");
  }

  // The previous patch stays on disk, but cannot masquerade as this continuation's result.
  invalidateReviewDiff(runtime.state, jobId);
  // shortcut: continuation does not reopen the worker mailbox; add reopen if peer notes must work during follow-ups.
  runtime.queue.resume(jobId, async (jobSignal) => {
    let ticketId = "";
    let localHeld = false;
    let dispatched = false;
    let cleanupFailed = false;
    try {
      authorizePrivate();
      if (job.local) {
        await runtime.localLock.acquire(jobId, jobSignal);
        localHeld = true;
      }
      ticketId = await runtime.monitor.reserveSlot(jobSignal, {
        model: job.model,
        jobId,
        brief: taskPreview(task),
        thinking: job.thinking,
        local: job.local,
        role: job.role,
        slotMax: queued.maxConcurrent,
      });
      authorizePrivate();
      startReviewDiff(runtime.state, jobId, {
        cwd: queued.cwd, owns: job.owns ?? [], forbid: job.forbid, private: job.private,
        outputPath: job.outputPath, excludePaths: [runDir], sessionDir: config.sessionDir,
      });
      const watermark = countSessionEntries(job.sessionFile);
      const outputBaselineMtimeMs = job.outputPath ? statSync(job.outputPath, { throwIfNoEntry: false })?.mtimeMs ?? 0 : undefined;
      job.watermark = watermark;
      runtime.state.activeMonitors.add(jobId);
      await submitTaskToPane({
        herdr,
        paneId: job.paneId,
        task: job.outputPath
          ? `Parent follow-up, same scope and permissions:\n${task}\n\nRecheck affected goals. Update the same sanitized report even if blocked: ${job.outputPath}`
          : task,
        sessionFile: job.sessionFile,
        watermark,
        signal: jobSignal,
      }, () => { authorizePrivate(); dispatched = true; });
      await waitForJobIdle({
        herdr,
        paneId: job.paneId,
        timeoutMs: config.defaults?.timeoutMs,
        allowIdleWithoutBusy: true,
        outputPath: job.outputPath,
        outputBaselineMtimeMs,
        sessionFile: job.sessionFile,
        watermark,
        signal: jobSignal,
        onStatus: status => runtime.monitor.setPaneStatus(jobId, job.paneId, status),
      });
      const handle = {
        jobId: job.jobId,
        label: job.label,
        paneId: job.paneId,
        workspaceId: job.workspaceId,
        sessionFile: job.sessionFile,
        watermark,
        taskPreview: taskPreview(task),
        outputPath: job.outputPath,
        runId: job.runId ?? undefined,
        owns: job.owns,
        forbid: job.forbid,
        model: job.model,
        thinking: job.thinking,
        local: job.local,
        role: job.role,
        private: job.private,
      };
      finishReviewDiff(runtime.state, jobId);
      const collected = await collectReply({ herdr, handle, signal: jobSignal, sanitize: runtime.sanitizeForCloud });
      return { text: collected.reply, handle };
    } catch (error) {
      if (dispatched) {
        try {
          if (herdr.kind === "core") await herdr.closePane(job.paneId, AbortSignal.timeout(15_000));
          else {
            try { await stopAgentInPane({ herdr, paneId: job.paneId, signal: AbortSignal.timeout(35_000) }); }
            catch { await herdr.closePane(job.paneId, AbortSignal.timeout(10_000)); }
          }
        } catch {
          cleanupFailed = true;
          throw new JobCleanupError(`Could not stop pane ${job.paneId}. Capacity and lanes remain held; herd close jobId=${jobId}.`);
        }
      }
      throw error;
    } finally {
      if (!cleanupFailed) {
        finishReviewDiff(runtime.state, jobId);
        runtime.state.activeMonitors.delete(jobId);
        if (ticketId) runtime.monitor.releaseTicket(ticketId);
        if (localHeld) runtime.localLock.release(jobId);
      }
    }
  });

  return {
    text: `Continued ${jobId} on pane ${job.paneId}. Completion will be reported. The existing session is reused.`,
    details: { action, jobId, status: runtime.queue.get(jobId)?.status },
  };
}

export async function executeHerd(
  runtime: HerdRuntime,
  params: HerdActionParams,
  signal?: AbortSignal,
): Promise<{ text: string; details: Record<string, unknown> }> {
  const action = params.action;
  if (action === "abort") {
    if (params.all !== undefined && typeof params.all !== "boolean") throw new Error("all must be true or false");
    if (params.jobId !== undefined && (typeof params.jobId !== "string" || !params.jobId.trim())) throw new Error("jobId must be a nonempty string");
    if (params.jobId === undefined && params.all !== true) throw new Error("abort requires jobId= or all=true");
  }
  const config = runtime.getConfig();

  if (["peers", "message", "messages"].includes(action)) {
    if (action === "message" && params.private === true) throw new Error("Private work cannot use messaging. The parent may steer an existing private job within scope or spawn a new job with private=true.");
    if (process.env.PI_HERD_PRIVATE === "1") throw new Error("Private workers cannot use peer mailboxes; return sanitized findings through the assigned report.");
    const worker = runtime.workerMailbox;
    if (process.env.PI_HERD_WORKER === "1" && !worker) throw new Error("This worker has no mailbox; report blockers to the parent.");
    if (worker && params.run) throw new Error("Workers cannot select another run's mailbox");
    if (action === "message" && (!params.jobId?.trim() || typeof params.text !== "string")) throw new Error("message requires jobId= and text=");
    if (action === "message") validateMessageText(params.text!);
    const target = params.jobId ? runtime.state.jobs[params.jobId.trim()] : undefined;
    if (!worker && action === "message" && (!target || target.private)) throw new Error("Unknown or private target; peer messaging is unavailable. For an in-scope follow-up on a known private job, use herd steer with private=true.");
    if (!worker && target) assertRunProject(jobRunDir(target), runtime.runScope);
    const selected = !worker && (params.run || !target) ? requireActiveOrRef(config.sessionDir, params.run, runtime.runScope) : undefined;
    const runId = worker ? undefined : target?.runId ?? selected?.runId;
    if (!worker && target && selected && selected.runId !== target.runId) throw new Error("Target belongs to another run");
    if (!worker && action === "message") {
      const continued = await continueSettledJob(runtime, action, params.jobId!.trim(), params.text!, signal);
      if (continued) return continued;
    }
    const box = worker?.box ?? runtime.state.mailboxes.get(runId!);
    if (!box) return { text: "No mailbox workers in this run.", details: { action } };
    if (action === "peers") {
      const peers = box.peers().filter((p) => p.id !== worker?.jobId);
      return { text: peers.map((p) => `${p.id} [${p.status}] ${p.label}`).join("\n") || "No peers in this run.", details: { action, peers } };
    }
    if (action === "messages") return { text: formatMessages(box.messages(worker?.jobId)), details: { action } };
    const message = box.send(worker?.jobId ?? "parent", params.jobId!.trim(), params.text!);
    return { text: `Message ${message.id}: ${message.status}.` + (message.status === "recipient-finished" ? " Recipient will not restart. Report this blocker to the parent; the note remains in herd messages." : " Delivery occurs at the recipient's next turn boundary. Do not wait indefinitely or send acknowledgement-only replies."), details: { action, messageId: message.id, status: message.status } };
  }

  if (action === "models") {
    ensureHerdConfigFile();
    const text = formatWorkers(config, runtime.modelRegistry);
    return { text, details: { action } };
  }

  if (action === "status") {
    const jobs = runtime.queue.list().map((j) => {
      const managed = runtime.state.jobs[j.id];
      return { jobId: j.id, status: j.status, held: j.held, waitReason: j.waitReason,
        ...(managed?.routingReceipt ? { worker: managed.routingReceipt.worker, model: managed.model, thinking: managed.thinking,
          private: managed.private === true, local: managed.local, routingReceipt: managed.routingReceipt } : {}),
      };
    });
    const monLines = runtime.queue.list().map((j) => {
      const managed = runtime.state.jobs[j.id];
      const routing = managed ? formatRouting(managed) : "";
      return `${j.id} ${j.status}${j.held ? " [capacity/lanes held]" : ""} group=${j.group}${j.after.length ? ` after=${j.after.join(",")}` : ""}${routing ? ` · ${routing}` : ""}${j.waitReason ? ` · waiting: ${j.waitReason}` : ""}${j.error ? ` · ${runtime.sanitizeForCloud?.(j.error) ?? j.error}` : ""}`;
    });
    const seats = { local: runtime.localLock.inUse(), model: runtime.monitor.activeCount() };
    const base = `herd status\nlocal seats: ${seats.local}/${runtime.localLock.maxStreamsCount()}\ntracked jobs: ${runtime.queue.list().length}`;
    const text = monLines.length
      ? `${base}\n\n${monLines.join("\n")}`
      : base;
    return { text, details: { action, jobs, seats } };
  }

  if (action === "run") {
    ensureHerdConfigFile();
    const ra = params.runAction ?? "list";
    if (ra === "create") {
      if (!params.name?.trim()) {
        throw new Error("run create requires name=");
      }
      const { runId, runDir } = createRun(
        config.sessionDir,
        params.name,
        params.goal,
        runtime.runScope,
      );
      return {
        text: `Created run ${runId}\n${runDir}`,
        details: { action, runAction: ra, runId, runDir },
      };
    }
    if (ra === "list") {
      return {
        text: formatRunList(config.sessionDir, runtime.runScope),
        details: { action, runAction: ra },
      };
    }
    if (ra === "use") {
      const id = params.run?.trim() || params.name?.trim();
      if (!id) throw new Error("run use requires run= or name=");
      const { runId } = requireActiveOrRef(config.sessionDir, id, runtime.runScope);
      setActiveRun(config.sessionDir, runId, runtime.runScope);
      return {
        text: `Active run set to ${runId}`,
        details: { action, runAction: ra, runId },
      };
    }
    if (ra === "show") {
      const id = params.run?.trim() || params.name?.trim();
      if (!id) throw new Error("run show requires run= or name=");
      return {
        text: formatRunInfo(config.sessionDir, id, runtime.runScope),
        details: { action, runAction: ra, runId: id },
      };
    }
    throw new Error(`Unknown runAction=${ra}`);
  }

  if (action === "journal") {
    ensureHerdConfigFile();
    const { runId, runDir } = requireActiveOrRef(config.sessionDir, params.run, runtime.runScope);
    const done = completedJobIds(runDir);
    const accepted = acceptedJobIds(runDir);
    const unaccepted = [...new Set(done)].filter((id) => !accepted.includes(id));
    return {
      text:
        `journal for ${runId}\n` +
        `accepted: ${accepted.length ? accepted.join(", ") : "(none)"}\n` +
        `completed-unaccepted: ${unaccepted.length ? unaccepted.join(", ") : "(none)"}\n` +
        `(soft resume — skip only accepted goals; history does not restore the queue)`,
      details: { action, runId, completed: done, accepted, unaccepted },
    };
  }

  if (action === "spawn") {
    const herdr = runtime.herdr();
    if (!herdr) {
      throw new Error(TERMINAL_RUNTIME_REQUIRED);
    }
    return enqueueSpawn(runtime, params, signal);
  }

  if (action === "accept") {
    const jobId = params.jobId?.trim();
    if (!jobId) throw new Error("accept requires jobId=");
    const queued = runtime.queue.get(jobId);
    if (!queued || !["completed", "accepted"].includes(queued.status)) {
      throw new Error(`Job '${jobId}' must be completed before acceptance.`);
    }
    const job = runtime.state.jobs[jobId];
    if (!job?.runId) throw new Error("Missing job run");
    const runDir = jobRunDir(job);
    assertRunProject(runDir, runtime.runScope);
    if (params.run && requireActiveOrRef(config.sessionDir, params.run, runtime.runScope).runId !== job.runId) throw new Error("Target belongs to another run");
    if (queued.status !== "accepted") {
      try {
        if (!acceptedJobIds(runDir).includes(jobId)) {
          appendJournal(runDir, {
            jobId, model: job.model ?? "", thinking: job.thinking ?? "", role: job.role ?? "do", taskPreview: "",
            status: "accepted", finishedAt: new Date().toISOString(),
          });
        }
      } catch {
        throw new Error("Could not record acceptance; job remains completed and dependents held. Retry accept after fixing journal storage.");
      }
    }
    runtime.queue.accept(jobId);
    return { text: `Accepted ${jobId}; eligible dependents may now run.`, details: { action, jobId } };
  }

  if (action === "abort") {
    const targetId = params.jobId?.trim();
    if (params.all === true) runtime.router?.cancelAll();
    const aborted = runtime.queue.abort(params.all === true ? undefined : targetId);
    // Esc interrupt only on panes whose jobs were actually aborted.
    const herdr = runtime.herdr();
    if (herdr) {
      for (const id of aborted) {
        const job = runtime.state.jobs[id];
        if (!job?.paneId) continue;
        try {
          await herdr.sendKeys(job.paneId, ["Escape"], signal);
        } catch {
          // ignore
        }
      }
    }
    return {
      text: aborted.length
        ? `Cancellation requested: ${aborted.join(", ")}`
        : "No matching queued or running jobs to abort",
      details: { action, aborted },
    };
  }

  if (action === "steer") {
    const herdr = runtime.herdr();
    if (!herdr) throw new Error(TERMINAL_RUNTIME_REQUIRED);
    const jobId = params.jobId?.trim();
    const task = params.task?.trim();
    if (!jobId || !task) throw new Error("steer requires jobId= and task=");
    const job = runtime.state.jobs[jobId];
    if (!job) throw new Error(`Unknown job '${jobId}'`);
    if (job.private !== true && (params.private === true || redactForCloud(task).count > 0)) {
      throw new Error("Cannot steer private work to a nonprivate job. Spawn a new job with private=true instead.");
    }
    if (runtime.queue.get(jobId)?.status === "running" && job.paneId) {
      if (!runtime.state.activeMonitors.has(jobId)) throw new Error("Job is waiting for dispatch; wait before steering it.");
      const authorizePrivate = () => {
        if (job.private) assertPrivateWorkerAuthorized(runtime.getConfig(), job.routingReceipt?.worker, job.model);
      };
      authorizePrivate();
      const watermark = countSessionEntries(job.sessionFile);
      await submitTaskToPane({
        herdr,
        paneId: job.paneId,
        task,
        sessionFile: job.sessionFile,
        watermark,
        signal,
      }, authorizePrivate);
      return {
        text: `Steered ${jobId} on pane ${job.paneId}`,
        details: { action, jobId },
      };
    }
    const continued = await continueSettledJob(runtime, action, jobId, task, signal);
    if (continued) return continued;
    throw new Error("Steer only a running or settled live job. If the pane is gone, spawn a new job with owns=.");
  }

  if (action === "wait") {
    const herdr = runtime.herdr();
    if (!herdr) throw new Error(TERMINAL_RUNTIME_REQUIRED);
    const jobId = params.jobId?.trim();
    if (!jobId) throw new Error("wait requires jobId=");
    const job = runtime.state.jobs[jobId];
    if (!job) throw new Error(`Unknown job '${jobId}'`);
    const queued = runtime.queue.get(jobId);
    if (!queued) throw new Error(`No queued job '${jobId}'`);
    const finishedInTime = await waitForQueuedJob(queued.finished, params.timeoutMs, signal);
    if (!finishedInTime) {
      return {
        text: `Job ${jobId} still ${queued.status} after ${params.timeoutMs ?? 600_000}ms; it keeps running in the background. Call wait again with a larger timeoutMs (or omit it for the 10-minute default), or check herd status.`,
        details: { action, jobId, status: queued.status, timedOut: true },
      };
    }
    let text = `Job ${jobId}: ${queued.status}${queued.error ? ` · ${runtime.sanitizeForCloud?.(queued.error) ?? queued.error}` : ""}`;
    if (queued.status === "completed") {
      const result = job.outputPath ? `output=${job.outputPath}` : `herd collect jobId=${jobId}`;
      text += `\n${result}\n${reviewHint(jobId)}`;
    }
    return { text, details: { action, jobId } };
  }

  if (action === "collect") {
    const herdr = runtime.herdr();
    if (!herdr) throw new Error(TERMINAL_RUNTIME_REQUIRED);
    const jobId = params.jobId?.trim();
    if (!jobId) throw new Error("collect requires jobId=");
    const job = runtime.state.jobs[jobId];
    if (!job) throw new Error(`Unknown job '${jobId}'`);
    const queued = runtime.queue.get(jobId);
    if (queued && !["completed", "accepted"].includes(queued.status)) throw new Error(`Job ${jobId} is ${queued.status}; no completed result to collect.`);
    const handle = {
      jobId: job.jobId,
      label: job.label,
      paneId: job.paneId,
      workspaceId: job.workspaceId,
      sessionFile: job.sessionFile,
      watermark: job.watermark ?? 0,
      taskPreview: "",
      runId: job.runId ?? undefined,
      outputPath: job.outputPath,
      outputBaselineBytes: job.outputBaselineBytes,
      owns: job.owns,
      forbid: job.forbid,
      model: job.model,
      thinking: job.thinking,
      local: job.local,
      role: job.role,
      private: job.private,
    };
    const collected = await collectReply({ herdr, handle, signal, sanitize: runtime.sanitizeForCloud });
    return {
      text: collected.reply + (reviewDiffPointer(runtime.state, jobId) ? `\n${reviewDiffPointer(runtime.state, jobId)}` : ""),
      details: { action, jobId, source: collected.source },
    };
  }

  if (action === "close") {
    const herdr = runtime.herdr();
    if (!herdr) throw new Error(TERMINAL_RUNTIME_REQUIRED);
    const jobId = params.jobId?.trim();
    if (!jobId) throw new Error("close requires jobId=");
    let job = runtime.state.jobs[jobId];
    if (!job) throw new Error(`Unknown job '${jobId}'`);
    const queued = runtime.queue.get(jobId);
    if (queued?.status === "queued" || queued?.status === "running") {
      runtime.queue.abort(jobId);
      if (!await waitForQueuedJob(queued.finished, params.timeoutMs, signal)) {
        throw new Error(`Job ${jobId} is still stopping; capacity and lanes remain held. Retry herd close after it settles.`);
      }
      // Boot can replace the managed record while cancellation is settling.
      job = runtime.state.jobs[jobId];
      if (!job) throw new Error(`Unknown job '${jobId}'`);
    }
    if (herdr.kind === "core" && job.coreJobLabel) {
      const known = recoveredCorePanes.get(job) ?? new Set<string>();
      recoveredCorePanes.set(job, known);
      if (job.paneId) known.add(job.paneId);
      const matches = await herdr.findWorkerTerminals(job.coreJobLabel, signal);
      for (const terminal of matches) known.add(terminal.address);
      if (!known.size) throw new Error("Core worker cleanup unconfirmed: creation may still be pending. Capacity and lanes remain held; retry herd close to reconcile.");
      for (const paneId of known) {
        job.paneId = paneId;
        // Only a previously observed identity can be confirmed absent after a lost rm reply.
        if (await herdr.getPaneInfo(paneId, signal)) await herdr.closePane(paneId, signal);
      }
      recoveredCorePanes.delete(job);
    } else {
      if (!job.paneId) return { text: `Cancelled ${jobId} before boot`, details: { action, jobId } };
      try {
        await stopAgentInPane({ herdr, paneId: job.paneId, signal });
      } catch {
        // still try close
      }
      await herdr.closePane(job.paneId, signal);
    }
    runtime.state.activeMonitors.delete(jobId);
    finishReviewDiff(runtime.state, jobId);
    runtime.localLock.release(jobId);
    for (const entry of runtime.monitor.listJobs()) if (entry.handle.jobId === jobId) runtime.monitor.releaseTicket(entry.id);
    runtime.queue.releaseBlocked(jobId);
    return {
      text: `Closed pane for ${jobId}`,
      details: { action, jobId },
    };
  }

  if (action === "reset") {
    return {
      text:
        "herd reset: use herd close + herd spawn with a fresh job (per-job sessions are already fresh).",
      details: { action, scaffold: true },
    };
  }

  throw new Error(`Unknown herd action '${action}'`);
}
