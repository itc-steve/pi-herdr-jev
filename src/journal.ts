import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { JournalEntry } from "./types.ts";

export function journalPath(runDir: string): string {
  return join(runDir, "journal.jsonl");
}

export function readJournal(runDir: string): JournalEntry[] {
  const path = journalPath(runDir);
  if (!existsSync(path)) return [];
  const text = readFileSync(path, "utf8");
  const out: JournalEntry[] = [];
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try {
      const entry: unknown = JSON.parse(t);
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const e = entry as Record<string, unknown>;
      if (!Number.isInteger(e.idx) || (e.idx as number) < 0 ||
          typeof e.jobId !== "string" || !e.jobId.trim() ||
          typeof e.model !== "string" || typeof e.thinking !== "string" ||
          (e.role !== "do" && e.role !== "think") || typeof e.taskPreview !== "string" ||
          !["ok", "error", "aborted", "accepted", "resumed"].includes(e.status as string) ||
          typeof e.finishedAt !== "string" || !e.finishedAt.trim()) continue;
      out.push(entry as JournalEntry);
    } catch {
      // skip corrupt lines
    }
  }
  return out;
}

export function appendJournal(runDir: string, entry: Omit<JournalEntry, "idx">): JournalEntry {
  const existing = readJournal(runDir);
  const full: JournalEntry = { ...entry, idx: existing.length };
  // Separate the event from any interrupted prior write without rewriting history.
  appendFileSync(journalPath(runDir), `\n${JSON.stringify(full)}\n`);
  return full;
}

/** Completion evidence only, not permission to skip a goal or release dependencies. */
export function completedJobIds(runDir: string): string[] {
  return readJournal(runDir)
    .filter((e) => e.status === "ok")
    .map((e) => e.jobId);
}

/** Late completion preserves acceptance; explicit continuation revokes it. */
export function acceptedJobIds(runDir: string): string[] {
  const accepted = new Set<string>();
  for (const entry of readJournal(runDir)) {
    if (entry.status === "accepted") accepted.add(entry.jobId);
    else if (entry.status === "resumed") accepted.delete(entry.jobId);
  }
  return [...accepted];
}
