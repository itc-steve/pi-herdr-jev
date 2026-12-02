import "./test-env.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { HerdrClient } from "../src/herdr/client.ts";
import { createCoreClient } from "../src/herdr/core.ts";
import { registerHerdrTool } from "../src/herdr/tool.ts";

function tuiWait(agent: string | undefined, status = "idle", disappear = false) {
  let tool: any;
  let reads = 0;
  const pane = { pane_id: "w1:p2", workspace_id: "w1", agent, agent_status: status };
  const client = {
    kind: "herdr",
    getCurrentPaneInfo: async () => ({ ...pane, pane_id: "w1:p1" }),
    getPaneInfo: async () => ({ ...pane, agent: disappear && ++reads > 2 ? undefined : agent }),
  } as unknown as HerdrClient;
  registerHerdrTool({ on: () => {}, registerTool: (value: unknown) => { tool = value; } } as unknown as ExtensionAPI, client);
  return () => tool.execute("test", { action: "wait_agent", pane: "w1:p2", status: "idle", timeout: 1000 });
}

test("TUI waits require a reported agent, including after one disappears", async () => {
  await assert.rejects(tuiWait(undefined)(), /reported agent/);
  await assert.rejects(tuiWait("pi", "working", true)(), /reported agent/);
  for (const status of ["idle", "done"]) {
    assert.match((await tuiWait("pi", status)()).content[0].text, /wait_agent satisfied/);
  }
});

test("core rejects overlong Unix endpoints by byte length before connecting", () => {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  try {
    for (const [platform, limit] of [["linux", 107], ["darwin", 103]] as const) {
      Object.defineProperty(process, "platform", { value: platform });
      assert.doesNotThrow(() => createCoreClient({ socketPath: "/" + "a".repeat(limit - 1), terminalId: "t1" }));
      for (const socketPath of ["/" + "a".repeat(limit), "/" + "é".repeat(Math.ceil(limit / 2))]) {
        assert.throws(() => createCoreClient({ socketPath, terminalId: "t1" }), /socket path.*bytes/i);
      }
    }
    Object.defineProperty(process, "platform", { value: "win32" });
    assert.doesNotThrow(() => createCoreClient({ socketPath: String.raw`\\.\pipe\endpoint-` + "a".repeat(150), terminalId: "t1" }));
  } finally {
    Object.defineProperty(process, "platform", descriptor);
  }
});
