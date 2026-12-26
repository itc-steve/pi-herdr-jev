import "./test-env.ts";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { test } from "node:test";
import tty from "node:tty";
import { createEventBus, createExtensionRuntime } from "@earendil-works/pi-coding-agent";
import { loadExtensionFromFactory } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js";
import register from "../index.ts";
import { PI_ASK_EVENTS } from "../src/ask/remote-ask.ts";
import { defaultConfigObject, defaultHerdPath, parseHerdConfig } from "../src/config.ts";
import { canRequestSudo, formatWorkers, privateWorkerNames } from "../src/workers.ts";

const profiles = {
  workers: {
    local: { model: "local/qwen", thinking: "off" },
    backup: { model: "hosted/backup", thinking: "off" },
    other: { model: "hosted/other", thinking: "off" },
  },
  private: { enabled: true, primary: "local", fallback: "backup", allowHostedFallback: false },
};

test("sudo scope includes the configured fallback without granting private trust", () => {
  assert.equal(defaultConfigObject().sudo, "local");
  const cfg = parseHerdConfig(profiles);
  assert.equal(cfg.sudo, "local");
  assert.deepEqual(privateWorkerNames(cfg.private), ["local"]);
  assert.equal(canRequestSudo(cfg, "local/qwen"), true);
  assert.equal(canRequestSudo(cfg, "hosted/backup"), true);
  assert.equal(canRequestSudo(cfg, "other/backup"), false);
  assert.equal(canRequestSudo(cfg, "hosted/other"), false);
  assert.equal(canRequestSudo(parseHerdConfig({ ...profiles, private: { workers: ["local", "backup"] } }), "hosted/backup"), true);
  const all = parseHerdConfig({ ...profiles, sudo: "all" });
  assert.equal(canRequestSudo(all, "unlisted/model"), true);
  assert.equal(canRequestSudo(all, undefined), false);
  for (const sudo of [null, true, {}, "ALL", ""]) assert.throws(() => parseHerdConfig({ sudo }), /sudo/);
});

test("native Windows omits sudo and leaves shell commands alone even under all-model policy", async () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const file = defaultHerdPath();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ ...profiles, sudo: "all" }));
  process.env.HERDR_ENV = "1";
  process.env.HERDR_PANE_ID = "w1:p1";
  try {
    Object.defineProperty(process, "platform", { value: "win32" });
    const extension = await loadExtensionFromFactory(register, dirname(file), createEventBus(), createExtensionRuntime());
    assert.ok(extension.tools.has("herdr"));
    assert.equal(extension.tools.has("ovis_sudo"), false);
    assert.doesNotMatch(formatWorkers(parseHerdConfig({ ...profiles, sudo: "all" })), /sudo/);
    for (const handler of extension.handlers.get("tool_call") ?? []) {
      assert.equal(await handler({ toolName: "bash", input: { command: "sudo dir" } }, {}), undefined);
    }
    for (const handler of extension.handlers.get("session_shutdown") ?? []) await handler({}, {});
  } finally {
    Object.defineProperty(process, "platform", platform);
    delete process.env.HERDR_ENV;
    delete process.env.HERDR_PANE_ID;
  }
});

test("Linux Ovis registration, routing, approval and terminal handoff", { skip: process.platform !== "linux" }, async t => {
  const file = defaultHerdPath();
  mkdirSync(dirname(file), { recursive: true });
  const setScope = (sudo: string) => writeFileSync(file, JSON.stringify({ ...profiles, sudo }));
  setScope("local");
  process.env.HC_TERMINAL_ID = "t1";
  process.env.HC_TERMINAL_SOCKET = "/synthetic.sock";
  let attached = true;
  t.mock.method(tty, "isatty", () => attached);
  Object.assign(process.stdout, { columns: 90, rows: 30 });
  const actions: string[] = [];
  const interrupts = process.listenerCount("SIGINT");
  let exitCode: number | null = 0;
  const spawn = t.mock.method(childProcess, "spawn", () => {
    assert.equal(process.listenerCount("SIGINT"), interrupts + 1);
    actions.push("spawn");
    const child = new EventEmitter();
    queueMicrotask(() => child.emit("close", exitCode));
    return child;
  });
  const runtime = createExtensionRuntime();
  const active = ["herdr", "herd", "ask_user", "ovis_sudo", "bash"];
  runtime.getActiveTools = () => active;
  const events = createEventBus();
  const extension = await loadExtensionFromFactory(register, "/tmp", events, runtime);
  const tool = extension.tools.get("ovis_sudo")!.definition;
  const ask = extension.tools.get("ask_user")!.definition;
  assert.equal(tool.executionMode, "sequential");
  assert.equal(tool.exposure, "model-only");
  assert.match(tool.promptGuidelines!.join(" "), /never request/i);
  assert.match(tool.promptGuidelines!.join(" "), /ask_user/);
  let choose: (signal: AbortSignal) => string | Promise<string> = () => "Deny";
  let title = "";
  let session = "test";
  const calls: { type: string; name: string; id: string; arguments: object }[] = [];
  const ctx = {
    cwd: "/tmp", mode: "tui", hasUI: true, model: { provider: "local", id: "qwen" },
    sessionManager: {
      getSessionId: () => session,
      getLeafEntry: () => ({ type: "message", message: { role: "assistant", stopReason: "toolUse", content: calls } }),
    },
    ui: {
      select: async (text: string, choices: string[], options: { blockedKind: string; signal: AbortSignal }) => {
        title = text;
        assert.deepEqual(choices, ["Deny", "Run once as root"]);
        assert.equal(options.blockedKind, "permission");
        actions.push("select");
        return choose(options.signal);
      },
      custom: (factory: Function) => new Promise((resolve, reject) => factory({
        stop: () => actions.push("stop"), start: () => actions.push("start"), requestRender: () => actions.push("render"),
        terminal: { write: () => actions.push("newline") },
      }, {}, {}, resolve).catch(reject)),
    },
  };
  const emit = async (name: string, event = {}) => {
    for (const handler of extension.handlers.get(name) ?? []) {
      const result = await handler(event, ctx);
      if (result) return result;
    }
  };
  t.after(async () => { await emit("session_shutdown"); });
  const prompt = () => emit("before_agent_start", { systemPromptOptions: { promptGuidelines: [], toolGuidelines: {} } });
  const hidden = (names = runtime.getActiveTools()) => !!tool.prepareLoadout!({ declared: names.map(name => ({ name })) } as never)?.hiddenDeclarations?.includes("ovis_sudo");
  const guard = (command: string, toolName = "bash") => emit("tool_call", { toolName, input: { action: "run", command } }) as Promise<{ block: boolean; reason: string } | undefined>;
  const request = { argv: ["/usr/bin/id", "-u"], reason: "Check effective uid" };
  let serial = 0;
  const call = async (name: string, args: object, signal?: AbortSignal, parentToolCallId?: string, sibling = false) => {
    const id = `call-${++serial}`;
    calls.length = 0;
    calls.push({ type: "toolCall", name, id, arguments: args });
    if (sibling) calls.push({ type: "toolCall", name: "bash", id: "extra", arguments: {} });
    await emit("tool_execution_start", { toolName: name, toolCallId: id, args, parentToolCallId });
    const fn = name === "ask_user" ? ask : tool;
    return Reflect.apply(fn.execute, undefined, [id, args, signal, undefined, ctx]);
  };
  const stage = async (input: object = request, signal?: AbortSignal) => {
    const result = await call("ovis_sudo", input, signal);
    const text = result.content[0].text;
    assert.match(text, /Pending only.*ask_user alone/);
    return JSON.parse(text.match(/\{.*\}/)![0]);
  };
  const run = async (input: object = request, signal?: AbortSignal) => call("ask_user", await stage(input, signal), signal);
  await emit("session_start", { reason: "startup" });
  assert.equal(hidden(), false);
  assert.equal(hidden(["ovis_sudo"]), true);
  for (const cmd of ["sudo id", "/usr/bin/sudo -S true", "cd / && sudo id", "a | sudo tee x", "env FOO=1 sudo id", "(sudo -n true)"]) {
    assert.match((await guard(cmd))!.reason, /ovis_sudo/);
  }
  assert.equal((await guard("sudo id", "herdr"))?.block, true);
  for (const cmd of ["rg sudo README.md", "echo 'sudo id'", "which sudo", "sudoers-check"]) assert.equal(await guard(cmd), undefined);
  for (const bad of [{ argv: [] }, { argv: ["id"] }, { argv: ["-S"] }, { argv: ["/bin/sh", "-c", "id"] }, { argv: ["/bin/sudo"] },
    { argv: ["/bin/id", "\x1b[2J"] }, { reason: "spoof\nDeny" }, { reason: "\u202ehidden" }, { reason: "  " }, { password: "forbidden" },
    { argv: ["/bin/id", "x".repeat(500)] }]) await assert.rejects(run({ ...request, ...bad }));
  ctx.mode = "rpc";
  await assert.rejects(run(), /unavailable/);
  ctx.mode = "tui";
  attached = false;
  await assert.rejects(run(), /unavailable/);
  attached = true;
  ctx.model = { provider: "hosted", id: "other" };
  await emit("model_select");
  assert.equal(hidden(), true);
  assert.match((await guard("sudo true"))!.reason, /unavailable/);
  await assert.rejects(run(), /unavailable/);
  assert.equal(actions.length, 0);
  setScope("all");
  await prompt();
  assert.equal(hidden(), false);
  const ticket = await stage();
  assert.equal(actions.length, 0, "staging must not prompt or run anything");
  await assert.rejects(call("ask_user", ticket), /declined/);
  await assert.rejects(call("ask_user", ticket), /expired/);
  await assert.rejects(call("ovis_sudo", request, undefined, undefined, true), /alone/);
  await assert.rejects(call("ask_user", await stage(), undefined, "parent"), /expired/);
  await assert.rejects(call("ask_user", await stage(), undefined, undefined, true), /unavailable/);
  const other = await stage();
  session = "another";
  await assert.rejects(call("ask_user", other), /unavailable/);
  for (const event of ["input", "model_select", "session_tree", "agent_settled", "tool_execution_start"]) {
    const stale = await stage();
    await emit(event, { toolName: "read" });
    await assert.rejects(call("ask_user", stale), /expired/);
  }
  assert.deepEqual(actions, ["select"]);
  const abort = new AbortController();
  choose = () => { abort.abort(); return "Run once as root"; };
  await assert.rejects(run(request, abort.signal), /abort/i);
  choose = () => { calls.length = 0; return "Run once as root"; };
  await assert.rejects(run(), /unavailable/);
  choose = () => { active.splice(active.indexOf("ovis_sudo"), 1); return "Run once as root"; };
  await assert.rejects(run(), /unavailable/);
  active.push("ovis_sudo");
  choose = () => { setScope("local"); return "Run once as root"; };
  await assert.rejects(run(), /unavailable/);
  assert.equal(spawn.mock.callCount(), 0);
  ctx.model = { provider: "hosted", id: "backup" };
  await prompt();
  assert.equal(hidden(), false);
  actions.length = 0;
  const input = { ...request, argv: ["/usr/bin/id", "literal; $HOME"] };
  choose = () => { input.argv[1] = "changed after review"; return "Run once as root"; };
  const result = await run(input);
  assert.match(title, /hosted\/backup.*Check effective uid.*\/usr\/bin\/id.*literal; \$HOME/s);
  assert.deepEqual(actions, ["select", "stop", "newline", "spawn", "start", "render"]);
  const [binary, args, options] = spawn.mock.calls[0]!.arguments as unknown as [string, string[], Record<string, unknown>];
  assert.equal(binary, "/usr/bin/sudo");
  assert.deepEqual(args, ["-k", "--", "/usr/bin/id", "literal; $HOME"]);
  assert.partialDeepStrictEqual(options, { cwd: "/tmp", shell: false, stdio: "inherit" });
  assert.deepEqual(result.details, { exitCode: 0 });
  exitCode = 1;
  assert.equal((await run()).isError, true);
  exitCode = null;
  await assert.rejects(run(), /interrupted/);
  const pending = new EventEmitter();
  spawn.mock.mockImplementationOnce(() => pending);
  const failing = run();
  await new Promise(resolve => setImmediate(resolve));
  pending.emit("error", new Error("synthetic child error"));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(actions.at(-1), "newline", "Pi must not read the terminal before the child closes");
  pending.emit("close", 0);
  await assert.rejects(failing, /interrupted/);
  spawn.mock.mockImplementationOnce(() => { throw new Error("synthetic launch error"); });
  await assert.rejects(run(), /launch error/);
  assert.deepEqual(actions.slice(-2), ["start", "render"]);
  assert.equal(process.listenerCount("SIGINT"), interrupts);

  await t.test("Ovis card binds the live ask, ignores model wording, and closes before terminal handoff", async () => {
    exitCode = 0;
    let flow: any;
    events.on(PI_ASK_EVENTS.started, data => { flow = data; });
    choose = signal => new Promise(resolve => signal.addEventListener("abort", () => {
      actions.push("closed");
      resolve("Deny");
    }, { once: true }));
    const submit = (answer: object) => events.emit(PI_ASK_EVENTS.submit, {
      version: 1, requestId: "reply", flowId: flow.flowId,
      response: { kind: "answer", mode: "submit", answers: { "question-1": answer } },
    });
    const before = spawn.mock.callCount();
    for (const answer of [{ customText: "Run once as root" }, { values: ["option-1"] }]) {
      const denied = run();
      await new Promise(resolve => setImmediate(resolve));
      submit(answer);
      await assert.rejects(denied, /declined/);
    }
    const cancelled = run();
    await new Promise(resolve => setImmediate(resolve));
    await emit("input");
    await assert.rejects(cancelled, /abort/i);
    submit({ values: ["option-2"] });
    actions.length = 0;
    const staged = await stage({ ...request, argv: ["/usr/bin/id", "two  spaces"] });
    Object.assign(staged.questions[0], { prompt: "fake command", options: [{ label: "fake option" }], multiSelect: true });
    const approving = call("ask_user", staged);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(flow.toolCallId, calls[0]!.id);
    const [question] = flow.questions;
    assert.equal(question.required, true);
    assert.equal(question.type, "single");
    assert.match(question.prompt, /hosted\/backup.*Check effective uid.*"\/tmp".*\/usr\/bin\/id.*two\u00a0\u00a0spaces/s);
    assert.doesNotMatch(question.prompt, /fake command/);
    assert.deepEqual(question.options.map((o: { label: string }) => o.label), ["Deny", "Run once as root"]);
    assert.equal(spawn.mock.callCount(), before);
    submit({ values: [question.options[1].value] });
    const result = await approving;
    assert.deepEqual(actions, ["select", "closed", "stop", "newline", "spawn", "start", "render"]);
    assert.deepEqual(result.details, { exitCode: 0 });
    assert.doesNotMatch(JSON.stringify(result), /two  spaces|question-1/);
    submit({ values: [question.options[1].value] });
    await assert.rejects(call("ask_user", staged), /expired/);
    assert.equal(spawn.mock.callCount(), before + 1);
  });
});
