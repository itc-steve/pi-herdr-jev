import "./test-env.ts";
import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

it("hosted private bypass is per-job, never a global parent-model exemption, and all three redaction hooks remain guarded", async t => {
  const keys = [...new Set(["HOME", "USERPROFILE", "PI_HERD_WORKER", "PI_HERD_PRIVATE", ...Object.keys(process.env).filter(key => /^(HERDR_|HC_)/.test(key))])];
  const previous = keys.map(key => process.env[key]);
  for (const key of keys) delete process.env[key];
  const home = mkdtempSync(join(tmpdir(), "private-session-"));
  t.after(() => { keys.forEach((key, i) => previous[i] === undefined ? delete process.env[key] : process.env[key] = previous[i]); rmSync(home, { recursive: true, force: true }); });
  process.env[process.platform === "win32" ? "USERPROFILE" : "HOME"] = home;
  const agentDir = join(home, ".pi", "agent"); mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "herd.json"), JSON.stringify({ private: { enabled: true, primary: "local", fallback: "trusted" }, workers: {
    local: { model: "vllm/synthetic", thinking: "medium" }, trusted: { model: "openrouter/synthetic", thinking: "low" }, sol: { model: "openai-codex/synthetic", thinking: "medium" },
  } }));
  const { default: register } = await import("../index.ts");
  const synthetic = `ghp_${"X".repeat(36)}`;
  for (const enabled of [false, true]) for (const allowHostedFallback of [undefined, false, true]) for (const privateSession of [false, true]) {
    writeFileSync(join(agentDir, "herd.json"), JSON.stringify({ private: { enabled, primary: "local", fallback: "trusted", allowHostedFallback }, workers: {
      local: { model: "vllm/synthetic", thinking: "medium" }, trusted: { model: "openrouter/synthetic", thinking: "low" }, sol: { model: "openai-codex/synthetic", thinking: "medium" },
    } }));
    delete process.env.PI_HERD_WORKER; delete process.env.PI_HERD_PRIVATE;
    if (privateSession) { process.env.PI_HERD_WORKER = "1"; process.env.PI_HERD_PRIVATE = "1"; }
    const handlers = new Map<string, (...args: any[]) => any>();
    register({ on: (name: string, handler: (...args: any[]) => any) => handlers.set(name, handler), registerTool() {}, registerCommand() {}, registerMessageRenderer() {}, sendMessage() {} } as unknown as ExtensionAPI);
    t.after(() => handlers.get("session_shutdown")?.({}, {}));
    const trusted = { model: { provider: "openrouter", id: "synthetic" } };
    const messages = [{ role: "user", content: synthetic }];
    const context = await handlers.get("context")!({ messages }, trusted);
    const wire = { messages: [{ role: "user", content: synthetic }] };
    const payload = await handlers.get("before_provider_request")!({ payload: wire }, trusted);
    const tool = await handlers.get("tool_result")!({ toolName: "read", input: {}, content: [{ type: "text", text: synthetic }] }, trusted);
    if (enabled && privateSession && allowHostedFallback !== false) {
      assert.equal(context, undefined); assert.equal(payload, undefined); assert.equal(tool, undefined);
      assert.equal(wire.messages[0]!.content, synthetic);
      for (const model of [{ provider: "openai-codex", id: "synthetic" }, undefined]) {
        const result = await handlers.get("context")!({ messages: [{ role: "user", content: synthetic }] }, { model });
        assert.ok(result); assert.doesNotMatch(JSON.stringify(result), new RegExp(synthetic));
      }
    } else {
      assert.ok(context); assert.ok(payload); assert.ok(tool);
      for (const result of [context, payload, tool]) assert.ok(!JSON.stringify(result).includes(synthetic));
    }
  }
});
