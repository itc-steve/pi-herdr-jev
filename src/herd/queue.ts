import { resolve } from "node:path";
import { findOverlappingPath } from "../lanes.ts";
import { canonical } from "./worker-policy.ts";

export type QueueStatus = "queued" | "running" | "completed" | "accepted" | "failed" | "aborted" | "blocked";
export type QueuedJob = {
  id: string;
  group: string;
  maxConcurrent: number;
  cwd: string;
  owns: string[];
  output?: string;
  after: string[];
  run: (signal: AbortSignal) => Promise<unknown>;
  status: QueueStatus;
  controller: AbortController;
  result?: unknown;
  error?: string;
  /** First current eligibility blocker, assigned by the scheduler itself. */
  waitReason?: string;
  held: boolean;
  finished: Promise<void>;
};

export function capacityBlocker(jobs: QueuedJob[], group: string, max: number): string | undefined {
  const holders = jobs.filter(j => j.held && j.group === group);
  const cap = Math.min(max, ...holders.map(j => j.maxConcurrent));
  if (holders.length >= cap) return `Waiting for capacity in group ${group} (${holders.length}/${cap}); held by ${holders.map(j => j.id).join(", ")}.`;
}

/** A failed stop must not release capacity or write lanes under a live worker. */
export class JobCleanupError extends Error {}

export function createJobQueue(opts: {
  onChange?: () => void;
  onComplete?: (job: QueuedJob) => void | Promise<void>;
} = {}) {
  // ponytail: session-local queue, not a durable workflow engine. Reload cancels it;
  // use a persisted scheduler only if restart/resume becomes a requirement.
  const jobs = new Map<string, QueuedJob>();
  const settled = new Map<string, () => void>();
  // Pin reservations at admission, including paths below existing symlink aliases.
  const reservations = new Map<string, { cwd: string; owns: string[] }>();
  let disposed = false;
  let pumping = false;

  function conflicts(a: QueuedJob, b: QueuedJob): boolean {
    if (a.output && a.output === b.output) return true;
    const ar = reservations.get(a.id)!;
    const br = reservations.get(b.id)!;
    const rootsOverlap = findOverlappingPath([ar.cwd], [br.cwd]);
    if (!rootsOverlap) return false;
    // No owns = report-only. Conservatively keep reviews stable across the whole tree.
    if (!a.owns.length || !b.owns.length) return a.owns.length + b.owns.length > 0;
    return !!findOverlappingPath(ar.owns, br.owns);
  }

  function complete(job: QueuedJob) {
    settled.get(job.id)?.();
    settled.delete(job.id);
    // Reporting failures must not turn a completed task into a failed task or leak seats.
    void Promise.resolve().then(() => opts.onComplete?.(job)).catch((err) => {
      console.error("herd completion delivery failed:", err instanceof Error ? err.message : String(err));
    });
    opts.onChange?.();
  }

  function pump() {
    if (disposed || pumping) return;
    pumping = true;
    try {
      const ordered = [...jobs.values()];
      for (let i = 0; i < ordered.length; i++) {
        const job = ordered[i]!;
        if (job.status !== "queued") continue;
        job.waitReason = undefined;
        const dependencies = job.after.map((id) => jobs.get(id)!);
        const failed = dependencies.find((j) => ["failed", "aborted", "blocked"].includes(j.status));
        if (failed) {
          job.status = "blocked";
          job.error = `Dependency ${failed.id} is ${failed.status}; parent must assign a replacement task.`;
          complete(job);
          continue;
        }
        const dependency = dependencies.find((j) => j.status !== "accepted");
        if (dependency) {
          job.waitReason = `Waiting for dependency ${dependency.id} (${dependency.status}); parent acceptance required.`;
          continue;
        }
        const running = ordered.filter((j) => j.held);
        job.waitReason = capacityBlocker(running, job.group, job.maxConcurrent);
        if (job.waitReason) continue;
        const owner = running.find((j) => conflicts(job, j));
        if (owner) {
          job.waitReason = `Waiting for ownership/output conflict with ${owner.id} (${owner.status}; reservation held).`;
          continue;
        }
        // Earlier conflicting jobs retain ordering, even while waiting on acceptance/capacity.
        const predecessor = ordered.slice(0, i).find((j) => j.status === "queued" && conflicts(job, j));
        if (predecessor) {
          job.waitReason = `Waiting behind earlier queued conflicting job ${predecessor.id}.`;
          continue;
        }
        job.status = "running";
        job.held = true;
        opts.onChange?.();
        void (async () => {
          try {
            job.result = await job.run(job.controller.signal);
            job.status = job.controller.signal.aborted ? "aborted" : "completed";
          } catch (err) {
            job.status = err instanceof JobCleanupError ? "blocked" : job.controller.signal.aborted ? "aborted" : "failed";
            job.error = err instanceof Error ? err.message : String(err);
            if (err instanceof JobCleanupError) {
              complete(job); // keep lanes/capacity held until parent explicitly closes the pane
              pump();
              return;
            }
          }
          job.held = false;
          complete(job);
          pump();
        })();
      }
    } finally { pumping = false; }
  }

  function enqueue(input: Omit<QueuedJob, "status" | "controller" | "held" | "finished" | "waitReason">) {
    if (disposed) throw new Error("Queue disposed; reload before spawning.");
    if (jobs.has(input.id)) throw new Error(`Duplicate job ${input.id}`);
    if (!Number.isInteger(input.maxConcurrent) || input.maxConcurrent < 1) throw new Error("maxConcurrent must be a positive integer");
    for (const id of input.after) {
      if (!jobs.has(id)) throw new Error(`Unknown dependency '${id}'; dependencies must already be submitted.`);
    }
    const cwd = canonical(resolve(input.cwd));
    const owns = input.owns.map((p) => canonical(resolve(input.cwd, p)));
    reservations.set(input.id, { cwd, owns });
    const finished = new Promise<void>((r) => settled.set(input.id, r));
    const job: QueuedJob = { ...input, cwd: resolve(input.cwd), status: "queued", controller: new AbortController(), held: false, finished };
    jobs.set(job.id, job);
    pump();
    opts.onChange?.();
    return job;
  }

  function accept(id: string) {
    const job = jobs.get(id);
    if (!job || !["completed", "accepted"].includes(job.status)) throw new Error(`Job '${id}' must be completed before acceptance.`);
    job.status = "accepted";
    pump();
    opts.onChange?.();
  }

  function resume(id: string, run: QueuedJob["run"]) {
    if (disposed) throw new Error("Queue disposed; reload before spawning.");
    const job = jobs.get(id);
    if (!job) throw new Error(`Unknown job '${id}'`);
    if (job.status === "queued" || job.status === "running") throw new Error("Job is already active");
    if (!["completed", "accepted", "failed"].includes(job.status)) {
      throw new Error("Resume only a completed job whose pane still holds the session.");
    }
    job.run = run;
    job.status = "queued";
    job.held = false;
    job.error = undefined;
    job.waitReason = undefined;
    job.result = undefined;
    job.controller = new AbortController();
    job.finished = new Promise<void>((r) => settled.set(id, r));
    pump();
    opts.onChange?.();
    return job;
  }

  function abort(id?: string): string[] {
    const aborted: string[] = [];
    for (const job of jobs.values()) {
      if (id && job.id !== id) continue;
      if (job.status !== "queued" && job.status !== "running") continue;
      job.controller.abort();
      aborted.push(job.id);
      if (job.status === "queued") { job.status = "aborted"; job.waitReason = undefined; complete(job); }
    }
    pump();
    return aborted;
  }

  return {
    enqueue, accept, resume, abort,
    get: (id: string) => jobs.get(id),
    list: () => [...jobs.values()],
    releaseBlocked: (id: string) => {
      const job = jobs.get(id);
      if (job?.status === "blocked") { job.held = false; pump(); }
    },
    dispose: () => { disposed = true; abort(); },
  };
}
export type JobQueue = ReturnType<typeof createJobQueue>;
