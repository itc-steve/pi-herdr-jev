import "./test-env.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { getEventListeners } from "node:events";
import { createRemoteAsk, PI_ASK_EVENTS } from "../src/ask/remote-ask.ts";
import type { AskUserResult, Question } from "../src/ask/types.ts";

function bus() {
  const handlers = new Map<string, Set<(data: unknown) => void>>();
  const log: Array<{ name: string; data: any }> = [];
  return {
    log,
    handlers,
    on(name: string, fn: (data: unknown) => void) {
      const set = handlers.get(name) ?? new Set();
      handlers.set(name, set);
      set.add(fn);
      return () => { set.delete(fn); };
    },
    emit(name: string, data: unknown) {
      log.push({ name, data });
      for (const fn of [...(handlers.get(name) ?? [])]) fn(data);
    },
  };
}

const questions: Question[] = [
  { id: "question-1", tab: "Same", displayTab: "Same", header: "Pick", allowSkip: false,
    options: [{ label: "Duplicate", description: "First", preview: "Preview" }, { label: "Duplicate" }] },
  { id: "question-2", tab: "Same", displayTab: "Same", header: "Many", prompt: "Details", multiSelect: true,
    options: [{ label: "A" }, { label: "B" }] },
];

function setup(signal?: AbortSignal) {
  const events = bus();
  const bridge = createRemoteAsk(events);
  let terminal!: (result: AskUserResult) => void;
  let panelSignal!: AbortSignal;
  const result = bridge.run("call-1", questions, (s, done) => {
    panelSignal = s;
    terminal = done;
    return new Promise<AskUserResult>((resolve) => {
      s.addEventListener("abort", () => resolve({ questions, answers: [], cancelled: true }), { once: true });
    });
  }, signal);
  const flow = events.log.find((e) => e.name === PI_ASK_EVENTS.started)!.data;
  const submit = (response: unknown, overrides = {}) => {
    events.emit(PI_ASK_EVENTS.submit, { version: 1, requestId: "request-1", flowId: flow.flowId, response, ...overrides });
    return events.log.filter((e) => e.name === PI_ASK_EVENTS.submitResult).at(-1)!.data;
  };
  return { events, bridge, result, flow, submit, terminal: (r: AskUserResult) => terminal(r), panelSignal: () => panelSignal };
}

const answer = (answers: unknown) => ({ kind: "answer", mode: "submit", answers });

test("publishes the Ovis v1 shape with opaque IDs, required flags and previews; converts answers", async () => {
  const s = setup();
  assert.equal(s.flow.version, 1);
  assert.equal(s.flow.toolCallId, "call-1");
  assert.equal(typeof s.flow.createdAt, "number");
  assert.equal(s.flow.questions[0].required, true);
  assert.equal(s.flow.questions[1].required, false);
  assert.equal(s.flow.questions[1].type, "multi");
  assert.match(s.flow.questions[1].prompt, /Many[\s\S]*Details/);
  assert.deepEqual(s.flow.questions[0].options[0], { value: "option-1", label: "Duplicate", description: "First", preview: "Preview" });
  assert.notEqual(s.flow.questions[0].options[0].value, s.flow.questions[0].options[1].value);
  assert.equal(s.submit(answer({ "question-1": { values: ["option-2"] }, "question-2": { values: ["option-2", "option-1"], customText: " more " } })).ok, true);
  const result = await s.result;
  assert.equal(result.cancelled, false);
  assert.deepEqual(result.answers, [
    { id: "question-1", tab: "Same", kind: "single", option: "Duplicate" },
    { id: "question-2", tab: "Same", kind: "multi", options: ["B", "A"], custom: "more" },
  ]);
  assert.equal(s.panelSignal().aborted, true);
  assert.equal(s.events.log.filter((e) => e.name === PI_ASK_EVENTS.completed).length, 1);
  assert.equal(s.submit({ kind: "cancel" }).error, "flow_not_found");
  s.bridge.dispose();
  assert.equal(s.events.handlers.get(PI_ASK_EVENTS.submit)?.size, 0);
});

test("rejects malformed envelopes and answers without closing the form, including required skips", async () => {
  const s = setup();
  for (const overrides of [{ version: 2 }, { requestId: 3 }, { flowId: 3 }]) {
    assert.equal(s.submit({ kind: "cancel" }, overrides).error, "invalid_request");
  }
  assert.equal(s.submit({ kind: "cancel" }, { flowId: "stale" }).error, "flow_not_found");
  for (const response of [null, [], {}, { kind: "answer", mode: "draft", answers: {} }]) {
    assert.equal(s.submit(response).error, "invalid_request");
  }
  for (const answers of [
    null, [], {}, { "question-1": {} }, { "question-1": { values: [] } },
    { "question-1": { customText: " \n " } }, { "question-1": { values: ["missing"] } },
    { "question-1": { values: [1] } }, { "question-1": { values: "option-1" } },
    { "question-1": { values: ["option-1", "option-1"] } },
    { "question-1": { values: ["option-1", "option-2"] } },
    { "question-1": { values: ["option-1"], customText: "both" } },
    { "question-1": { customText: 7 } }, { "question-1": { customText: "\u001b[31mbad" } },
    { "question-1": { customText: "\u009b31mbad" } },
    { "question-1": { values: ["option-1"] }, unknown: {} },
    JSON.parse('{"question-1":{"values":["option-1"]},"__proto__":{}}'),
    { "question-1": { values: ["option-1"] }, "question-2": { values: ["nope"] } },
  ]) assert.equal(s.submit(answer(answers)).error, "invalid_answer", JSON.stringify(answers));
  assert.equal(s.panelSignal().aborted, false);
  assert.equal(s.submit(answer({ "question-1": { customText: " typed " } })).ok, true);
  assert.deepEqual((await s.result).answers, [
    { id: "question-1", tab: "Same", kind: "custom", text: "typed" },
    { id: "question-2", tab: "Same", kind: "skipped" },
  ]);
  s.bridge.dispose();
});

test("remote cancel is allowed for required questions", async () => {
  const s = setup();
  assert.equal(s.submit({ kind: "cancel" }).ok, true);
  assert.equal((await s.result).cancelled, true);
  s.bridge.dispose();
});

test("terminal completion wins synchronously over remote submit; late callbacks cannot replace it", async () => {
  const s = setup();
  const terminalResult: AskUserResult = { questions, answers: [], cancelled: true, message: "terminal note" };
  s.terminal(terminalResult);
  assert.equal(s.submit({ kind: "cancel" }).error, "flow_not_found");
  s.terminal({ questions, answers: [], cancelled: false });
  assert.equal(await s.result, terminalResult);
  assert.equal(s.events.log.filter((e) => e.name === PI_ASK_EVENTS.completed).length, 1);
  s.bridge.dispose();
});

test("remote completion wins over later terminal callbacks and duplicate submits", async () => {
  const s = setup();
  assert.equal(s.submit({ kind: "cancel" }).ok, true);
  s.terminal({ questions, answers: [], cancelled: false });
  assert.equal(s.submit({ kind: "cancel" }).error, "flow_not_found");
  assert.equal((await s.result).cancelled, true);
  s.bridge.dispose();
});

test("abort and shutdown cancel, close the panel and clear listeners", async () => {
  for (const shutdown of [false, true]) {
    const controller = new AbortController();
    const s = setup(controller.signal);
    if (shutdown) s.bridge.dispose();
    else controller.abort();
    assert.equal((await s.result).cancelled, true);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    assert.equal(s.panelSignal().aborted, true);
    assert.equal(s.events.log.filter((e) => e.name === PI_ASK_EVENTS.completed).length, 1);
    s.bridge.dispose();
    assert.equal(s.events.handlers.get(PI_ASK_EVENTS.submit)?.size, 0);
  }
});

test("already aborted calls never advertise a flow or open a panel", async () => {
  const events = bus();
  const bridge = createRemoteAsk(events);
  const controller = new AbortController();
  controller.abort();
  const result = await bridge.run("call", questions, () => { throw Error("must not open"); }, controller.signal);
  assert.equal(result.cancelled, true);
  assert.equal(events.log.length, 0);
  bridge.dispose();
});

test("panel errors propagate while completing the advertised flow", async () => {
  const events = bus();
  const bridge = createRemoteAsk(events);
  await assert.rejects(bridge.run("call", questions, async () => { throw Error("panel failed"); }), /panel failed/);
  assert.equal(events.log.filter((e) => e.name === PI_ASK_EVENTS.completed).length, 1);
  bridge.dispose();
});

test("a synchronous started subscriber may answer before the panel opens", async () => {
  const events = bus();
  const bridge = createRemoteAsk(events);
  events.on(PI_ASK_EVENTS.started, (data: any) => {
    events.emit(PI_ASK_EVENTS.submit, { version: 1, requestId: "sync", flowId: data.flowId, response: { kind: "cancel" } });
  });
  assert.equal((await bridge.run("call", questions, () => { throw Error("must not open"); })).cancelled, true);
  bridge.dispose();
});
