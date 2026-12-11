/** Local-only working-tree windows: never return file/patch contents to tools or journals. */
import { spawnSync } from "node:child_process";
import { constants, closeSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { hasPrivateMarker, isPrivateKeyPath, isSshConfigPath, redactForCloud } from "../private.ts";
import type { HerdState } from "../state.ts";
import { runsRoot } from "../runs.ts";

const MAX_FILE = 256 * 1024;
const MAX_TOTAL = 8 * 1024 * 1024;
const MAX_FILES = 1000;
const MAX_PATCH = 20 * 1024 * 1024;
type Options = { cwd: string; owns: string[]; forbid?: string[]; private?: boolean; outputPath?: string; excludePaths?: string[]; sessionDir?: string };
export type ReviewDiff = {
  options: Options;
  baseline?: Map<string, Buffer>;
  omitted: Set<string>;
  deniedPaths?: string[];
  artifactDir?: string;
  patchPath?: string;
  unavailable?: boolean;
  unsupportedPlatform?: boolean;
  finished?: boolean;
};

function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

function git(cwd: string, args: string[], input?: string) {
  // Stripping command-scope overrides could silently weaken the caller's ignore policy.
  if (Object.keys(process.env).some(key => /^(?:GIT_CONFIG|GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_\d+|GIT_CONFIG_VALUE_\d+)$/.test(key))) throw new Error("unsupported Git config overrides");
  // Ignore inherited repository overrides and avoid optional index locks or fsmonitor hooks.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_") || ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM"].includes(key)));
  return spawnSync("git", ["-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", ...args], {
    cwd, input, encoding: "utf8", timeout: 10_000, maxBuffer: MAX_PATCH,
    env: { ...env, GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
    windowsHide: true,
  });
}

/** Reject symlinks in every existing ancestor, not only the leaf. Missing is a deletion. */
function inspect(path: string): "file" | "directory" | "missing" | "unsupported" {
  let cursor = resolve(path);
  const parts: string[] = [];
  while (dirname(cursor) !== cursor) { parts.push(cursor); cursor = dirname(cursor); }
  for (const part of parts.reverse()) {
    const stat = lstatSync(part, { throwIfNoEntry: false });
    if (!stat) return "missing";
    if (stat.isSymbolicLink()) return "unsupported";
    if (part !== resolve(path) && !stat.isDirectory()) return "unsupported";
    if (part === resolve(path) && stat.isDirectory()) return "directory";
    if (part === resolve(path) && (!stat.isFile() || stat.nlink !== 1)) return "unsupported";
  }
  return "file";
}

function canonical(path: string): string {
  let ancestor = path;
  for (;;) {
    try { return resolve(realpathSync(ancestor), relative(ancestor, path)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(ancestor) === ancestor) throw error;
      ancestor = dirname(ancestor);
    }
  }
}

function sensitive(path: string): boolean {
  return path.split(/[\\/]/).some(part => /^\.git$/i.test(part) || /^pi-herd-review-/.test(part) || /^\.env(?:\.|$)/i.test(part) || /^(?:credentials|secrets?)(?:\.|$)/i.test(part))
    || isPrivateKeyPath(path) || isSshConfigPath(path) || /\.(?:pem|p12|pfx|key|kdbx)$/i.test(path)
    || redactForCloud(path).count > 0 || hasPrivateMarker(path);
}

function snapshot(window: ReviewDiff): Map<string, Buffer> {
  const { cwd, owns, forbid = [], outputPath, excludePaths = [], sessionDir } = window.options;
  // Pin policy roots even when Git or resource checks later make this baseline unavailable.
  const denied = [...window.deniedPaths ?? [], ...[...forbid, ...excludePaths, ...(sessionDir !== undefined ? [dirname(runsRoot(sessionDir))] : []), ...(outputPath ? [outputPath] : [])].flatMap(path => {
    const full = resolve(cwd, path);
    return [full, canonical(full)];
  })];
  window.deniedPaths = [...new Set(denied)];
  if (window.deniedPaths.length > MAX_FILES) throw new Error("denial limit");
  // A symlinked cwd or ancestor is unsupported even if it resolves back into the project.
  if (inspect(join(cwd, "__herd_review_missing_probe__")) === "unsupported" || realpathSync(cwd) !== resolve(cwd)) throw new Error("unsupported root");
  const repo = git(cwd, ["rev-parse", "--show-toplevel"]);
  if (repo.status !== 0 || repo.error) throw new Error("not a Git working tree");
  const root = resolve(repo.stdout.trim());
  if (!within(root, cwd) || sensitive(relative(root, cwd))) throw new Error("unsupported root");
  if (owns.length > MAX_FILES) throw new Error("ownership limit");
  const owned = owns.map(path => resolve(cwd, path)).filter(path => within(cwd, path));
  if (!owned.length) throw new Error("unsupported ownership");
  const safeOwned = owned.filter(path => {
    if (sensitive(relative(cwd, path)) || inspect(path) === "unsupported") {
      window.omitted.add(relative(cwd, path)); return false;
    }
    return true;
  });
  const specs = safeOwned.map(path => `:(literal)${relative(cwd, path) || "."}`);
  const listing = specs.length ? git(cwd, ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", ...specs]) : { status: 0, error: undefined, stdout: "" };
  if (listing.status !== 0 || listing.error || listing.stdout.includes("\uFFFD") || Buffer.byteLength(listing.stdout) > 2 * 1024 * 1024) throw new Error("listing limit");
  const admin = ["--git-dir", "--git-common-dir"].map(option => {
    const result = git(cwd, ["rev-parse", "--path-format=absolute", option]);
    const path = result.stdout.trim();
    if (result.error || result.status !== 0 || !isAbsolute(path) || !lstatSync(path).isDirectory()) throw new Error("unsupported Git storage");
    return path;
  });
  denied.push(...admin.flatMap(path => [path, canonical(path)]));
  window.deniedPaths = [...new Set(denied)];
  if (window.deniedPaths.length > MAX_FILES) throw new Error("denial limit");
  // Record ignored children/subtrees before Git filters them from the content listing.
  const ignoredListing = specs.length ? git(cwd, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z", "--", ...specs]) : { status: 0, error: undefined, stdout: "" };
  if (ignoredListing.error || ignoredListing.status !== 0 || ignoredListing.stdout.includes("\uFFFD") || Buffer.byteLength(ignoredListing.stdout) > 2 * 1024 * 1024) throw new Error("ignore listing limit");
  for (const path of ignoredListing.stdout.split("\0").filter(Boolean)) window.omitted.add(path);
  if (window.omitted.size > MAX_FILES) throw new Error("omission limit");
  const paths = new Set([...listing.stdout.split("\0").filter(Boolean), ...window.baseline?.keys() ?? []]);
  if (paths.size > MAX_FILES) throw new Error("file limit");
  const candidates = [...paths].filter(path => {
    const full = resolve(cwd, path);
    if (!within(cwd, full) || !owned.some(lane => within(lane, full))) return false;
    if (denied.some(lane => within(lane, full))) { window.omitted.add(path); return false; }
    if (sensitive(path) || inspect(full) === "unsupported") { window.omitted.add(path); return false; }
    return true;
  });
  if (candidates.length > MAX_FILES) throw new Error("file limit");
  // --no-index also excludes ignored tracked files: explicit ownership does not override ignores.
  const ignored = git(cwd, ["check-ignore", "--no-index", "-z", "--stdin"], [...candidates, ...safeOwned.map(path => relative(cwd, path) || ".")].map(path => path + "\0").join(""));
  if (ignored.error || (ignored.status !== 0 && ignored.status !== 1)) throw new Error("ignore check failed");
  const ignoredPaths = new Set(ignored.stdout.split("\0").filter(Boolean));
  for (const path of ignoredPaths) window.omitted.add(path);
  if (window.omitted.size > MAX_FILES) throw new Error("omission limit");
  const files = new Map<string, Buffer>();
  let total = 0;
  for (const path of candidates) {
    if ([...window.omitted].some(omitted => within(resolve(cwd, omitted), resolve(cwd, path)))) continue;
    const full = resolve(cwd, path);
    if (sensitive(path) || ignoredPaths.has(path)) { window.omitted.add(path); continue; }
    try {
      const kind = inspect(full);
      if (kind === "missing") continue;
      if (kind !== "file") { window.omitted.add(path); continue; }
      const stat = lstatSync(full);
      if (stat.nlink !== 1 || stat.size > MAX_FILE) { window.omitted.add(path); continue; }
      total += stat.size;
      if (total > MAX_TOTAL) throw new Error("byte limit");
      const fd = openSync(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      let bytes: Buffer;
      try {
        const opened = fstatSync(fd);
        // Detect replacement between validation and open before reading any content.
        if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== stat.ino || opened.dev !== stat.dev || opened.size !== stat.size || opened.mtimeMs !== stat.mtimeMs || opened.size > MAX_FILE || inspect(full) !== "file") {
          window.omitted.add(path); continue;
        }
        if (process.platform === "linux" && realpathSync(`/proc/self/fd/${fd}`) !== full) {
          window.omitted.add(path); continue;
        }
        bytes = Buffer.alloc(opened.size + 1);
        let length = 0;
        while (length < bytes.length) {
          const count = readSync(fd, bytes, length, bytes.length - length, length);
          if (!count) break;
          length += count;
        }
        const final = fstatSync(fd);
        if (final.nlink !== 1 || length !== opened.size || final.size !== opened.size || final.mtimeMs !== opened.mtimeMs || final.ctimeMs !== opened.ctimeMs) {
          window.omitted.add(path); continue;
        }
        bytes = bytes.subarray(0, length);
      } finally { closeSync(fd); }
      const text = bytes.toString("utf8");
      if (bytes.length > MAX_FILE || bytes.includes(0) || !Buffer.from(text).equals(bytes) || hasPrivateMarker(text) || redactForCloud(text).count > 0) {
        window.omitted.add(path); continue;
      }
      files.set(path, bytes);
    } catch (error) {
      if (error instanceof Error && error.message === "byte limit") throw error;
      window.omitted.add(path);
    }
  }
  return files;
}

/** Forget content/pointers on continuation, but keep the worker's immutable exclusion history. */
export function invalidateReviewDiff(state: HerdState, jobId: string): void {
  const window = state.reviewDiffs?.get(jobId);
  if (!window) return;
  window.baseline = undefined;
  window.patchPath = undefined;
  window.finished = false;
  window.unavailable = true;
}

export function startReviewDiff(state: HerdState, jobId: string, options: Options): void {
  if (options.private || options.owns.length === 0) { state.reviewDiffs?.delete(jobId); return; }
  const window: ReviewDiff = { options, omitted: new Set(), deniedPaths: state.reviewDiffs?.get(jobId)?.deniedPaths };
  (state.reviewDiffs ??= new Map()).set(jobId, window);
  if (process.platform === "win32") { window.unavailable = true; window.unsupportedPlatform = true; return; }
  try { window.baseline = snapshot(window); }
  catch { window.unavailable = true; }
}

export function finishReviewDiff(state: HerdState, jobId: string): void {
  const window = state.reviewDiffs?.get(jobId);
  if (!window || window.finished) return;
  window.finished = true;
  if (window.unavailable || !window.baseline) return;
  try {
    const after = snapshot(window);
    const dir = mkdtempSync(join(tmpdir(), "pi-herd-review-"));
    window.artifactDir = dir;
    mkdirSync(join(dir, "before"), { mode: 0o700 });
    mkdirSync(join(dir, "after"), { mode: 0o700 });
    for (const [side, files] of [["before", window.baseline], ["after", after]] as const) {
      for (const [path, bytes] of files) {
        if ([...window.omitted].some(omitted => within(resolve(window.options.cwd, omitted), resolve(window.options.cwd, path)))) continue;
        const target = join(dir, side, path);
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        writeFileSync(target, bytes, { mode: 0o600, flag: "wx" });
      }
    }
    const result = git(dir, ["diff", "--no-index", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", "--", "before", "after"]);
    if (result.error || (result.status !== 0 && result.status !== 1)) throw new Error("diff failed");
    const patchPath = join(dir, "changes.patch");
    writeFileSync(patchPath, result.stdout, { mode: 0o600, flag: "wx" });
    window.patchPath = patchPath;
  } catch { window.unavailable = true; }
  finally {
    window.baseline = undefined;
    if (window.artifactDir) {
      for (const side of ["before", "after"]) {
        try { rmSync(join(window.artifactDir, side), { recursive: true, force: true }); } catch { window.unavailable = true; }
      }
    }
  }
}

export function reviewDiffPointer(state: HerdState, jobId: string): string {
  const window = state.reviewDiffs?.get(jobId);
  if (!window?.finished) return "";
  if (window.unsupportedPlatform) return "Local review patch unavailable (Windows ACL protection is not implemented).";
  if (window.unavailable || !window.patchPath) return "Local review patch unavailable (unsupported input, Git/storage failure, or resource limit).";
  return `Local review patch: ${window.patchPath} (human-only; do not read into model context; content-only time window, not authorship; ${window.omitted.size} omitted forbidden/internal/binary/large/symlink/hardlink/ignored/sensitive/unreadable paths; retained until manual or OS temp cleanup).`;
}
