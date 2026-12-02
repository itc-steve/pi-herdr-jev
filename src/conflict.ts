import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import { COMPETING_PACKAGE_NAMES, isCompetingPackageName } from "./config.ts";

export class CompetingPackageError extends Error {}

function settingsPaths(cwd = process.cwd()): string[] {
  return [resolve(getAgentDir(), "settings.json"), join(cwd, CONFIG_DIR_NAME, "settings.json")];
}

/** Only package identity/provenance is inspected, never arbitrary settings strings. */
function packageName(source: string, base: string): string | undefined {
  if (source.startsWith("npm:")) return source.slice(4).match(/^(@[^/]+\/[^@/]+|[^@/]+)/)?.[0];
  if (/^(git:|https?:)/.test(source)) {
    const repo = source.replace(/^(git:|https?:\/\/)/, "").replace(/\.git(?=@|$)/, "").split("@")[0]!;
    return COMPETING_PACKAGE_NAMES.find(name => repo.endsWith(`/${name}`));
  }
  if (source.startsWith("builtin:") || /^[-!]/.test(source)) return undefined;
  source = source.replace(/^\+/, "");
  let path = resolve(base, source.startsWith("~/") ? join(homedir(), source.slice(2)) : source);
  try { if (statSync(path).isFile()) path = dirname(path); } catch { return undefined; }
  while (true) {
    try {
      const manifest = JSON.parse(readFileSync(join(path, "package.json"), "utf8"));
      if (typeof manifest.name === "string") return manifest.name;
    } catch { /* An extension file may live below its package root. */ }
    const parent = dirname(path);
    if (parent === path) return undefined;
    path = parent;
  }
}

export function findCompetingPackages(cwd = process.cwd(), extraPaths?: string[]): string[] {
  const found = new Set<string>();
  const packages = new Map<string, { source: string; base: string }>();
  const extensions: Array<{ source: string; base: string }> = [];
  for (const path of extraPaths ?? settingsPaths(cwd)) {
    if (!existsSync(path)) continue;
    let settings: { packages?: unknown[]; extensions?: unknown[] };
    try { settings = JSON.parse(readFileSync(path, "utf8")); } catch { continue; }
    if (!settings || typeof settings !== "object") continue;
    const base = dirname(path);
    if (Array.isArray(settings.packages)) for (const entry of settings.packages) {
      const pkg = typeof entry === "string" ? { source: entry } : entry as { source?: unknown; extensions?: unknown; skills?: unknown } | null;
      if (!pkg || typeof pkg.source !== "string") continue;
      const source = pkg.source;
      const identity = source.startsWith("npm:") ? `npm:${packageName(source, base)}` : resolve(base, source);
      if (Array.isArray(pkg.extensions) && pkg.extensions.length === 0 && Array.isArray(pkg.skills) && pkg.skills.length === 0) packages.delete(identity);
      else packages.set(identity, { source, base });
    }
    if (Array.isArray(settings.extensions)) for (const source of settings.extensions) {
      if (typeof source === "string") extensions.push({ source, base });
    }
  }
  for (const { source, base } of [...packages.values(), ...extensions]) {
    const name = packageName(source, base);
    if (name && isCompetingPackageName(name)) found.add(`${name} (via ${source})`);
  }
  return [...found];
}

export function assertNoCompetingPackages(cwd = process.cwd()): void {
  const hits = findCompetingPackages(cwd);
  if (!hits.length) return;
  throw new CompetingPackageError(
    `pi-herdr-jev refuses to load: competing herdr/ask package(s) enabled in Pi settings:\n` +
      hits.map(h => `  - ${h}`).join("\n") +
      `\nDisable both extensions and skills, or remove the competing package, then /reload. Load only one herd/ask implementation.`,
  );
}
