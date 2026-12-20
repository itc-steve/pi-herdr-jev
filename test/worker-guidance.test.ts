import "./test-env.ts";
import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createEventBus, createExtensionRuntime } from "@earendil-works/pi-coding-agent";
import { loadExtensionFromFactory } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js";
import { REDACTION_GUIDANCE } from "../src/private.ts";
import { buildHandoffKick } from "../src/handoff.ts";
import { createMailbox } from "../src/herd/mailbox.ts";

it("exposes automatic routing without worker-selection burden and refreshes privacy without replacing other contributions", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "herd-guidance-"));
  const keys = [...new Set(["HOME", "USERPROFILE", "HERDR_ENV", "HERDR_PANE_ID", "HC_TERMINAL_ID", "HC_TERMINAL_SOCKET", "HC_SOCKET", "HC_SESSION", ...Object.keys(process.env).filter((key) => /^(HERDR_|HC_)/.test(key)), "PI_HERD_WORKER", "PI_HERD_PRIVATE", "PI_HERD_MAILBOX", "PI_HERD_JOB"])];
  const previous = keys.map((key) => process.env[key]);
  t.after(() => {
    keys.forEach((key, i) => {
      if (previous[i] === undefined) delete process.env[key];
      else process.env[key] = previous[i];
    });
    rmSync(home, { recursive: true, force: true });
  });
  for (const key of keys) delete process.env[key];
  process.env.HOME = process.env.USERPROFILE = home;
  const agentDir = join(home, ".pi", "agent");
  mkdirSync(agentDir, { recursive: true });
  const configPath = join(agentDir, "herd.json");
  const writeConfig = (name: string, enabled: boolean) => writeFileSync(configPath, JSON.stringify({
    workers: { [name]: { model: "test-provider/test-model", thinking: "low", maxConcurrent: 2,
      description: "Fast codebase mapping; avoid large implementations." }, local: { model: "vllm/local-test", thinking: "medium", maxConcurrent: 1 } },
    local: { model: "vllm/local-test" }, private: { enabled },
  }));
  writeConfig("scout", false);
  const { default: register } = await import("../index.ts");
  const extension = await loadExtensionFromFactory(register, home, createEventBus(), createExtensionRuntime());
  const emit = async (name: string, event: unknown, ctx: unknown) => {
    for (const handler of extension.handlers.get(name) ?? []) assert.equal(await handler(event, ctx), undefined);
  };
  t.after(() => emit("session_shutdown", {}, {}));
  const tool = extension.tools.get("herd")!.definition;
  const startup = tool.promptGuidelines!.join("\n");
  assert.match(startup, /private=true bypasses Jev/);
  assert.match(startup, /numbered goal checklist/);
  assert.match(startup, /prefer herd steer jobId=.*same live session/);
  assert.match(startup, /fresh herd spawn.*independent review.*privacy.*context/);
  assert.match(startup, /never steer into them/);
  assert.match(startup, /each in a new background tab/);
  assert.match(startup, /Never split the orchestrator's tab/);
  assert.doesNotMatch(startup, /scout:|test-provider\/|Choose worker=/);
  assert.doesNotMatch(startup, /Privacy protection is enabled|startup snapshot/);

  const cloud = { model: { provider: "cloud", id: "model" } };
  const options = {
    promptGuidelines: ["other global rule"],
    toolGuidelines: { herd: [...tool.promptGuidelines!, "other herd rule"], read: ["other read rule"] },
    sections: { unknown_extension: "keep this verbatim" },
  };
  const check = (worker: string, privacy: boolean) => {
    const all = [...options.promptGuidelines, ...Object.values(options.toolGuidelines).flat(), ...Object.values(options.sections)].join("\n");
    assert.equal(all.split("private=true bypasses Jev").length - 1, 1);
    assert.doesNotMatch(all, /test-provider\//);
    assert.equal(all.split(REDACTION_GUIDANCE).length - 1, 1);
    assert.match(all, /Normally omit private/);
    assert.match(all, /never because of a masked example/);
    assert.doesNotMatch(all, /Privacy protection is enabled|small\/local|uncertain privacy automatically/);
    assert.match(all, /other global rule/);
    assert.match(all, /other herd rule/);
    assert.deepEqual(options.toolGuidelines.read, ["other read rule"]);
    assert.deepEqual(options.sections, { unknown_extension: "keep this verbatim" });
    assert.equal("forceSystemPrompt" in options, false);
    return all;
  };
  await emit("before_agent_start", { messageType: "user", systemPromptOptions: options }, cloud);
  check("scout", false);
  writeConfig("reviewer", true);
  await emit("before_agent_start", { messageType: "custom", message: { customType: "herd-result" }, systemPromptOptions: options }, cloud);
  assert.doesNotMatch(check("reviewer", true), /scout:/);
  await emit("before_agent_start", { messageType: "user", systemPromptOptions: options }, { model: { provider: "vllm", id: "local-test" } });
  check("reviewer", false);
  await emit("before_agent_start", { messageType: "custom", systemPromptOptions: options }, cloud);
  check("reviewer", true);
  writeConfig("reviewer", false);
  await emit("before_agent_start", { messageType: "user", systemPromptOptions: options }, cloud);
  check("reviewer", false);

  // Pi normally clones base tool metadata each run, rather than reusing mutations.
  const fresh = { promptGuidelines: [], toolGuidelines: { herd: [...tool.promptGuidelines!] }, sections: {} };
  await emit("before_agent_start", { messageType: "custom", systemPromptOptions: fresh }, cloud);
  assert.doesNotMatch(JSON.stringify(fresh), /scout:/);
  assert.equal(JSON.stringify(fresh).split("private=true bypasses Jev").length - 1, 1);

  // A real managed worker loads its own extension instance, not the parent's rules.
  const box = createMailbox(join(home, "mail"));
  box.register("job", "Synthetic task");
  process.env.PI_HERD_WORKER = "1";
  process.env.PI_HERD_JOB = "job";
  process.env.PI_HERD_MAILBOX = box.dir;
  const worker = await loadExtensionFromFactory(register, home, createEventBus(), createExtensionRuntime());
  const workerTool = worker.tools.get("herd")!.definition;
  const workerOptions = { promptGuidelines: [], toolGuidelines: { herd: [...workerTool.promptGuidelines!, "other herd rule"] } };
  for (const handler of worker.handlers.get("before_agent_start") ?? []) await handler({ systemPromptOptions: workerOptions }, cloud);
  for (const handler of worker.handlers.get("session_shutdown") ?? []) await handler({}, {});
  const kick = buildHandoffKick({ task: "Synthetic task", runDir: home, reads: [], messaging: true });
  const workerPrompt = [workerTool.promptSnippet, ...workerOptions.promptGuidelines, ...workerOptions.toolGuidelines.herd, kick].join("\n");
  assert.equal(workerPrompt.split(REDACTION_GUIDANCE).length - 1, 1);
  assert.match(workerPrompt, /other herd rule/);
  assert.match(workerPrompt, /task questions for the parent in your handoff/);
  assert.match(workerPrompt, /parent follow-up.*update the same report/);
  assert.doesNotMatch(workerPrompt, /herd spawn|herd accept|bypasses Jev|Finished workers cannot restart/);
});
