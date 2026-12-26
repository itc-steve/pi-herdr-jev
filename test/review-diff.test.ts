import "./test-env.ts";
import { it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync, symlinkSync, statSync, linkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { createHerdState } from "../src/state.ts";
const reviewTest = process.platform === "win32" ? it.skip : it;
import { startReviewDiff, finishReviewDiff, invalidateReviewDiff, reviewDiffPointer } from "../src/herd/review-diff.ts";

function fixture(t: { after(fn: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), "review-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", root]);
  const state = createHerdState();
  t.after(() => { for (const window of state.reviewDiffs?.values() ?? []) if (window.artifactDir) rmSync(window.artifactDir, { recursive: true, force: true }); });
  const start = (owns = ["."], forbid: string[] = []) => startReviewDiff(state, "job", { cwd: root, owns, forbid });
  const finish = () => {
    finishReviewDiff(state, "job");
    const window = state.reviewDiffs!.get("job")!;
    if (window.artifactDir) t.after(() => rmSync(window.artifactDir!, { recursive: true, force: true }));
    return readFileSync(window.patchPath!, "utf8");
  };
  return { root, state, start, finish };
}

reviewTest("captures dirty working tree at start, additions, deletions and directories without changing index", t => {
  const { root, state, start, finish } = fixture(t);
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src/a"), "committed\n");
  writeFileSync(join(root, "src/deleted"), "delete me\n");
  execFileSync("git", ["-C", root, "add", "."]);
  const index = readFileSync(join(root, ".git/index"));
  const objects = readdirSync(join(root, ".git/objects"), { recursive: true });
  writeFileSync(join(root, "src/a"), "dirty baseline\n");
  start(["src"]);
  writeFileSync(join(root, "src/a"), "worker edit\n");
  writeFileSync(join(root, "src/new"), "new file\n");
  rmSync(join(root, "src/deleted"));
  const patch = finish();
  assert.match(patch, /-dirty baseline/);
  assert.doesNotMatch(patch, /committed/);
  assert.match(patch, /\+worker edit/);
  assert.match(patch, /\+new file/);
  assert.match(patch, /-delete me/);
  assert.deepEqual(readFileSync(join(root, ".git/index")), index);
  assert.deepEqual(readdirSync(join(root, ".git/objects"), { recursive: true }), objects);
  assert.match(reviewDiffPointer(state, "job"), /Local review patch: /);
  assert.doesNotMatch(reviewDiffPointer(state, "job"), /worker edit/);
  assert.equal(statSync(state.reviewDiffs!.get("job")!.artifactDir!).mode & 0o777, 0o700);
  assert.equal(statSync(state.reviewDiffs!.get("job")!.patchPath!).mode & 0o777, 0o600);
});

reviewTest("excludes forbidden, ignored, sensitive, symlink, outside and Git paths in both windows", t => {
  const { root, start, finish } = fixture(t);
  writeFileSync(join(root, ".gitignore"), "ignored\n");
  writeFileSync(join(root, "allowed"), "old\n");
  writeFileSync(join(root, "forbidden"), "forbid old\n");
  writeFileSync(join(root, "ignored"), "ignore old\n");
  writeFileSync(join(root, ".env"), "synthetic only\n");
  mkdirSync(join(root, "outside"));
  writeFileSync(join(root, "outside/value"), "outside old\n");
  symlinkSync(join(root, "outside"), join(root, "link"));
  start(["allowed", "forbidden", "ignored", ".env", "link/value", ".git/config", "../escape"], ["forbidden"]);
  for (const name of ["allowed", "forbidden", "ignored", ".env", "outside/value"]) writeFileSync(join(root, name), "changed\n");
  const patch = finish();
  assert.match(patch, /allowed/);
  for (const name of ["forbidden", "ignored", ".env", "outside", "link", ".git/config"]) assert.ok(!patch.includes(name), name);
});

reviewTest("skips private jobs; non-Git, binary, large, secret-marker and symlink replacements are explicit", t => {
  const { root, state, start, finish } = fixture(t);
  startReviewDiff(state, "private", { cwd: root, owns: ["."], private: true });
  assert.ok(!state.reviewDiffs?.has("private"));
  writeFileSync(join(root, "binary"), Buffer.from([0, 1]));
  writeFileSync(join(root, "large"), "x".repeat(300_000));
  writeFileSync(join(root, "marker"), "[PRIVATE:synthetic]\n");
  mkdirSync(join(root, "tree"));
  writeFileSync(join(root, "tree/a"), "must not appear as deleted\n");
  start();
  rmSync(join(root, "tree"), { recursive: true });
  symlinkSync(join(root, ".git"), join(root, "tree"));
  writeFileSync(join(root, "headers"), "Set-Cookie: sid=FixtureOnly\n");
  const patch = finish();
  assert.doesNotMatch(patch, /must not appear|synthetic|FixtureOnly/);
  assert.ok(state.reviewDiffs!.get("job")!.omitted.has("headers"));
  assert.match(reviewDiffPointer(state, "job"), /omitted/);
  rmSync(join(root, ".git"), { recursive: true });
  start();
  finishReviewDiff(state, "job");
  assert.match(reviewDiffPointer(state, "job"), /unavailable/);
});

reviewTest("a new time window does not reuse the preceding baseline or pointer", t => {
  const { root, state, start, finish } = fixture(t);
  writeFileSync(join(root, "a"), "first\n"); start();
  writeFileSync(join(root, "a"), "second\n"); finish();
  const oldPointer = reviewDiffPointer(state, "job");
  start();
  assert.equal(reviewDiffPointer(state, "job"), "");
  writeFileSync(join(root, "a"), "third\n");
  const patch = finish();
  assert.match(patch, /-second/); assert.match(patch, /\+third/); assert.doesNotMatch(patch, /first/);
  assert.notEqual(reviewDiffPointer(state, "job"), oldPointer);
  const directory = state.reviewDiffs!.get("job")!.artifactDir!;
  assert.deepEqual(readdirSync(directory), ["changes.patch"]);
  finishReviewDiff(state, "job");
  assert.equal(readFileSync(state.reviewDiffs!.get("job")!.patchPath!, "utf8"), patch);
});

reviewTest("limits discard the whole window; tiny snapshots retain only their actual bounded bytes", t => {
  const { root, state, start } = fixture(t);
  for (let i = 0; i < 10; i++) writeFileSync(join(root, `tiny-${i}`), "a");
  start();
  assert.equal([...state.reviewDiffs!.get("job")!.baseline!.values()].reduce((sum, bytes) => sum + bytes.buffer.byteLength, 0), 20);
  for (let i = 0; i < 1001; i++) writeFileSync(join(root, `extra-${i}`), "x");
  finishReviewDiff(state, "job");
  assert.match(reviewDiffPointer(state, "job"), /unavailable/);
  assert.equal(state.reviewDiffs!.get("job")!.patchPath, undefined);
  assert.equal(state.reviewDiffs!.get("job")!.baseline, undefined);
});

reviewTest("honors configured excludes and does not capture run storage or reserved artifacts", t => {
  const { root, state } = fixture(t);
  mkdirSync(join(root, "runs"));
  mkdirSync(join(root, "pi-herd-review-synthetic"));
  writeFileSync(join(root, "runs/report"), "report before\n");
  writeFileSync(join(root, "pi-herd-review-synthetic/changes.patch"), "prior patch\n");
  writeFileSync(join(root, "excludes"), "excluded\n");
  execFileSync("git", ["-C", root, "config", "core.excludesFile", join(root, "excludes")]);
  writeFileSync(join(root, "excluded"), "ignored before\n");
  execFileSync("git", ["-C", root, "add", "-f", "excluded"]);
  startReviewDiff(state, "job", { cwd: root, owns: ["."], excludePaths: [join(root, "runs")] });
  writeFileSync(join(root, "runs/report"), "report after\n");
  writeFileSync(join(root, "pi-herd-review-synthetic/changes.patch"), "prior patch after\n");
  writeFileSync(join(root, "excluded"), "ignored after\n");
  finishReviewDiff(state, "job");
  const window = state.reviewDiffs!.get("job")!;
  assert.equal(readFileSync(window.patchPath!, "utf8"), "");
  assert.match(reviewDiffPointer(state, "job"), /[1-9]\d* omitted/);
});

reviewTest("pins canonical forbids and suppresses both sides when a file becomes sensitive", t => {
  const { root, state, finish } = fixture(t);
  writeFileSync(join(root, "blocked"), "blocked before\n");
  writeFileSync(join(root, "later"), "later before\n");
  writeFileSync(join(root, "ordinary"), "safe before\n");
  symlinkSync(join(root, "blocked"), join(root, "alias"));
  startReviewDiff(state, "job", { cwd: root, owns: ["."], forbid: ["alias"] });
  rmSync(join(root, "alias"));
  symlinkSync(join(root, "later"), join(root, "alias"));
  writeFileSync(join(root, "blocked"), "blocked after\n");
  writeFileSync(join(root, "later"), "later after\n");
  writeFileSync(join(root, "ordinary"), "[PRIVATE:synthetic]\n");
  assert.equal(finish(), "");
});

reviewTest("honors an explicitly configured global excludes file", t => {
  const { root, state, start, finish } = fixture(t);
  const global = join(root, "global-config");
  const excludes = join(root, "exclude-policy");
  writeFileSync(excludes, "ignored\n");
  execFileSync("git", ["config", "--file", global, "core.excludesFile", excludes]);
  writeFileSync(join(root, "ignored"), "before\n");
  const previous = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = global;
  try {
    start(["ignored"]);
    writeFileSync(join(root, "ignored"), "after\n");
    assert.equal(finish(), "");
    assert.match(reviewDiffPointer(state, "job"), /1 omitted/);
  } finally {
    if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previous;
  }
});

reviewTest("denies separate Git admin storage by actual location", t => {
  const { root, state, start, finish } = fixture(t);
  rmSync(join(root, ".git"), { recursive: true });
  execFileSync("git", ["init", "-q", "--separate-git-dir", join(root, "admin"), root]);
  writeFileSync(join(root, "admin/synthetic"), "admin before\n");
  start();
  assert.ok(!state.reviewDiffs!.get("job")!.baseline!.has("admin/synthetic"));
  writeFileSync(join(root, "admin/synthetic"), "admin after\n");
  assert.equal(finish(), "");
});

reviewTest("discovers distinct linked-worktree and common Git admin directories", t => {
  const { root, state } = fixture(t);
  writeFileSync(join(root, "a"), "synthetic\n");
  execFileSync("git", ["-C", root, "add", "a"]);
  execFileSync("git", ["-C", root, "-c", "user.name=Synthetic", "-c", "user.email=synthetic@example.invalid", "commit", "-qm", "synthetic"]);
  const linked = join(root, "linked");
  execFileSync("git", ["-C", root, "worktree", "add", "-q", "-b", "synthetic", linked]);
  startReviewDiff(state, "job", { cwd: linked, owns: ["."] });
  const window = state.reviewDiffs!.get("job")!;
  assert.equal(window.unavailable, undefined);
  assert.ok(window.deniedPaths!.includes(join(root, ".git")));
  assert.ok(window.deniedPaths!.includes(join(root, ".git/worktrees/linked")));
});

for (const home of [false, true]) reviewTest(`normalizes ${home ? "home-based" : "relative"} session storage independently of worker cwd`, t => {
  const { root, state, finish } = fixture(t);
  const storage = join(root, "sessions");
  mkdirSync(join(storage, "runs/other-run"), { recursive: true });
  writeFileSync(join(storage, "runs/other-run/report"), "synthetic before\n");
  writeFileSync(join(root, "allowed"), "allowed before\n");
  const previous = process.env.HOME;
  if (home) process.env.HOME = root;
  try {
    startReviewDiff(state, "job", { cwd: root, owns: ["."], sessionDir: home ? "~/sessions" : relative(process.cwd(), storage) });
    assert.ok(!state.reviewDiffs!.get("job")!.baseline!.has("sessions/runs/other-run/report"));
    writeFileSync(join(storage, "runs/other-run/report"), "synthetic after\n");
    writeFileSync(join(root, "allowed"), "allowed after\n");
    const patch = finish();
    assert.match(patch, /allowed after/);
    assert.doesNotMatch(patch, /synthetic|other-run/);
  } finally {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
  }
});

reviewTest("fresh baselines keep all previously pinned forbid targets", t => {
  const { root, state, finish } = fixture(t);
  for (const name of ["first", "second", "allowed"]) writeFileSync(join(root, name), "before\n");
  symlinkSync(join(root, "first"), join(root, "alias"));
  const options = { cwd: root, owns: ["."], forbid: ["alias"] };
  startReviewDiff(state, "job", options);
  finish();
  rmSync(join(root, "alias"));
  symlinkSync(join(root, "second"), join(root, "alias"));
  invalidateReviewDiff(state, "job");
  assert.equal(reviewDiffPointer(state, "job"), "");
  assert.equal(state.reviewDiffs!.get("job")!.baseline, undefined);
  startReviewDiff(state, "job", options);
  assert.ok(!state.reviewDiffs!.get("job")!.baseline!.has("first"));
  for (const name of ["first", "second", "allowed"]) writeFileSync(join(root, name), "after\n");
  const patch = finish();
  assert.match(patch, /allowed/);
  assert.doesNotMatch(patch, /first|second/);
});

reviewTest("pins forbidden targets even when the initial content baseline is unavailable", t => {
  const { root, state, finish } = fixture(t);
  writeFileSync(join(root, "first"), "synthetic before\n");
  writeFileSync(join(root, "second"), "synthetic before\n");
  symlinkSync(join(root, "first"), join(root, "alias"));
  const options = { cwd: root, owns: ["."], forbid: ["alias"] };
  const previous = process.env.GIT_CONFIG_COUNT;
  process.env.GIT_CONFIG_COUNT = "0";
  try {
    startReviewDiff(state, "job", options);
    assert.equal(state.reviewDiffs!.get("job")!.unavailable, true);
  } finally {
    if (previous === undefined) delete process.env.GIT_CONFIG_COUNT;
    else process.env.GIT_CONFIG_COUNT = previous;
  }
  rmSync(join(root, "alias"));
  symlinkSync(join(root, "second"), join(root, "alias"));
  invalidateReviewDiff(state, "job");
  startReviewDiff(state, "job", options);
  assert.ok(!state.reviewDiffs!.get("job")!.baseline!.has("first"));
  writeFileSync(join(root, "first"), "synthetic after\n");
  assert.equal(finish(), "");
});

reviewTest("rejects multiply linked files on either endpoint", t => {
  const { root, state, start, finish } = fixture(t);
  writeFileSync(join(root, "blocked"), "synthetic before\n");
  linkSync(join(root, "blocked"), join(root, "alias"));
  writeFileSync(join(root, "later"), "later before\n");
  start(["alias", "later"]);
  assert.ok(!state.reviewDiffs!.get("job")!.baseline!.has("alias"));
  linkSync(join(root, "later"), join(root, "other-name"));
  writeFileSync(join(root, "alias"), "synthetic after\n");
  writeFileSync(join(root, "later"), "later after\n");
  assert.equal(finish(), "");
});

reviewTest("retains ignored child and subtree coverage when ignore rules change", t => {
  const { root, state, start, finish } = fixture(t);
  mkdirSync(join(root, "tree"));
  writeFileSync(join(root, ".gitignore"), "ignored\ntree/\n");
  writeFileSync(join(root, "ignored"), "ignored before\n");
  writeFileSync(join(root, "tree/a"), "tree before\n");
  start();
  writeFileSync(join(root, ".gitignore"), "");
  writeFileSync(join(root, "ignored"), "ignored after\n");
  writeFileSync(join(root, "tree/a"), "tree after\n");
  writeFileSync(join(root, "tree/new"), "new child\n");
  const patch = finish();
  assert.doesNotMatch(patch, /ignored after|tree after|new child/);
  assert.ok(state.reviewDiffs!.get("job")!.omitted.has("ignored"));
});

reviewTest("newly ignored subtrees suppress the previously captured side too", t => {
  const { root, start, finish } = fixture(t);
  mkdirSync(join(root, "tree"));
  writeFileSync(join(root, ".gitignore"), "");
  writeFileSync(join(root, "tree/a"), "synthetic before\n");
  start();
  writeFileSync(join(root, ".gitignore"), "tree/\n");
  writeFileSync(join(root, "tree/a"), "synthetic after\n");
  assert.doesNotMatch(finish(), /synthetic before|synthetic after/);
});

reviewTest("fails closed under inherited command-scope Git config", t => {
  const { root, state, start } = fixture(t);
  writeFileSync(join(root, "a"), "synthetic\n");
  const keys = ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0", "GIT_CONFIG_PARAMETERS"];
  const previous = keys.map(key => process.env[key]);
  writeFileSync(join(root, "ignore-policy"), "a\n");
  process.env.GIT_CONFIG_COUNT = "1";
  process.env.GIT_CONFIG_KEY_0 = "core.excludesFile";
  process.env.GIT_CONFIG_VALUE_0 = join(root, "ignore-policy");
  try {
    start();
    assert.equal(state.reviewDiffs!.get("job")!.unavailable, true);
    finishReviewDiff(state, "job");
    assert.match(reviewDiffPointer(state, "job"), /unavailable/);
    delete process.env.GIT_CONFIG_COUNT;
    delete process.env.GIT_CONFIG_KEY_0;
    delete process.env.GIT_CONFIG_VALUE_0;
    process.env.GIT_CONFIG_PARAMETERS = `'core.excludesFile=${join(root, "ignore-policy")}'`;
    start();
    assert.equal(state.reviewDiffs!.get("job")!.unavailable, true);
  } finally {
    keys.forEach((key, i) => {
      if (previous[i] === undefined) delete process.env[key];
      else process.env[key] = previous[i];
    });
  }
});

reviewTest("fails closed when ignored coverage exceeds the path bound", t => {
  const { root, state, start } = fixture(t);
  writeFileSync(join(root, ".gitignore"), "*.ignored\n");
  for (let i = 0; i < 1001; i++) writeFileSync(join(root, `${i}.ignored`), "synthetic\n");
  start();
  assert.equal(state.reviewDiffs!.get("job")!.unavailable, true);
  finishReviewDiff(state, "job");
  assert.equal(state.reviewDiffs!.get("job")!.patchPath, undefined);
});

it("Windows fails closed before capture rather than assuming POSIX modes implement ACL protection", { skip: process.platform !== "win32" }, () => {
  const state = createHerdState();
  startReviewDiff(state, "job", { cwd: process.cwd(), owns: ["."] });
  finishReviewDiff(state, "job");
  assert.match(reviewDiffPointer(state, "job"), /Windows ACL/);
  assert.equal(state.reviewDiffs!.get("job")!.artifactDir, undefined);
});
