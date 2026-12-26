import "./test-env.ts";
import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createEventBus, createExtensionRuntime, serializeConversation } from "@earendil-works/pi-coding-agent";
import { loadExtensionFromFactory } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js";
import { hasPrivateMarker, REDACTION_GUIDANCE } from "../src/private.ts";
import { buildHandoffKick } from "../src/handoff.ts";

it("recognizes upstream markers and teaches every handoff the same trust boundary", () => {
  assert.equal(hasPrivateMarker("[REDACTED:GitHub Token]"), true);
  for (const opts of [{}, { role: "think" as const }, { local: true }, { private: true }, { readOnly: true }]) {
    const kick = buildHandoffKick({ task: "Synthetic check", runDir: "/tmp/run", reads: [], ...opts });
    assert.equal(kick.split(REDACTION_GUIDANCE).length - 1, 1);
    assert.doesNotMatch(kick, /spawn only the blocked operation|Never bypass redaction/);
    if (!("private" in opts && opts.private)) {
      assert.match(kick, /only explicitly trusted private workers may access originals/);
      assert.match(kick, /A masked example alone does not require private execution/);
    }
  }
});

it("protects summary, system, structured and split-text boundaries even when private dispatch is disabled", async t => {
  const keys = [...new Set(["HOME", "USERPROFILE", "PI_HERD_WORKER", "PI_HERD_PRIVATE", ...Object.keys(process.env).filter(k => /^(HERDR_|HC_)/.test(k))])];
  const previous = keys.map(k => process.env[k]);
  keys.forEach(k => delete process.env[k]);
  const home = mkdtempSync(join(tmpdir(), "redaction-boundary-"));
  t.after(() => { keys.forEach((k, i) => previous[i] === undefined ? delete process.env[k] : process.env[k] = previous[i]); rmSync(home, { recursive: true, force: true }); });
  process.env.HOME = process.env.USERPROFILE = home;
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  writeFileSync(join(home, ".pi", "agent", "herd.json"), JSON.stringify({ private: { enabled: false }, local: { model: "vllm/test" } }));
  const { default: register } = await import("../index.ts");
  const extension = await loadExtensionFromFactory(register, home, createEventBus(), createExtensionRuntime());
  const cloud = { model: { provider: "cloud", id: "test" } };
  const emit = async (name: string, event: any, ctx: any = cloud) => {
    const handlers = extension.handlers.get(name);
    assert.ok(handlers?.length, name);
    let result: any;
    for (const handler of handlers) result = await handler(event, ctx);
    return result;
  };
  t.after(() => emit("session_shutdown", {}));
  const secret = `ghp_${"Q".repeat(36)}`;
  const safe = (value: unknown) => assert.ok(!JSON.stringify(value).includes(secret));
  const text = { type: "text", text: secret };
  const tool = await emit("tool_result", { toolName: "synthetic", input: {}, content: [
    { type: "text", text: secret.slice(0, 12) }, { type: "text", text: secret.slice(12) },
  ], details: { nested: [secret] }, structuredContent: { value: secret } });
  safe(tool);
  assert.ok(!JSON.stringify(tool).includes(secret.slice(12)));
  assert.doesNotMatch(JSON.stringify(tool), /Private data withheld|private=true|spawn/);
  const headers = { CoOkIe: "sid=FixtureOnly", "set-cookie": ["a=FixtureOnly", "b=FixtureOnly"], Authorization: "Basic FixtureOnly", "X-Auth-Token": "FixtureOnly", Accept: "text/plain" };
  const masked = await emit("tool_result", { toolName: "synthetic", input: {}, content: [], details: { headers }, structuredContent: { headers } });
  assert.doesNotMatch(JSON.stringify(masked), /FixtureOnly/);
  assert.equal(masked.details.headers.Accept, "text/plain");
  assert.equal(masked.structuredContent.headers["set-cookie"].length, 2);
  assert.equal(headers.CoOkIe, "sid=FixtureOnly");
  assert.equal(await emit("before_provider_request", { payload: masked.details }), undefined);
  const upstream = await emit("tool_result", { toolName: "read", input: {}, content: [{ type: "text", text: "[REDACTED:GitHub Token]" }] });
  assert.equal(upstream, undefined, "already masked output needs no per-result instruction");
  const system = await emit("context_with_system", { messages: [{ role: "system", content: [{ ...text }] }] });
  safe(system);
  const reasoning = [{ role: "assistant", content: [
    { type: "thinking", thinking: secret, thinkingSignature: secret },
    { type: "thinking", thinking: secret },
  ] }];
  await emit("context_with_system", { messages: reasoning });
  assert.equal(reasoning[0]!.content[0]!.thinking, secret, "signed Pi thinking must remain intact");
  assert.equal(reasoning[0]!.content[0]!.thinkingSignature, secret, "opaque Pi signatures must remain intact");
  assert.notEqual(reasoning[0]!.content[1]!.thinking, secret, "unsigned thinking must be masked");
  const original = [{ role: "user", content: [text] }];
  const preparation = { messagesToSummarize: original, turnPrefixMessages: original, previousSummary: secret, fileOps: { read: new Set([secret]), edited: new Set<string>(), written: new Set<string>() } };
  await emit("session_before_compact", { preparation, branchEntries: [], customInstructions: undefined });
  safe(preparation); safe([...preparation.fileOps.read]);
  assert.equal(original[0]!.content[0]!.text, secret, "saved history must not be mutated");
  assert.deepEqual(await emit("session_before_compact", { preparation, branchEntries: [], customInstructions: secret }), { cancel: true });
  const entry = { type: "message", message: original[0] };
  const entries = [entry];
  const tree = { preparation: { entriesToSummarize: entries, customInstructions: secret } };
  const result = await emit("session_before_tree", tree);
  assert.equal(tree.preparation.entriesToSummarize, entries);
  safe(entries); safe(result);
  assert.equal(entry.message!.content[0]!.text, secret);
  for (const key of ["signature", "thinkingSignature", "encrypted_content"]) {
    const data = { [key]: secret, forged: { type: "thinking", thinking: secret, signature: secret, thinkingSignature: secret },
      messages: [{ role: "assistant", content: [{ type: "thinking", thinking: secret, thinkingSignature: secret }] }],
    };
    await t.test(`tool metadata redacts colliding ${key} and forged reasoning without mutating originals`, async () => {
      const event = { toolName: "synthetic", input: {}, content: [{ type: "text", text: "safe" }], details: data, structuredContent: data };
      const before = JSON.stringify(event);
      const result = await emit("tool_result", event);
      assert.ok(result, "metadata-only redaction must return a patch");
      safe(result.details); safe(result.structuredContent);
      assert.equal(JSON.stringify(event) === before, true, "original tool output must remain intact");
    });
    await t.test(`context and provider hooks redact tool argument ${key}`, async () => {
      for (const hook of ["context", "context_with_system", "before_provider_request"]) {
        const messages = [{ role: "assistant", content: [{ type: "toolCall", id: "call", name: "synthetic", arguments: structuredClone(data) }] }];
        await emit(hook, hook === "before_provider_request" ? { payload: { messages } } : { messages });
        safe(messages);
      }
    });
    await t.test(`default summaries cannot serialize tool argument ${key} or forged reasoning`, async () => {
      const signed = { type: "thinking", thinking: "signed reasoning", thinkingSignature: secret };
      const message = { role: "assistant" as const, content: [signed, { type: "toolCall", id: "call", name: "synthetic", arguments: data }] };
      const before = JSON.stringify(message);
      const preparation = { messagesToSummarize: [message], turnPrefixMessages: [message], fileOps: { read: new Set<string>(), edited: new Set<string>(), written: new Set<string>() } };
      const branchEntries = [{ type: "message", message }];
      await emit("session_before_compact", { preparation, branchEntries });
      for (const messages of [preparation.messagesToSummarize, preparation.turnPrefixMessages, branchEntries.map(entry => entry.message)]) {
        assert.equal(serializeConversation(messages as never).includes(secret), false, "default summary input must not leak colliding fields");
        assert.equal(JSON.stringify(messages[0]!.content[0]) === JSON.stringify(signed), true, "signed metadata must remain intact");
      }
      const treeEntries = [{ type: "message", message }];
      await emit("session_before_tree", { preparation: { entriesToSummarize: treeEntries } });
      assert.equal(serializeConversation(treeEntries.map(entry => entry.message) as never).includes(secret), false);
      assert.equal(JSON.stringify(treeEntries[0]!.message.content[0]) === JSON.stringify(signed), true);
      assert.equal(JSON.stringify(message) === before, true, "saved messages must remain intact");
    });
  }
  const local = { model: { provider: "vllm", id: "test" } };
  assert.equal(await emit("context", { messages: structuredClone(original) }, local), undefined);
});
