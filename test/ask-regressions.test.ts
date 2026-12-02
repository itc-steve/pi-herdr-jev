import "./test-env.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { AskUserPanel, AskUserResultView, sanitizeQuestions, buildAskUserJsonPayload } from "../src/ask/ask-user-panel.ts";
import { getKeybindings, KeybindingsManager, setKeybindings, TUI_KEYBINDINGS, visibleWidth } from "@earendil-works/pi-tui";
import type { AskUserResult } from "../src/ask/types.ts";

const theme: any = { fg: (_: string, s: string) => s, bg: (_: string, s: string) => s, bold: (s: string) => s };
const makeQuestions = (allowSkip = false) => sanitizeQuestions([{ header: "Question", tab: "x", options: [{ label: "A" }, { label: "B" }], multiSelect: true, allowSkip }]);
function panel(questions = makeQuestions(), keybindings?: KeybindingsManager) {
  let result: AskUserResult | undefined;
  const ui = new AskUserPanel(questions, { requestRender() {}, terminal: { rows: 30, columns: 80 } } as any, theme, { onResult: r => { result = r; } }, keybindings);
  return { ui, result: () => result };
}
const keys = (ui: AskUserPanel, ...inputs: string[]) => inputs.forEach(k => ui.handleInput(k));
function rowsFit(component: { render(w: number): string[] }) {
  for (const width of [1, 8, 10, 21, 22, 80]) for (const row of component.render(width)) {
    assert.ok(!/[\r\n]/.test(row), JSON.stringify(row));
    assert.ok(visibleWidth(row) <= width, `${visibleWidth(row)} > ${width}`);
  }
}
test("configured panel actions replace defaults on questions, review and collapsed panels", () => {
  const kb = new KeybindingsManager(TUI_KEYBINDINGS, {
    "tui.select.up": "ctrl+k", "tui.select.down": "ctrl+j",
    "tui.select.pageUp": "ctrl+u", "tui.select.pageDown": "ctrl+d",
    "tui.select.confirm": "ctrl+s", "tui.select.cancel": "ctrl+x",
    "tui.input.tab": "ctrl+t", "tui.editor.cursorLeft": "ctrl+h",
    "tui.editor.cursorRight": "ctrl+l",
  });
  const { ui, result } = panel(makeQuestions(true), kb);
  keys(ui, "\u001b[B", "\r", "\t", "\u001b[C", "\u001b");
  assert.equal((ui as any).tabs[0].cursor, 0);
  assert.equal((ui as any).currentTab, 0);
  assert.equal(result(), undefined);
  keys(ui, "\u0004"); assert.equal((ui as any).tabs[0].cursor, 2);
  keys(ui, "\u0015", "\n", " ");
  assert.equal((ui as any).tabs[0].cursor, 1);
  assert.match(ui.render(240).join("\n"), /ctrl\+s confirm · ctrl\+x cancel/);
  keys(ui, "\u0013"); assert.equal((ui as any).currentTab, 1);
  keys(ui, "\u0004"); assert.equal((ui as any).reviewCursor, 1);
  keys(ui, "\u0015"); assert.equal((ui as any).reviewCursor, 0);
  keys(ui, "\b"); assert.equal((ui as any).currentTab, 0);
  keys(ui, "\f"); assert.equal((ui as any).currentTab, 1);
  keys(ui, "\u0014"); assert.equal((ui as any).currentTab, 0);
  keys(ui, "\u001c");
  assert.match(ui.render(240).join("\n"), /ctrl\+x cancel/);
  keys(ui, "\u001b"); assert.equal(result(), undefined);
  keys(ui, "\u0018"); assert.equal(result()?.cancelled, true);
});

test("configured editor actions retain drafts, multiline input, focus and note editing", () => {
  const kb = new KeybindingsManager(TUI_KEYBINDINGS, {
    "tui.select.cancel": "ctrl+x", "tui.input.submit": "ctrl+s",
    "tui.input.newLine": "ctrl+n", "tui.editor.cursorLeft": "ctrl+l",
  });
  // Pi installs the same manager for its native Editor; production never replaces it.
  const previous = getKeybindings();
  setKeybindings(kb);
  try {
    const questions = sanitizeQuestions([{ header: "Q", tab: "x", options: [{ label: "A" }, { label: "B" }] }]);
    const { ui, result } = panel(questions, kb);
    ui.focused = true;
    keys(ui, "\u001b[B", "\u001b[B", " ", "ab", "\f", "Z", "\u000e", "tail");
    ui.render(240);
    assert.equal((ui as any).tabs[0].editor.focused, true);
    assert.match(ui.render(240).join("\n"), /ctrl\+x back to options · ctrl\+s submit/);
    keys(ui, "\u0018"); assert.equal((ui as any).tabs[0].inputMode, false);
    keys(ui, " ", "\u0013"); assert.equal((ui as any).currentTab, 1);
    keys(ui, "\u001b[B", " ", "note", "\u0018");
    assert.equal((ui as any).messageEditing, false);
    keys(ui, " "); ui.render(240);
    assert.equal((ui as any).messageEditor.focused, true);
    assert.match(ui.render(240).join("\n"), /ctrl\+x back to review · ctrl\+s save note/);
    keys(ui, "\u0013", "\r");
    assert.equal(result()?.message, "note");
    assert.equal((result()?.answers[0] as any).text, "aZ\ntailb");
  } finally { setKeybindings(previous); }
});

test("disabled standard actions do not retain hard-coded fallbacks", () => {
  const kb = new KeybindingsManager(TUI_KEYBINDINGS, {
    "tui.select.down": [], "tui.select.confirm": [], "tui.select.cancel": [],
  });
  const { ui, result } = panel(makeQuestions(), kb);
  keys(ui, "\u001b[B", "\r", "\u001b", "\u0003");
  assert.equal((ui as any).tabs[0].cursor, 0);
  assert.equal((ui as any).currentTab, 0);
  assert.equal(result(), undefined);
  assert.match(ui.render(240).join("\n"), /\(unbound\) confirm/);
});

test("F1 Tab commits edited multi-select instead of old selection", () => {
  const { ui, result } = panel();
  keys(ui, " ", "\r", "\u001b[D", " ", "\u001b[B", " ", "\t", "\r");
  assert.deepEqual(result()?.answers[0], { id: "question-1", tab: "x", kind: "multi", options: ["B"] });
});
for (const optional of [false, true]) test(`F1 clearing committed checks optional=${optional}`, () => {
  const { ui, result } = panel(makeQuestions(optional));
  keys(ui, " ", "\r", "\u001b[D", " ", "\t");
  if (!optional) { assert.equal((ui as any).currentTab, 0); assert.equal((ui as any).answers.size, 0); }
  else { keys(ui, "\r"); assert.equal(result()?.answers[0]?.kind, "skipped"); }
});
test("F2 narrow question, review, editors and result rows fit", () => {
  const { ui } = panel();
  rowsFit(ui);
  keys(ui, "\u001b[B", "\u001b[B", "\r"); rowsFit(ui);
  (ui as any).handleSubmit(0, "answer");
  keys(ui, "\t"); assert.equal((ui as any).currentTab, 1); rowsFit(ui);
  keys(ui, "\u001b[B", " "); assert.equal((ui as any).messageEditing, true); rowsFit(ui);
  const questions = makeQuestions();
  const view = new AskUserResultView(questions, { questions, answers: [{ id: questions[0].id, tab: "x", kind: "custom", text: "long answer here" }], cancelled: false, message: "long note here" }, theme);
  view.setExpanded(true); rowsFit(view);
});
test("F3 multiline/control display does not alter serialized custom answer or note", () => {
  const questions = sanitizeQuestions([{ header: "one\ntwo\r\t\u0007", tab: "x", options: [{ label: "A\nB" }, { label: "C" }] }]);
  const { ui, result } = panel(questions);
  rowsFit(ui);
  keys(ui, "\u001b[B", "\u001b[B", "\r");
  (ui as any).handleSubmit(0, "custom\nanswer\t\u0007");
  (ui as any).handleMessageSubmit("note\ntext\t\u0007");
  rowsFit(ui); keys(ui, "\r");
  const payload: any = buildAskUserJsonPayload(questions, result()!);
  assert.equal(payload.answers[0].custom, "custom\nanswer\t\u0007");
  assert.equal(payload.message, "note\ntext\t\u0007");
  const view = new AskUserResultView([{ id: questions[0].id, tab: "x", header: "raw\nheader\u0007" }], result()!, theme);
  rowsFit(view); view.setExpanded(true); rowsFit(view);
  assert.ok(!view.render(80).join("").includes("\u0007"));
});
test("F4 duplicate suffix never collides with literal tab", () => {
  const questions = ["x", "x", "x-2", "x", "x-3"].flatMap(tab => sanitizeQuestions([{ header: "q", tab, options: [] }])).map((q, i) => ({ ...q, id: String(i) }));
  const payload: any = buildAskUserJsonPayload(questions, { questions, cancelled: false, answers: questions.map(q => ({ id: q.id, tab: q.tab, kind: "skipped" })) });
  assert.equal(new Set(payload.answers.map((a: any) => a.tab)).size, questions.length);
  assert.equal(payload.answers[2].tab, "x-2");
  assert.equal(payload.answers[4].tab, "x-3");
});
