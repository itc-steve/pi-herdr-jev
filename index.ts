import { isToolCallEventType, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  assertNoCompetingPackages,
  CompetingPackageError,
} from "./src/conflict.ts";
import { loadHerdConfig } from "./src/config.ts";
import { canRequestSudo, privateWorkerNames } from "./src/workers.ts";
import {
  createPrivateKeyContinuationTracker,
  isPrivateKeyPath,
  isSshConfigPath,
  redactContextMessages,
  redactForCloud,
  redactProviderPayload,
  REDACTION_GUIDANCE,
} from "./src/private.ts";
import { createHerdState } from "./src/state.ts";
import { createJevRouter } from "./src/herd/jev.ts";
import { executeHerd } from "./src/herd/actions.ts";
import { createWorkerPolicyCheck } from "./src/herd/worker-policy.ts";
import { herdRenderCall, herdRenderResult, registerHerdMessageRenderers } from "./src/herd/render.ts";
import {
  getHerdSlashCompletions,
  HERD_SLASH_HELP,
  HerdSlashHelpError,
  parseHerdSlashArgs,
} from "./src/herd/slash.ts";
import { registerHerdrTool } from "./src/herdr/tool.ts";
import { registerOvisSudo } from "./src/herdr/sudo.ts";
import { registerAskUser } from "./src/ask/ask-user.ts";
import { bindHerdrAttention } from "./src/ask/herdr-attention.ts";
import { createTerminalClient } from "./src/herdr/runtime.ts";
import { createHerdMonitor, type MonitorCompleteEvent } from "./src/herd/monitor.ts";
import { createJobQueue, type JobQueue } from "./src/herd/queue.ts";
import { bindWorkerMailbox } from "./src/herd/mailbox-worker.ts";
import { formatHerdResultMessage } from "./src/herd/boot.ts";
import { finishReviewDiff, reviewDiffPointer } from "./src/herd/review-diff.ts";
import { appendJournal } from "./src/journal.ts";
import { createRunScope, jobRunDir } from "./src/runs.ts";
import { randomUUID } from "node:crypto";
import {
  createPiHolder,
  refreshPiHolder,
  safeSendDisplay,
  safeSendFollowUp,
  shouldTriggerParentTurn,
} from "./src/harness/pi-holder.ts";
import {
  createHerdUiBinder,
  ensureHerdToolsActive,
} from "./src/harness/ui-bind.ts";
import {
  errorText,
  isAbortError,
  softToolResult,
} from "./src/harness/errors.ts";
import {
  getOrCreateLocalLock,
  replaceHarnessDispose,
} from "./src/harness/reload.ts";

const ActionEnum = Type.Enum(
  [
    "models",
    "status",
    "run",
    "spawn",
    "accept",
    "steer",
    "peers",
    "message",
    "messages",
    "abort",
    "wait",
    "collect",
    "reset",
    "close",
    "journal",
  ] as const,
  {
    type: "string",
    description:
      "Jev selects public profiles; explicit private jobs bypass Jev. Describe the task; no worker/model selection. " +
      "Only the parent may spawn, steer a live job or accept verified work. Declare owns= for edits, after= for accepted dependencies.",
  },
);

const RunActionEnum = Type.Enum(["create", "list", "use", "show"] as const, {
  type: "string",
  description: "When action=run: create|list|use|show handoff folders.",
});

const HerdParams = Type.Object({
  action: ActionEnum,
  task: Type.Optional(Type.String({ description: "Spawn: goal, checks and stop conditions. Steer: answer or correction for the existing jobId=, plus what to recheck. No private values." })),
  text: Type.Optional(Type.String({ minLength: 1, maxLength: 4096, description: "Advisory note for message; target jobId=. Parent notes to a settled live public worker continue that session. No private jobs or data. Limited to 4096 UTF-8 bytes." })),
  after: Type.Optional(Type.String({ description: "Comma-separated existing job IDs. Run only after parent accepts every dependency." })),
  label: Type.Optional(Type.String({ description: "Two-word worker label (TUI tab or core terminal; task or agent role)" })),
  run: Type.Optional(Type.String({ description: "Handoff run id" })),
  runAction: Type.Optional(RunActionEnum),
  name: Type.Optional(Type.String({ description: "For run create/use/show" })),
  goal: Type.Optional(Type.String()),
  reads: Type.Optional(Type.String()),
  output: Type.Optional(
    Type.String({
      description: "Required for async spawn — artifact under the run dir",
    }),
  ),
  owns: Type.Optional(Type.String({ description: "Comma-separated project-relative files/directories this job may edit. Omit for report-only. Conflicting jobs queue." })),
  forbid: Type.Optional(Type.String()),
  waitForReply: Type.Optional(Type.Boolean()),
  private: Type.Optional(
    Type.Boolean({
      description:
        "Normally omit. Use for explicit user privacy requests or when original confidential values are needed, never because of a masked example. Requires trusted private workers and private.enabled; return only sanitized findings.",
    }),
  ),
  jobId: Type.Optional(Type.String()),
  all: Type.Optional(Type.Boolean()),
  timeoutMs: Type.Optional(Type.Number({ description: "Max ms to block on spawn(waitForReply)/wait/close. Omit for the 10-minute default. A timeout never cancels the job — it keeps running; wait again with a larger budget." })),
  cwd: Type.Optional(Type.String()),
});

const PROMPT_GUIDELINES = [
  "For nontrivial herd spawn tasks, put a short numbered goal checklist (G1, G2, …) in task= with inputs, how to verify each goal and when to stop. Queue independent work within capacity; never spawn filler. Workers cannot delegate.",
  "For herd spawn declare owns= for edits (otherwise report-only), after= for accepted dependencies and a unique output= for async jobs. Conflicting writes and reviews wait; do not edit claimed files. When useful, get an independent review of stable work, preferably from another provider. Sanitize private findings before cloud review.",
  "For herd spawn, private=true bypasses Jev and requires authorized private workers. Normally omit private; use private=true for explicit privacy requests or when original confidential values are needed, never because of a masked example. Only trusted private workers may access originals; use safe references and return sanitized findings. New defaults queue private jobs on a busy local primary and block if unavailable.",
  "On other herd spawns Jev considers the task, user messages (including ask_user answers) and public profiles. The user's worker, effort or strongest-model preference overrides task fit, never privacy. Do not choose workers, models or thinking or invent preferences in task text. Low confidence alone needs no clarification. Blocked routing launches no job; fix the blocker or use ask_user if user input is needed.",
  "Read the report at each herd-result pointer. A completed job can report a blocker. Verify each goal against the actual work and checks; only then herd accept jobId= to release dependents. Answer worker questions from the task or code when possible; ask_user for human decisions.",
  "For a small same-scope fix, missing check or resolved question, prefer herd steer jobId=… task=… on the same live session before accepting. Send the answer or gap and targeted recheck, then herd wait and verify the updated report. If still blocked without new input, surface the blocker; do not loop or replay uncertain actions.",
  "Use a fresh herd spawn for a distinct task, independent review, changed ownership/privacy/routing, stale or full context, a missing pane or an explicit fresh start. Steer keeps the worker and permissions; never steer private work to a public job. Leave live user, trust and permission prompts to the user; never steer into them.",
  "Never open-all / ensure loops. Only herd spawn boots workers, each in a new background tab. Never split the orchestrator's tab for workers; preserve its size and focus.",
  "Use herd peers and herd message jobId=… text=… for advisory notes to active public workers; herd messages shows delivery. No private data, assignments, permission changes or acknowledgements. Private jobs have no mailbox. Parent messages to settled live public jobs resume them; peer notes do not.",
  "Use herdr to view/focus; never herdr-run to assign herd jobs. Herdr is the user's view; herd assigns work.",
];

type StateExtras = {
  _localHeld?: Set<string>;
};

export default function (pi: ExtensionAPI) {
  try {
    assertNoCompetingPackages();
  } catch (err) {
    if (err instanceof CompetingPackageError) {
      console.error(err.message);
      pi.registerCommand("herd", {
        description: "BLOCKED — competing herd resources enabled",
        handler: async (_args, ctx) => {
          ctx.ui.notify(
            "pi-herdr-jev blocked: disable competing herd extensions and skills",
            "error",
          );
          pi.sendMessage({
            customType: "herd-blocked",
            content: err.message,
            display: true,
          });
        },
      });
      return;
    }
    throw err;
  }

  // Without a stable Pi identity, isolate this extension instance rather than share a pointer.
  const ephemeralSessionId = randomUUID();
  const scopeFor = (ctx: ExtensionContext) => {
    const id = ctx.sessionManager?.getSessionId?.();
    const file = ctx.sessionManager?.getSessionFile?.();
    return createRunScope(ctx.cwd, id ? `id:${id}` : file ? `file:${file}` : `ephemeral:${ephemeralSessionId}`);
  };
  const holder = createPiHolder(pi);
  const ui = createHerdUiBinder();

  let config = loadHerdConfig();
  // One session-scoped router tracks cancellable pre-admission work.
  const router = createJevRouter();
  // Survive /reload so local GPU seats aren't double-booked across factory runs.
  const localLock = getOrCreateLocalLock(config.maxModelConcurrent);
  const state = createHerdState() as ReturnType<typeof createHerdState> &
    StateExtras;
  state._localHeld = new Set();
  const workerMailbox = bindWorkerMailbox(pi);
  function closeMailboxes() {
    for (const box of state.mailboxes.values()) {
      try { box.close(); } catch { console.error("Could not close herd mailbox admission"); }
    }
    try { workerMailbox?.dispose(); } catch { console.error("Could not close worker mailbox"); }
  }

  function refreshConfig() {
    config = loadHerdConfig();
    localLock.setMaxStreams(config.maxModelConcurrent);
  }

  // ── Private mode: cloud-parent redaction ─────────────────────────────
  // Hosted parent sessions still redact, even when their model is private-eligible.
  // Only a per-job private worker session may bypass for a trusted hosted model.
  const isWorker = process.env.PI_HERD_WORKER === "1";
  const privateWorkerSession = process.env.PI_HERD_PRIVATE === "1" && isWorker;
  let currentModelIdentity: string | undefined;
  const privateKeyTracker = createPrivateKeyContinuationTracker();

  function cloudIdentity(ctx?: Pick<ExtensionContext, "model">): string | undefined {
    const m = ctx?.model;
    return m?.provider && m?.id ? `${m.provider}/${m.id}` : undefined;
  }

  function noteModelIdentity(ctx?: Pick<ExtensionContext, "model">): void {
    if (ctx) currentModelIdentity = cloudIdentity(ctx);
  }

  function isCloudIdentity(identity: string | undefined): boolean {
    // Unknown/untrusted identity fails closed, including model switches inside a worker.
    const trustedPrivateSession = privateWorkerSession && config.private.enabled && privateWorkerNames(config.private).some(name => config.workers[name]?.model === identity && identity !== undefined);
    return !trustedPrivateSession && (!config.local.enabled || identity !== config.local.model);
  }

  /** Identity for trusted private/local execution; redacts otherwise. Idempotent. */
  function sanitizeForCloud(text: string): string {
    if (!isCloudIdentity(currentModelIdentity)) return text;
    return redactForCloud(text).redacted;
  }

  // Always dispatch herdr via the refreshable holder (stale pi after reload).
  const herdrClient = createTerminalClient((command, args, options) =>
    holder.pi.exec(command, args, options),
  );
  const sudo = herdrClient && process.platform === "linux"
    ? registerOvisSudo(pi, () => canRequestSudo(config, currentModelIdentity) ? currentModelIdentity : undefined)
    : undefined;
  const checkWorkerPolicy = createWorkerPolicyCheck();
  pi.on("tool_call", (event, ctx) => {
    if (isToolCallEventType("edit", event) || isToolCallEventType("write", event)) {
      return checkWorkerPolicy(event, ctx);
    }
    if (isToolCallEventType("bash", event) || (event.toolName === "herdr" && event.input.action === "run")) {
      if (typeof event.input.command === "string") return sudo?.checkCommand(event.input.command, ctx);
    }
  });
  const promptGuidelines = isWorker
    ? ["You are a herd worker, not the orchestrator. Do not delegate or accept jobs. Put task questions for the parent in your handoff, not ask_user (human input) or a mailbox. On a parent follow-up, address only the gap within your original permissions, recheck affected goals and update the same report."]
    : herdrClient?.kind === "core"
      ? [...PROMPT_GUIDELINES.slice(0, -1), "Use herdr to inspect/control existing core terminals; no workspace/tab/layout/focus actions. Never assign work via herdr run. Preserve current UI focus."]
      : PROMPT_GUIDELINES;

  let monitor!: ReturnType<typeof createHerdMonitor>;
  let queue: JobQueue;

  /** No Herd footer/chip: bind the live ctx so notifications reach it. */
  function refreshSurfaces(ctx?: Pick<ExtensionContext, "ui" | "hasUI">) {
    if (disposed) return;
    if (ctx) ui.bind(ctx);
    if (!herdrClient) ui.clear();
  }

  /** Coalesce nearby completion pointers without delaying acceptance-dependent jobs. */
  const pendingResults: string[] = [];
  let resultFlushTimer: ReturnType<typeof setTimeout> | null = null;
  /** Parent session idle? Captured at job complete so a busy turn isn't followed by a second one. */
  let parentIdle = true;
  let parentAborted = false;
  let cancellation = 0;
  let disposed = false;

  const onComplete = async (event: MonitorCompleteEvent) => {
      // Capture before journal I/O — parent may settle in that window.
      const parentIdleAtComplete = parentIdle;
      const cancellationAtComplete = cancellation;
      const h = event.job.handle;
      const mailbox = !h.private && h.runId ? state.mailboxes.get(h.runId) : undefined;
      let missed = 0;
      try {
        mailbox?.finish(h.jobId);
        missed = mailbox?.messages().filter((m) => m.to === h.jobId && m.status === "recipient-finished").length ?? 0;
      } catch { console.error("Could not read job mailbox completion status"); }
      state.activeMonitors.delete(h.jobId);
      if (state._localHeld?.has(h.jobId)) {
        localLock.release(h.jobId);
        state._localHeld.delete(h.jobId);
      }
      refreshSurfaces();

      if (h.runId && event.status === "done") {
        try {
          const runDir = jobRunDir(h);
          appendJournal(runDir, {
            jobId: h.jobId,
            model: h.model,
            thinking: h.thinking,
            role: h.role as "do" | "think",
            taskPreview: h.taskPreview,
            output: h.outputPath,
            status: "ok",
            finishedAt: new Date().toISOString(),
          });
        } catch {
          // ignore journal errors
        }
      }

      refreshConfig();
      // Cloud parent: redact before the 4000-char truncation inside
      // formatHerdResultMessage (truncation cannot see what was redacted).
      const reply = event.reply != null ? sanitizeForCloud(event.reply) : event.reply;
      const error = event.error != null ? sanitizeForCloud(event.error) : event.error;
      const content = formatHerdResultMessage({
        jobId: h.jobId,
        label: h.label,
        status: event.status,
        role: h.role,
        model: h.model,
        thinking: h.thinking,
        taskPreview: h.taskPreview,
        runId: h.runId,
        outputPath: h.outputPath,
        owns: h.owns,
        reply,
        error,
        resultDelivery: config.defaults.resultDelivery,
      });

      if (disposed) return;
      const review = h.private ? "" : reviewDiffPointer(state, h.jobId);
      pendingResults.push(content + (review ? `\n${review}` : "") + (missed ? `\n${missed} undelivered note(s). Check herd messages run=${h.runId} before deciding how to proceed.` : ""));
      // Deliver promptly: dependencies may be waiting on parent acceptance.
      // Batch only same-tick completions, not the whole queue (which can deadlock).
      if (resultFlushTimer) return;

      // Defer so we never deliver mid-tool-turn bookkeeping; coalesce concurrent finishes.
      resultFlushTimer = setTimeout(() => {
        resultFlushTimer = null;
        if (!pendingResults.length) return;
        const batch = pendingResults.splice(0).join("\n\n──\n\n");
        // triggerTurn false → append only. Display-only sendMessage while
        // streaming would steer (pi treats missing triggerTurn as true).
        safeSendFollowUp(holder, batch, {
          customType: "herd-result",
          triggerTurn: shouldTriggerParentTurn(
            config.defaults.triggerTurnOnResult,
            parentIdleAtComplete && parentIdle && !parentAborted && cancellationAtComplete === cancellation,
          ),
          details: { batched: true },
        });
      }, 0);
  };

  monitor = createHerdMonitor({
    getMaxConcurrent: () => config.maxModelConcurrent,
    herdr: () => herdrClient,
    sanitizeReply: sanitizeForCloud,
    onChange: () => refreshSurfaces(),
    onBlocked: (jobId, paneId) => ui.notify(`herd ${jobId} (${paneId}) is waiting for user input`, "warning"),
    onComplete: event => {
      finishReviewDiff(state, event.job.handle.jobId);
      return onComplete(event);
    },
  });
  queue = createJobQueue({
    onChange: () => refreshSurfaces(),
    onComplete: async (job) => {
      const managed = state.jobs[job.id];
      if (!managed) return;
      const result = job.result as { handle?: import("./src/herd/boot.ts").JobHandle; text?: string } | undefined;
      const handle = result?.handle ?? { ...managed, runId: managed.runId ?? undefined, watermark: managed.watermark ?? 0, taskPreview: managed.label };
      const status = job.status === "completed" || job.status === "accepted" ? "done" : job.status === "aborted" ? "aborted" : "failed";
      await onComplete({ job: { id: job.id, handle, startedAt: managed.launchedAt, brief: handle.taskPreview, status, slotHeld: job.held }, status, reply: result?.text, error: job.error });
    },
  });

  let askUser: { dispose(): void } | undefined;
  replaceHarnessDispose(() => {
    disposed = true;
    askUser?.dispose();
    router.cancelAll();
    queue.dispose();
    closeMailboxes();
    if (resultFlushTimer) clearTimeout(resultFlushTimer);
    monitor.dispose();
    ui.clear();
  });

  const runtime = {
    getActiveTools: () => pi.getActiveTools(),
    getConfig: () => {
      refreshConfig();
      return config;
    },
    state,
    localLock,
    herdr: () => herdrClient,
    monitor,
    queue,
    workerMailbox,
    router,
    sanitizeForCloud,
  };

  pi.on("session_start", async (event, ctx) => {
    refreshPiHolder(holder, pi);
    noteModelIdentity(ctx);
    parentIdle = ctx.isIdle?.() !== false;
    const inherited = process.env.PI_HERD_WORKER === "1" && process.env.PI_HERD_ACTIVE_TOOLS;
    if (inherited) {
      // Seed the worker once. Later searches and reloads belong to its own session.
      if (event.reason === "startup") pi.setActiveTools(JSON.parse(inherited));
    } else {
      ensureHerdToolsActive(pi, herdrClient ? ["herd", "herdr", "ask_user"] : ["herd", "ask_user"]);
    }
    refreshSurfaces(ctx);
  });

  pi.on("agent_start", async (_event, ctx) => {
    parentAborted = false;
    parentIdle = false;
    noteModelIdentity(ctx);
    refreshSurfaces(ctx);
  });

  pi.on("model_select", async (_event, ctx) => {
    noteModelIdentity(ctx);
  });

  pi.on("agent_settled", async (event, ctx) => {
    parentAborted = event.aborted;
    if (event.aborted) cancellation++;
    parentIdle = !event.aborted;
    refreshSurfaces(ctx);
  });

  pi.on("session_shutdown", async () => {
    disposed = true;
    router.cancelAll();
    if (resultFlushTimer) clearTimeout(resultFlushTimer);
    queue.dispose();
    closeMailboxes();
    monitor.dispose();
    ui.clear();
  });

  // Mutate structured contributions, never replace another extension's prompt.
  pi.on("before_agent_start", async (event, ctx) => {
    refreshConfig();
    noteModelIdentity(ctx);
    const options = event.systemPromptOptions;
    const owned = new Set([...PROMPT_GUIDELINES, ...promptGuidelines, REDACTION_GUIDANCE]);
    const keepOther = (rules: string[]) => rules.filter((rule) => !owned.has(rule));
    options.promptGuidelines = keepOther(options.promptGuidelines);
    options.toolGuidelines.herd = keepOther(options.toolGuidelines.herd ?? []);
    options.toolGuidelines.herd.push(...promptGuidelines);
    // Managed workers already receive this notice in their handoff.
    if (!isWorker) options.promptGuidelines.push(REDACTION_GUIDANCE);
  });

  // Redact untrusted tool results even when private dispatch is disabled.
  pi.on("tool_result", async (event, ctx) => {
    if (!isCloudIdentity(cloudIdentity(ctx))) return;
    const input = event.input as Record<string, unknown>;
    const path = typeof input.path === "string" ? input.path : undefined;
    const command = typeof input.command === "string" ? input.command : "";
    const commandReadsPrivateKey = command
      .split(/\s+/)
      .some((part) => isPrivateKeyPath(part.replace(/^[<>()'\"]+|[<>()'\";|&]+$/g, "")));
    const forcePrivateKey =
      isPrivateKeyPath(path) ||
      commandReadsPrivateKey ||
      (event.toolName === "read" && privateKeyTracker.forcePrivateKey(path));
    const forceSshConfig = isSshConfigPath(path);

    let total = 0;
    let forcePK = forcePrivateKey;
    // A credential can straddle adjacent text blocks from a tool.
    const joined: typeof event.content = [];
    for (const block of event.content) {
      const last = joined.at(-1);
      if (block.type === "text" && last?.type === "text") last.text += block.text;
      else joined.push({ ...block });
    }
    const content = joined.map((block) => {
      if (block.type !== "text") return block; // images untouched
      const r = redactForCloud(block.text, {
        forceSshConfig: forceSshConfig || undefined,
        forcePrivateKey: forcePK || undefined,
      });
      if (event.toolName === "read") {
        privateKeyTracker.noteChunk(path, block.text);
        forcePK = privateKeyTracker.forcePrivateKey(path);
      }
      if (r.count === 0) return block;
      total += r.count;
      return { ...block, text: r.redacted };
    });

    const metadata = structuredClone({ details: event.details, structuredContent: event.structuredContent });
    const metadataChanged = redactProviderPayload(metadata);
    if (total === 0 && !metadataChanged) return;
    return { content, ...metadata };
  });

  // Cloud parent: redact session history before each LLM call (also covers
  // local→cloud model switch — context fires on a copy every call).
  pi.on("context", async (event, ctx) => {
    if (!isCloudIdentity(cloudIdentity(ctx))) return;
    if (!redactContextMessages(event.messages)) return;
    return { messages: event.messages };
  });

  pi.on("context_with_system", async (event, ctx) => {
    if (!isCloudIdentity(cloudIdentity(ctx))) return;
    if (redactProviderPayload(event.messages)) return { messages: event.messages };
  });

  // Default summarizers bypass normal context/provider hooks; sanitize copies.
  pi.on("session_before_compact", async (event, ctx) => {
    if (!isCloudIdentity(cloudIdentity(ctx))) return;
    // Pi does not apply mutations to customInstructions to the default call.
    if (event.customInstructions && redactForCloud(event.customInstructions).count) return { cancel: true };
    const preparation = structuredClone(event.preparation);
    redactProviderPayload(preparation);
    for (const key of ["read", "edited", "written"] as const) {
      preparation.fileOps[key] = new Set([...preparation.fileOps[key]].map(path => redactForCloud(path).redacted));
    }
    Object.assign(event.preparation, preparation);
    const entries = structuredClone(event.branchEntries);
    redactProviderPayload(entries);
    event.branchEntries.splice(0, event.branchEntries.length, ...entries);
  });

  pi.on("session_before_tree", async (event, ctx) => {
    if (!isCloudIdentity(cloudIdentity(ctx))) return;
    const entries = structuredClone(event.preparation.entriesToSummarize);
    redactProviderPayload(entries);
    // Pi retains the original array reference for the default summarizer.
    event.preparation.entriesToSummarize.splice(0, event.preparation.entriesToSummarize.length, ...entries);
    if (event.preparation.customInstructions !== undefined) {
      return { customInstructions: redactForCloud(event.preparation.customInstructions).redacted };
    }
  });

  // Additional wire-payload safety net for transports exposing this hook.
  pi.on("before_provider_request", async (event, ctx) => {
    if (!isCloudIdentity(cloudIdentity(ctx))) return;
    if (!redactProviderPayload(event.payload)) return;
    return event.payload;
  });

  if (herdrClient) registerHerdrTool(pi, herdrClient);
  bindHerdrAttention(pi.events);
  askUser = registerAskUser(pi, sudo?.approve);
  registerHerdMessageRenderers(pi);

  pi.registerTool({
    name: "herd",
    label: "herd",
    description:
      "Configured public profiles and deterministic private routing. Nonblocking queue, write lanes, accepted dependencies, trusted private operations, and run-scoped peer messages.",
    promptSnippet: isWorker
      ? (workerMailbox ? "Advisory notes between active public workers only; report to the parent via your handoff." : "No mailbox. Return only sanitized findings through the assigned handoff.")
      : "Spawn bounded jobs, steer in-scope follow-ups on live sessions, accept verified results. Explicit private jobs bypass Jev; user routing cannot override privacy.",
    promptGuidelines: promptGuidelines,
    renderCall: herdRenderCall,
    renderResult: herdRenderResult,
    parameters: HerdParams,
    // Parallel: async spawn returns quickly; wait/collect still share the same tool.
    executionMode: "parallel",
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      refreshSurfaces(ctx);
      noteModelIdentity(ctx);
      let progress: ReturnType<typeof setInterval> | undefined;
      try {
        if (onUpdate && (params.action === "wait" || params.action === "collect" || (params.action === "spawn" && params.waitForReply))) {
          progress = setInterval(() => {
            const jobs = queue.list();
            const count = (status: string) => jobs.filter((job) => job.status === status).length;
            onUpdate({ content: [{ type: "text", text: `herd: ${count("running")} running · ${count("queued")} queued · ${count("completed")} awaiting acceptance · ${monitor.blockedJobs().length} waiting for user` }], details: { action: params.action } });
          }, 1000);
        }
        const result = await executeHerd(
          // Recovery actions must remain usable if the project directory was moved or removed.
          { ...runtime, get runScope() { return scopeFor(ctx); }, modelRegistry: ctx.modelRegistry, routingContext: ctx },
          params,
          signal,
        );
        refreshSurfaces(ctx);
        return {
          content: [{ type: "text" as const, text: result.text }],
          details: result.details,
        };
      } catch (err) {
        // Hard-cancel on Esc so the harness marks the tool aborted.
        if (isAbortError(err, signal)) throw err;
        refreshSurfaces(ctx);
        return softToolResult(errorText(err), {
          action: params.action,
        });
      } finally {
        if (progress) clearInterval(progress);
      }
    },
  });

  pi.registerCommand("herd", {
    description:
      "Herd ops. /herd help, /herd status, /herd abort — all other herd actions use the herd tool",
    getArgumentCompletions: (prefix: string) => getHerdSlashCompletions(prefix),
    handler: async (args, ctx) => {
      refreshPiHolder(holder, pi);
      refreshSurfaces(ctx);
      noteModelIdentity(ctx);
      try {
        let params;
        try {
          params = parseHerdSlashArgs(args ?? "");
        } catch (err) {
          const text =
            err instanceof HerdSlashHelpError
              ? HERD_SLASH_HELP
              : err instanceof Error
                ? `${err.message}\n\n${HERD_SLASH_HELP}`
                : String(err);
          safeSendDisplay(holder, text, { customType: "herd-slash" });
          ui.notify(
            err instanceof HerdSlashHelpError ? "herd help" : "herd usage error",
            err instanceof HerdSlashHelpError ? "info" : "warning",
          );
          return;
        }

        // Slash starts may kick async monitors; executeHerd returns once spawn
        // is queued / wait completes — never hold the command for onComplete.
        const result = await executeHerd({ ...runtime, get runScope() { return scopeFor(ctx); }, modelRegistry: ctx.modelRegistry, routingContext: ctx }, params, ctx.signal);
        refreshSurfaces(ctx);
        safeSendDisplay(holder, result.text, {
          customType: "herd-slash",
          details: result.details,
        });
        const firstLine =
          result.text.split("\n").find((l) => l.trim()) ?? "herd done";
        ui.notify(
          firstLine.length > 80 ? `${firstLine.slice(0, 77)}…` : firstLine,
          "info",
        );
      } catch (err) {
        const message = errorText(err);
        safeSendDisplay(holder, message, { customType: "herd-slash" });
        ui.notify(message.slice(0, 80), "error");
      }
    },
  });
}
