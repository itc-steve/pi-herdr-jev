import "./test-env.ts";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findCompetingPackages } from "../src/conflict.ts";
import { COMPETING_PACKAGE_NAMES, isCompetingPackageName } from "../src/config.ts";

describe("conflict scan", () => {
  it("knows competing package basenames (anonymized, basename-matched)", () => {
    assert.deepEqual(COMPETING_PACKAGE_NAMES, ["pi-herdr", "pi-ask-complete", "pi-custom-herdr"]);
    assert.ok(isCompetingPackageName("@sample-scope/pi-herdr"));
    assert.ok(isCompetingPackageName("@other-scope/pi-ask-complete"));
    assert.ok(isCompetingPackageName("pi-custom-herdr"));
    assert.ok(!isCompetingPackageName("pi-herdr-jev"));
    assert.ok(!isCompetingPackageName("@sample-scope/pi-herdr-jev"));
    assert.ok(!isCompetingPackageName("@sample-scope/other"));
  });

  it("reads conflicts from the active profile, not another profile", t => {
    const profile = mkdtempSync(join(tmpdir(), "herd-profile-"));
    t.after(() => { delete process.env.PI_CODING_AGENT_DIR; rmSync(profile, { recursive: true, force: true }); });
    writeFileSync(join(profile, "settings.json"), JSON.stringify({ packages: ["npm:@sample-scope/pi-herdr"] }));
    process.env.PI_CODING_AGENT_DIR = profile;
    assert.equal(findCompetingPackages(profile).length, 1);
    delete process.env.PI_CODING_AGENT_DIR;
    assert.deepEqual(findCompetingPackages(profile), []);
  });

  it("detects competitor in project settings", () => {
    const cwd = mkdtempSync(join(tmpdir(), "herd-conf-"));
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    const settings = join(cwd, ".pi", "settings.json");
    writeFileSync(
      settings,
      JSON.stringify({
        packages: ["npm:@sample-scope/pi-herdr"],
      }),
    );
    const hits = findCompetingPackages(cwd, [settings]);
    assert.ok(hits.length >= 1);
  });

  it("recognizes original npm/local manifests, not own name or disabled installs/arbitrary strings", () => {
    const cwd = mkdtempSync(join(tmpdir(), "jev-conf-"));
    const original = join(cwd, "original"); mkdirSync(original);
    writeFileSync(join(original, "package.json"), JSON.stringify({ name: "@sample-scope/pi-herdr" }));
    writeFileSync(join(original, "index.ts"), "");
    const settings = join(cwd, "settings.json");
    const scan = (data: unknown) => { writeFileSync(settings, JSON.stringify(data)); return findCompetingPackages(cwd, [settings]); };
    assert.equal(scan({ packages: ["npm:@sample-scope/pi-herdr-jev", { source: "npm:@sample-scope/pi-herdr", extensions: [], skills: [] }], notes: "npm:@sample-scope/pi-herdr" }).length, 0);
    assert.equal(scan({ packages: [{ source: "npm:@sample-scope/pi-herdr", extensions: [] }] }).length, 1);
    assert.equal(scan({ packages: [{ source: "npm:@sample-scope/pi-herdr", skills: [] }] }).length, 1);
    assert.equal(scan({ packages: ["npm:@sample-scope/pi-herdr@2.0.2"] }).length, 1);
    assert.equal(scan({ packages: ["npm:@sample-scope/pi-ask-complete"] }).length, 1);
    assert.equal(scan({ packages: ["./original"] }).length, 1);
    assert.equal(scan({ extensions: ["./original/index.ts"] }).length, 1);
    assert.equal(scan({ extensions: ["+./original/index.ts"] }).length, 1);
    const project = join(cwd, "project.json");
    writeFileSync(settings, JSON.stringify({ packages: ["npm:@sample-scope/pi-herdr@2.0.2"] }));
    writeFileSync(project, JSON.stringify({ packages: [{ source: "npm:@sample-scope/pi-herdr", extensions: [] }] }));
    assert.equal(findCompetingPackages(cwd, [settings, project]).length, 1);
    writeFileSync(project, JSON.stringify({ packages: [{ source: "npm:@sample-scope/pi-herdr", extensions: [], skills: [] }] }));
    assert.deepEqual(findCompetingPackages(cwd, [settings, project]), []);
  });

  it("matches any scope of a competing basename, without substring false positives", () => {
    const cwd = mkdtempSync(join(tmpdir(), "jev-conf-scope-"));
    const settings = join(cwd, "settings.json");
    const scan = (data: unknown) => { writeFileSync(settings, JSON.stringify(data)); return findCompetingPackages(cwd, [settings]); };
    assert.equal(scan({ packages: ["npm:@other-scope/pi-herdr"] }).length, 1);
    assert.equal(scan({ packages: ["npm:pi-custom-herdr"] }).length, 1);
    assert.equal(scan({ packages: ["npm:@sample-scope/pi-herdr-jev"] }).length, 0);
  });

  it("blocked fork registers no tools or active-routing guidance", async t => {
    const home = mkdtempSync(join(tmpdir(), "jev-blocked-"));
    const previous = process.env[process.platform === "win32" ? "USERPROFILE" : "HOME"];
    process.env[process.platform === "win32" ? "USERPROFILE" : "HOME"] = home;
    t.after(() => { if (previous === undefined) delete process.env[process.platform === "win32" ? "USERPROFILE" : "HOME"]; else process.env[process.platform === "win32" ? "USERPROFILE" : "HOME"] = previous; rmSync(home, { recursive: true, force: true }); });
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(join(home, ".pi", "agent", "settings.json"), JSON.stringify({ packages: ["npm:@sample-scope/pi-herdr"] }));
    const { default: register } = await import("../index.ts");
    const commands: any[] = [];
    t.mock.method(console, "error", () => {});
    register({ on: () => {}, registerCommand: (...args: unknown[]) => commands.push(args), registerTool: () => assert.fail("Blocked fork must not register tools") } as any);
    assert.equal(commands.length, 1);
    assert.match(commands[0][1].description, /BLOCKED/);
  });

  it("ignores clean settings", () => {
    const cwd = mkdtempSync(join(tmpdir(), "herd-conf-"));
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    const settings = join(cwd, ".pi", "settings.json");
    writeFileSync(
      settings,
      JSON.stringify({ packages: ["./pi-herdr"] }),
    );
    const hits = findCompetingPackages(cwd, [settings]);
    assert.equal(hits.length, 0);
  });
});
