import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";

// Test files run in separate processes: never inherit a worker identity, live core,
// or the user's config, including before statically imported modules initialize.
for (const key of Object.keys(process.env)) {
  if (/^(PI_HERD_|HERDR_|HC_)/.test(key)) delete process.env[key];
}
delete process.env.PI_CODING_AGENT_DIR;
const home = mkdtempSync(join(tmpdir(), "herd-test-home-"));
process.env.HOME = process.env.USERPROFILE = home;
// Production polling timers are deliberately unref'd; a real Pi host stays alive.
const host = setInterval(() => {}, 1000);
after(() => {
  clearInterval(host);
  rmSync(home, { recursive: true, force: true });
});
