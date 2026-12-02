import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { expandHome } from "./config.ts";

export type RunMeta = {
  id: string;
  name: string;
  goal?: string;
  createdAt: string;
  projectDir: string;
};

export type RunScope = { projectDir: string; sessionId: string };

export function createRunScope(cwd: string, sessionId: string = randomUUID()): RunScope {
  // realpath preserves case-sensitive projects and resolves symlinks/junctions on the host OS.
  return { projectDir: realpathSync.native(resolve(cwd)), sessionId };
}

function scopeKey(scope: RunScope): string {
  if (!scope?.projectDir || !scope.sessionId) throw new Error("Missing parent run scope; create a run from the current Pi session.");
  return createHash("sha256").update(JSON.stringify([scope.projectDir, scope.sessionId])).digest("hex");
}

export function assertRunProject(runDir: string, scope: RunScope): void {
  scopeKey(scope);
  let meta: RunMeta | undefined;
  try { meta = JSON.parse(readFileSync(join(runDir, "meta.json"), "utf8")); } catch { /* Fail closed below. */ }
  if (!meta?.projectDir || typeof meta.projectDir !== "string") {
    throw new Error("Run lacks project provenance. Leave legacy history untouched; use herd run create name=… in this project.");
  }
  if (meta.projectDir !== scope.projectDir) throw new Error("Run belongs to another project; use herd run create name=… in this project.");
}

/** Session paths are pinned at admission, unlike the active pointer or live config. */
export function jobRunDir(job: { sessionFile: string; runId?: string | null }): string {
  const runDir = dirname(dirname(job.sessionFile));
  if (!job.runId || basename(runDir) !== job.runId || basename(dirname(job.sessionFile)) !== "sessions") {
    throw new Error("Missing pinned job run directory");
  }
  return runDir;
}

const TEMPLATE_FILES: Record<string, (goal?: string) => string> = {
  "instruction.md": (goal) =>
    `# Instruction\n\n${goal?.trim() || "(goal TBD)"}\n\n## Constraints\n\n- \n\n## Helpful info\n\n- \n`,
  "context.md": () => `# Context\n\n(fill via herd spawn)\n`,
  "plan.md": () =>
    `# Plan\n\n## Approach\n\n- \n\n## Parallel lanes\n\n` +
    `Before multi-writer fan-out, list disjoint owns=/forbid= per job:\n\n` +
    `| Job label | owns= | forbid= |\n|-----------|-------|--------|\n| | | |\n\n`,
  "progress.md": () => `# Progress\n\n- \n`,
};

function slugify(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "run";
}

function todayStamp(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function runsRoot(sessionDir: string): string {
  return resolve(expandHome(sessionDir), "runs");
}

export function activePath(sessionDir: string, scope: RunScope): string {
  return join(runsRoot(sessionDir), ".active-scopes", scopeKey(scope));
}

export function createRun(
  sessionDir: string,
  name: string,
  goal: string | undefined,
  scope: RunScope,
): { runId: string; runDir: string; meta: RunMeta } {
  scopeKey(scope);
  const slug = slugify(name);
  const project = `${slugify(basename(scope.projectDir))}-${createHash("sha256").update(scope.projectDir).digest("hex").slice(0, 10)}`;
  const runId = `${todayStamp()}_${project}_${slug}_${randomUUID().slice(0, 8)}`;
  const runDir = join(runsRoot(sessionDir), runId);
  if (existsSync(runDir)) {
    throw new Error(`Run already exists: ${runId}`);
  }
  mkdirSync(runsRoot(sessionDir), { recursive: true });
  mkdirSync(runDir); // Exclusive allocation even if two callers generate the same ID.
  mkdirSync(join(runDir, "sessions"));
  mkdirSync(join(runDir, "jobs"), { recursive: true });
  for (const [file, body] of Object.entries(TEMPLATE_FILES)) {
    writeFileSync(join(runDir, file), body(goal));
  }
  const meta: RunMeta = {
    id: runId,
    name: slug,
    goal: goal?.trim() || undefined,
    createdAt: new Date().toISOString(),
    projectDir: scope.projectDir,
  };
  writeFileSync(join(runDir, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`);
  writeFileSync(join(runDir, "journal.jsonl"), "");
  setActiveRun(sessionDir, runId, scope);
  return { runId, runDir, meta };
}

function isSafeRunId(id: string): boolean {
  return (
    id.length > 0 &&
    !id.startsWith(".") &&
    !id.includes("/") &&
    !id.includes("\\") &&
    !id.includes("\0") &&
    id !== ".."
  );
}

function assertSafeRunId(sessionDir: string, runId: string): string {
  const root = resolve(runsRoot(sessionDir));
  const abs = resolve(root, runId);
  if (!isSafeRunId(runId) || dirname(abs) !== root) {
    throw new Error(`Invalid run id '${runId}'`);
  }
  return abs;
}

export function setActiveRun(sessionDir: string, runId: string, scope: RunScope): void {
  const root = runsRoot(sessionDir);
  mkdirSync(root, { recursive: true });
  const runDir = assertSafeRunId(sessionDir, runId);
  if (!existsSync(runDir)) {
    throw new Error(`Unknown run '${runId}'`);
  }
  assertRunProject(runDir, scope);
  const pointer = activePath(sessionDir, scope);
  mkdirSync(dirname(pointer), { recursive: true });
  writeFileSync(pointer, `${runId}\n`);
}

export function getActiveRun(sessionDir: string, scope: RunScope): string | null {
  const p = activePath(sessionDir, scope);
  if (!existsSync(p)) return null;
  const id = readFileSync(p, "utf8").trim();
  if (!id || !isSafeRunId(id)) return null;
  const root = resolve(runsRoot(sessionDir));
  const abs = resolve(root, id);
  if (dirname(abs) !== root || !existsSync(abs)) return null;
  assertRunProject(abs, scope);
  return id;
}

export function listRuns(sessionDir: string, scope: RunScope): string[] {
  scopeKey(scope);
  const root = runsRoot(sessionDir);
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith("."))
    .map((d) => d.name)
    .filter((id) => {
      try { assertRunProject(join(root, id), scope); return true; } catch { return false; }
    })
    .sort()
    .reverse();
}

export function runDirFor(sessionDir: string, runId: string): string {
  return assertSafeRunId(sessionDir, runId);
}

export function requireActiveOrRef(
  sessionDir: string,
  run: string | undefined,
  scope: RunScope,
): { runId: string; runDir: string } {
  scopeKey(scope);
  const runId = run?.trim() || getActiveRun(sessionDir, scope);
  if (!runId) {
    throw new Error(
      "No active run for this project and parent session. Use herd run create name=… or herd run list then pass an exact run= ID. Legacy global .active is ignored.",
    );
  }
  if (!isSafeRunId(runId)) {
    throw new Error(`Invalid run '${runId}'`);
  }
  const runDir = runDirFor(sessionDir, runId);
  if (!existsSync(runDir)) throw new Error(`Unknown run '${runId}'. Use an exact run ID from herd run list or herd run create name=…; partial names are not resolved.`);
  assertRunProject(runDir, scope);
  return { runId, runDir };
}

export function formatRunList(sessionDir: string, scope: RunScope): string {
  const active = getActiveRun(sessionDir, scope);
  const runs = listRuns(sessionDir, scope);
  if (!runs.length) return "No herd runs for this project. Use herd run create name=…; legacy histories without project provenance are not adopted.";
  const lines = [`herd runs for ${scope.projectDir}:`];
  for (const id of runs) {
    lines.push(`  ${id === active ? "*" : " "} ${id}`);
  }
  return lines.join("\n");
}

export function formatRunInfo(sessionDir: string, runId: string, scope: RunScope): string {
  const { runDir } = requireActiveOrRef(sessionDir, runId, scope);
  const metaPath = join(runDir, "meta.json");
  let meta = "";
  if (existsSync(metaPath)) {
    meta = readFileSync(metaPath, "utf8").trim();
  }
  return [`run: ${runId}`, `dir: ${runDir}`, meta ? `meta:\n${meta}` : ""]
    .filter(Boolean)
    .join("\n");
}

export function nextJobId(runDir: string): string {
  const jobsDir = join(runDir, "jobs");
  const sessionsDir = join(runDir, "sessions");
  mkdirSync(jobsDir, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  let n = 1;
  while (true) {
    const id = `j${String(n).padStart(2, "0")}`;
    const jobClaim = join(jobsDir, id);
    const sessionFile = join(sessionsDir, `${id}.jsonl`);
    // Honor existing session files so we never collide on j01 forever.
    if (existsSync(sessionFile)) {
      n += 1;
      continue;
    }
    try {
      // Exclusive claim (no recursive) — parallel spawns must not share an id.
      // mkdir without recursive throws EEXIST if another caller already claimed.
      mkdirSync(jobClaim);
      return id;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EEXIST") {
        n += 1;
        continue;
      }
      throw err;
    }
  }
}
