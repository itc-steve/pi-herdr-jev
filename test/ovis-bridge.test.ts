import "./test-env.ts";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { createRemoteAsk } from "../src/ask/remote-ask.ts";
import type { AskUserResult, Question } from "../src/ask/types.ts";

test("unmodified Ovis integration relays state, required-answer rejection, submission and stale-flow refusal", {
  skip: process.platform === "win32" ? "Ovis does not start its Pi ask socket on Windows"
    : process.env.OVIS_CHECKOUT ? false : "Set OVIS_CHECKOUT to a read-only Ovis checkout to check its real bridge",
}, async () => {
  const root = process.env.OVIS_CHECKOUT!;
  const host = existsSync(resolve(root, "apps/host/integrations/pi-ask.ts")) ? resolve(root, "apps/host") : root;
  const { createPiAskBridge } = await import(pathToFileURL(resolve(host, "integrations/pi-ask.ts")).href);
  const emitter = new EventEmitter();
  const events = {
    on(name: string, handler: (data: unknown) => void) { emitter.on(name, handler); return () => { emitter.off(name, handler); }; },
    emit(name: string, data: unknown) { emitter.emit(name, data); },
  };
  const directory = await mkdtemp(resolve("test/.ovis-"));
  const socketPath = join(directory, "bridge.sock");
  const ovis = createPiAskBridge({ events, socketPath });
  const remote = createRemoteAsk(events);
  const sessionFile = "/synthetic/session.jsonl";
  const questions: Question[] = [{ id: "question-1", tab: "Required", displayTab: "Required", header: "Choose", allowSkip: false, options: [{ label: "Yes" }] }];
  function http(path: string, body?: unknown): Promise<any> {
    return new Promise((done, fail) => {
      const req = request({ socketPath, path, method: body ? "POST" : "GET", headers: { "content-type": "application/json", "x-ovis-branch": "1" } }, (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { text += chunk; });
        res.on("end", () => { try { done(JSON.parse(text)); } catch (error) { fail(error); } });
      });
      req.on("error", fail);
      req.end(body ? JSON.stringify(body) : undefined);
    });
  }
  try {
    await ovis.start({ hasUI: true, sessionManager: {
      getSessionFile: () => sessionFile,
      getBranch: () => [{ id: "leaf", type: "message", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", name: "ask_user", id: "call" }] } }],
    } });
    const pending = remote.run("call", questions, (signal) => new Promise<AskUserResult>((done) => {
      signal.addEventListener("abort", () => done({ questions, answers: [], cancelled: true }), { once: true });
    }));
    const state = await http("/v1/state");
    assert.equal(state.version, 1);
    assert.deepEqual(state.openCalls, ["call"]);
    assert.equal(state.flows.length, 1);
    const flow = state.flows[0];
    assert.equal(flow.questions[0].required, true);
    const submit = (response: unknown, overrides = {}) => http("/v1/submit", {
      flowId: flow.flowId, createdAt: flow.createdAt, sessionFile, generation: state.selection.generation, response, ...overrides,
    });
    assert.equal((await submit({ kind: "cancel" }, { generation: "stale" })).error, "flow_not_found");
    assert.equal((await submit({ kind: "cancel" }, { createdAt: flow.createdAt - 1 })).error, "flow_not_found");
    assert.equal((await submit({ kind: "cancel" }, { sessionFile: "/other/session.jsonl" })).error, "flow_not_found");
    assert.equal((await submit({ kind: "answer", mode: "submit", answers: {} })).error, "invalid_answer");
    assert.equal((await http("/v1/state")).flows.length, 1);
    assert.deepEqual(await submit({ kind: "answer", mode: "submit", answers: { "question-1": { values: [flow.questions[0].options[0].value] } } }), { ok: true });
    assert.equal((await pending).answers[0]?.kind, "single");
    assert.equal((await http("/v1/state")).flows.length, 0);
    assert.equal((await submit({ kind: "cancel" })).error, "flow_not_found");
  } finally {
    remote.dispose();
    await ovis.stop();
    await rm(directory, { recursive: true, force: true });
  }
});
