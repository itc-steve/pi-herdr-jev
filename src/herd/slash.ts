import type { HerdActionParams } from "./actions.ts";

export const HERD_SLASH_HELP = `herd — public and private workers, queued tasks

  /herd help
  /herd status
  /herd abort [jobId=…] [all=true] [timeoutMs=…]

All other herd operations use the herd tool action:
spawn, run, accept, steer, peers, message, messages, wait, collect, reset, close, journal, models.`;

export class HerdSlashHelpError extends Error {}

export function parseHerdSlashArgs(args: string): HerdActionParams {
  const raw = args.trim();
  if (!raw || raw === "help" || raw === "-h" || raw === "--help") {
    throw new HerdSlashHelpError("help");
  }

  const tokens = tokenize(raw);
  const head = tokens.shift()?.toLowerCase();
  if (!head) throw new HerdSlashHelpError("help");

  if (head === "status") return { action: "status" };

  if (head === "abort") {
    return { ...parseKv(tokens), action: "abort" };
  }

  throw new Error(`Unknown /herd subcommand '${head}'. Try /herd help`);
}

function tokenize(input: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

function parseKv(tokens: string[]): Record<string, string | boolean | number> {
  const out: Record<string, string | boolean | number> = {};
  for (const tok of tokens) {
    const eq = tok.indexOf("=");
    if (eq <= 0) continue;
    const key = tok.slice(0, eq);
    const val = tok.slice(eq + 1);
    if (key === "timeoutMs") {
      const value = Number(val);
      if (!Number.isSafeInteger(value) || value < 1) throw new Error("timeoutMs must be a positive integer");
      out[key] = value;
    }
    else if (key === "all") {
      if (val !== "true" && val !== "false") throw new Error("all must be true or false");
      out[key] = val === "true";
    }
    else out[key] = val;
  }
  return out;
}

/** Pi SelectList requires AutocompleteItem objects — bare strings crash visibleWidth. */
export type HerdSlashCompletion = {
  value: string;
  label: string;
  description?: string;
};

/**
 * Argument completions for `/herd …`.
 * Must return `{ value, label }[]` or null — never string[].
 */
export function getHerdSlashCompletions(
  prefix: string,
): HerdSlashCompletion[] | null {
  const p = prefix.trim().toLowerCase();
  if (!p) {
    return [
      { value: "help", label: "help", description: "Show usage" },
      { value: "status", label: "status", description: "Active monitors / locks" },
      { value: "abort", label: "abort", description: "Cancel job(s)" },
    ];
  }
  if (/[\s]/.test(prefix)) return null;
  const filtered = ["help", "status", "abort"].filter((sub) => sub.startsWith(p));
  return filtered.length > 0 ? filtered.map((value) => ({ value, label: value })) : null;
}
