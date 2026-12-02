import { realpathSync } from "node:fs";

// Explicit synthetic parent identity for fixtures that do not exercise isolation.
export const runScope = { projectDir: realpathSync.native(process.cwd()), sessionId: "test-parent" };
