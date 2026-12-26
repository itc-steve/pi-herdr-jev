import "./test-env.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AskUserResult } from "../src/ask/types.ts";
import { createRemoteAsk, PI_ASK_EVENTS } from "../src/ask/remote-ask.ts";
import { _setIsViewedForTest, bindHerdrAttention } from "../src/ask/herdr-attention.ts";

// Pi supplies these optional peers at runtime. Pure protocol tests need no peers.
const panelModule = await import("../src/ask/ask-user-panel.ts").catch((error) => {
  if (error.code === "ERR_MODULE_NOT_FOUND" && /Cannot find package '(?:@earendil-works\/pi-tui|typebox)'/.test(error.message)) return undefined;
  throw error;
});

test("real panel lifecycle: remote closes custom UI, abort during setup, terminal required review and notes", {
  skip: panelModule ? false : "Pi peer packages unavailable; run with Pi's host module resolver",
}, async () => {
  const { runAskUserPanel, sanitizeQuestions, buildAskUserJsonPayload } = panelModule!;
  const { KeybindingsManager, TUI_KEYBINDINGS } = await import("@earendil-works/pi-tui");
  const questions = sanitizeQuestions([
    { header: "Required", tab: "Same", options: [{ label: "A" }, { label: "B" }], allowSkip: false },
    { header: "Optional", tab: "Same", options: [{ label: "C" }, { label: "D" }] },
  ]);
  const handlers = new Map<string, (data: any) => void>();
  const log: Array<{ name: string; data: any }> = [];
  const events = {
    on(name: string, fn: (data: any) => void) { handlers.set(name, fn); return () => { handlers.delete(name); }; },
    emit(name: string, data: any) { log.push({ name, data }); handlers.get(name)?.(data); },
  };
  bindHerdrAttention(events);
  _setIsViewedForTest(async () => false);
  const theme = { fg: (_: string, s: string) => s, bg: (_: string, s: string) => s, bold: (s: string) => s };
  function ui(keybindings = new KeybindingsManager(TUI_KEYBINDINGS)) {
    let component: any;
    let closed = false;
    let opens = 0;
    const ctx = { ui: { custom: (factory: any, options: any) => {
      opens++;
      assert.equal(options.overlay, false);
      assert.deepEqual(options.blocked, { kind: "question", message: "Waiting for your answer" });
      return new Promise<AskUserResult>((resolve) => {
        const done = (result: AskUserResult) => {
          if (closed) return;
          closed = true;
          resolve(result);
          component?.dispose?.();
        };
        component = factory({ requestRender() {} }, theme, keybindings, done);
      });
    } } };
    return { ctx: ctx as any, panel: () => component, closed: () => closed, opens: () => opens };
  }
  try {
    const bridge = createRemoteAsk(events);
    const screen = ui();
    const result = bridge.run("call", questions, (signal, onResult) => runAskUserPanel(screen.ctx, questions, signal, onResult));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(screen.opens(), 1);
    const started = log.find((e) => e.name === PI_ASK_EVENTS.started)!.data;
    events.emit(PI_ASK_EVENTS.submit, { version: 1, requestId: "req", flowId: started.flowId,
      response: { kind: "answer", mode: "submit", answers: { "question-1": { values: ["option-1"] } } } });
    const remote = await result;
    assert.equal(screen.closed(), true);
    assert.deepEqual(buildAskUserJsonPayload(questions, remote), {
      cancelled: false, answers: [{ tab: "Same", answer: "A" }, { tab: "Same-2", skipped: true }],
    });
    assert.deepEqual(log.filter((e) => e.name === "herdr:blocked").map((e) => e.data.active), [false, true, false]);
    bridge.dispose();

    const approval = sanitizeQuestions([{
      ...questions[0]!, header: "CMD · SYSTEM:", prompt: 'echo "two  words"\n  echo done',
      [Symbol.for("pi-herdr-jev.commandApproval")]: true,
    }]);
    const commands = createRemoteAsk(events);
    const ctx = { ui: { custom: async (_factory: unknown, options: any) => {
      assert.deepEqual(options.blocked, { kind: "permission", message: "Waiting for command approval" });
      return undefined;
    } } };
    const cancelled = await commands.run("approval", approval, (signal, done) => runAskUserPanel(ctx as any, approval, signal, done));
    assert.equal(cancelled.cancelled, true);
    const form = log.find(e => e.name === PI_ASK_EVENTS.started && e.data.toolCallId === "approval")!.data;
    assert.equal(form.questions[0].prompt, 'CMD · SYSTEM:\n\necho "two\u00a0\u00a0words" ↵\n\u00a0\u00a0echo done');
    commands.dispose();

    // Defense in depth: final review submission must reject incomplete required answers.
    const terminal = ui();
    const terminalResult = runAskUserPanel(terminal.ctx, questions);
    await new Promise((resolve) => setImmediate(resolve));
    terminal.panel().currentTab = questions.length; // simulate an incomplete review state
    terminal.panel().handleInput("\r");
    assert.equal(terminal.closed(), false);
    terminal.panel().handleInput("\r"); // answer required A
    terminal.panel().handleInput("\t"); // skip optional -> review
    terminal.panel().handleInput("\u001b[B");
    terminal.panel().handleInput("\u001b[B"); // note row
    terminal.panel().handleInput(" ");
    terminal.panel().handleInput("note from terminal");
    terminal.panel().handleInput("\r");
    terminal.panel().handleInput("\r");
    const committed = await terminalResult;
    assert.equal(committed.cancelled, false);
    assert.equal(committed.message, "note from terminal");
    assert.deepEqual(buildAskUserJsonPayload(questions, committed), {
      cancelled: false, answers: [{ tab: "Same", answer: "A" }, { tab: "Same-2", skipped: true }], message: "note from terminal",
    });

    // The custom factory must pass Pi's configured manager, not create default bindings.
    const remapped = ui(new KeybindingsManager(TUI_KEYBINDINGS, {
      "tui.select.confirm": "ctrl+s", "tui.select.cancel": "ctrl+x",
    }));
    const remappedResult = runAskUserPanel(remapped.ctx, questions);
    await new Promise((resolve) => setImmediate(resolve));
    remapped.panel().handleInput("\r");
    assert.equal(remapped.panel().currentTab, 0);
    remapped.panel().handleInput("\u0013");
    assert.equal(remapped.panel().currentTab, 1);
    remapped.panel().handleInput("\u0018");
    assert.equal((await remappedResult).cancelled, true);

    // Abort while Herdr attention is still checking focus must not install a stale panel.
    const early = ui();
    const abort = new AbortController();
    const earlyResult = runAskUserPanel(early.ctx, questions, abort.signal);
    abort.abort();
    assert.equal((await earlyResult).cancelled, true);
    assert.equal(early.opens(), 0);

    const disposed = ui();
    const disposedResult = runAskUserPanel(disposed.ctx, questions);
    await new Promise((resolve) => setImmediate(resolve));
    disposed.panel().dispose();
    assert.equal((await disposedResult).cancelled, true);
  } finally {
    _setIsViewedForTest(undefined);
  }
});
