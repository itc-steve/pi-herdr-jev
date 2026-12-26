import childProcess from "node:child_process";
import { randomUUID } from "node:crypto";
import { basename, isAbsolute } from "node:path";
import tty from "node:tty";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { createRemoteAsk } from "../ask/remote-ask.ts";
import { loadHerdConfig } from "../config.ts";
import { hasPrivateMarker, redactForCloud } from "../private.ts";
import { canRequestSudo } from "../workers.ts";

const params = Type.Object({
  argv: Type.Array(Type.String({ maxLength: 512 }), {
    minItems: 1, maxItems: 32,
    description: 'Absolute executable and literal arguments, e.g. ["/usr/bin/id", "-u"]. No sudo prefix, shell or secrets.',
  }),
  reason: Type.String({ minLength: 1, maxLength: 120, description: "Why this one command needs root. No secrets." }),
}, { additionalProperties: false });

// shortcut: recognize direct invocations, not arbitrary shell code; use OS isolation for enforcement.
const directSudo = /(?:^|[\n;&|(`])\s*(?:(?:command|exec|env|then|do|if|!|[A-Za-z_]\w*=\S*)\s+)*(?:\/(?:usr\/)?bin\/)?sudo(?:edit)?(?=$|[\s;&|)<>])/;
const denied = "Sudo unavailable for this model or terminal. Stop; never ask for a password or try another route.";
const runOnce = "Run once as root";

export function isSudoTicket(header: unknown): header is string {
  return typeof header === "string" && /^Ovis sudo [0-9a-f-]{36}$/.test(header);
}

function soleCall(ctx: ExtensionContext, name: string, id: string) {
  const entry = ctx.sessionManager.getLeafEntry();
  if (entry?.type !== "message" || entry.message.role !== "assistant" || entry.message.stopReason !== "toolUse") return;
  const calls = entry.message.content.filter(part => part.type === "toolCall");
  return calls.length === 1 && calls[0]!.name === name && calls[0]!.id === id ? calls[0] : undefined;
}

function hasTerminal(ctx: ExtensionContext) {
  return ctx.mode === "tui" && ctx.hasUI && tty.isatty(0) && tty.isatty(1) && tty.isatty(2);
}

export function registerOvisSudo(pi: ExtensionAPI, eligibleModel: () => string | undefined) {
  let interactive = false;
  pi.on("session_start", (_event, ctx) => { interactive = hasTerminal(ctx); });

  // Ovis binds a card only to an open, top-level ask_user on the live branch.
  let pending: {
    ticket: string; session: string; model: string; cwd: string; argv: string[]; title: string;
    cancel: AbortController; askId?: string;
  } | undefined;
  function clear() {
    pending?.cancel.abort();
    pending = undefined;
  }
  pi.on("agent_settled", clear);
  pi.on("session_shutdown", clear);
  pi.on("session_tree", clear);
  pi.on("model_select", clear);
  pi.on("input", clear);
  pi.on("tool_execution_start", event => {
    if (!pending) return;
    if (event.toolName !== "ask_user" || event.parentToolCallId || pending.askId
      || event.args?.questions?.[0]?.header !== pending.ticket) return clear();
    pending.askId = event.toolCallId;
  });

  function authorized(ctx: ExtensionContext, model: string | undefined): model is string {
    const active = pi.getActiveTools();
    return !!model && model === eligibleModel() && hasTerminal(ctx) && !!ctx.model
      && active.includes("ovis_sudo") && active.includes("ask_user")
      && model === `${ctx.model.provider}/${ctx.model.id}` && canRequestSudo(loadHerdConfig(), model);
  }

  pi.registerTool({
    name: "ovis_sudo", label: "Ovis sudo", exposure: "model-only", executionMode: "sequential",
    description: "Stage one local root command. Call the returned ask_user alone next for approval. The user authenticates directly to sudo in Ovis. Only exit status is returned.",
    promptSnippet: "Stage one local sudo command for human approval in Ovis.",
    promptGuidelines: [
      "When local root access is necessary, call ovis_sudo alone instead of bash sudo or herdr, then make the returned ask_user call alone next. Never request, supply or store a password. Do not retry a denial or uncertain result.",
    ],
    parameters: params,
    prepareLoadout: ({ declared }) => interactive && eligibleModel() && declared.some(tool => tool.name === "ask_user")
      ? undefined : { hiddenDeclarations: ["ovis_sudo"] },
    async execute(id, input, signal, _update, ctx) {
      signal?.throwIfAborted();
      const model = eligibleModel();
      if (!authorized(ctx, model)) throw new Error(denied);
      if (pending || !soleCall(ctx, "ovis_sudo", id)) throw new Error("Call ovis_sudo alone. Nothing ran.");
      if (!Value.Check(params, input) || !input.reason.trim()) throw new Error("Expected argv and a short reason only.");
      const [file, ...args] = input.argv;
      if (!file || !isAbsolute(file) || /^(?:sudo(?:edit)?|su|doas|pkexec|env|(?:ba|da|z|k|fi|c|tc)?sh)$/.test(basename(file))) {
        throw new Error("Supply the absolute executable directly, not sudo, a shell or a launcher.");
      }
      const argv = ["-k", "--", file, ...args];
      const cwd = ctx.cwd;
      const fields = [model, cwd, input.reason, ...argv];
      if (fields.some(s => /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(s) || hasPrivateMarker(s)) || redactForCloud(fields.join(" ")).count) {
        throw new Error("Unsafe sudo request: remove secrets, redaction markers and control characters.");
      }
      const title = `Root request: ${model}\nWhy: ${input.reason}\nIn: ${JSON.stringify(cwd)}\n/usr/bin/sudo ${argv.map(s => JSON.stringify(s)).join(" ")}`;
      checkSize(title);
      const ticket = `Ovis sudo ${randomUUID()}`;
      pending = { ticket, session: ctx.sessionManager.getSessionId(), model, cwd, argv, title, cancel: new AbortController() };
      const form = { questions: [{ header: ticket, tab: "Sudo", allowSkip: false, options: [{ label: "Cancel" }, { label: "Dismiss" }] }] };
      return {
        content: [{ type: "text", text: `Pending only. Call ask_user alone next with exactly ${JSON.stringify(form)}. Pi will show the command and return its status. Do not repeat ovis_sudo.` }],
        details: undefined,
      };
    },
  });

  function checkSize(title: string) {
    // The terminal must still show the whole request when Chat is unavailable.
    if (wrapTextWithAnsi(title, Math.max(1, process.stdout.columns - 2)).length > Math.min(8, process.stdout.rows - 12)) {
      throw new Error("Sudo request too long for review. Shorten it or enlarge the terminal.");
    }
  }

  async function approve(id: string, ticket: string, signal: AbortSignal | undefined, ctx: ExtensionContext, remote: ReturnType<typeof createRemoteAsk>) {
    const request = pending;
    if (!request || request.ticket !== ticket || request.askId !== id) {
      clear();
      throw new Error("Invalid or expired sudo request. Nothing ran.");
    }
    request.ticket = ""; // Consume before opening either UI.
    const { session, model, cwd, argv, title, cancel } = request;
    const valid = () => {
      const questions = soleCall(ctx, "ask_user", id)?.arguments.questions;
      return Array.isArray(questions) && questions.length === 1 && questions[0]?.header === ticket
        && session === ctx.sessionManager.getSessionId() && cwd === ctx.cwd && authorized(ctx, model);
    };
    try {
      if (!valid()) throw new Error(denied);
      checkSize(title);
      const review = signal ? AbortSignal.any([signal, cancel.signal]) : cancel.signal;
      const choices = ["Deny", runOnce];
      const question = {
        id: "question-1", tab: "Sudo", displayTab: "Sudo", header: "Root approval · Never enter a password here",
        prompt: title, options: choices.map(label => ({ label })), allowSkip: false,
        [Symbol.for("pi-herdr-jev.commandApproval")]: true,
      };
      const result = await remote.run(id, [question], async panelSignal => {
        const choice = await ctx.ui.select(title, choices, { signal: panelSignal, blockedKind: "permission" });
        return {
          questions: [question], cancelled: !choice,
          answers: choice ? [{ id: question.id, tab: question.tab, kind: "single", option: choice }] : [],
        };
      }, review);
      review.throwIfAborted();
      const [answer] = result.answers;
      if (result.cancelled || answer?.kind !== "single" || answer.option !== runOnce) {
        throw new Error("User declined sudo. Nothing ran. Do not retry.");
      }
      if (!valid()) throw new Error(denied);
    } finally {
      if (pending === request) clear();
    }

    const code = await ctx.ui.custom<number | null>(async (tui, _theme, _keys, done) => {
      signal?.throwIfAborted();
      // Ctrl+C reaches the whole foreground group. Let sudo handle it without killing Pi.
      const ignoreInterrupt = () => {};
      process.on("SIGINT", ignoreInterrupt);
      let status: number | null;
      try {
        tui.stop();
        // Leave the prompt on its own line and the terminal exclusively with sudo, never Pi's editor.
        tui.terminal.write("\r\n\x1b[J");
        const child = childProcess.spawn("/usr/bin/sudo", argv, {
          cwd, stdio: "inherit", shell: false, signal,
          env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", TERM: process.env.TERM, LANG: process.env.LANG },
        });
        // An abort may emit error before sudo has released the terminal. Always wait for close.
        status = await new Promise<number | null>(resolve => {
          let failed = false;
          child.on("error", () => { failed = true; });
          child.once("close", code => resolve(failed ? null : code));
        });
      } finally {
        process.off("SIGINT", ignoreInterrupt);
        tui.start();
        tui.requestRender(true);
      }
      done(status);
      return { render: () => [], invalidate() {} };
    });
    signal?.throwIfAborted();
    if (code == null) throw new Error("Sudo failed or was interrupted. Verify state; do not retry automatically.");
    return {
      content: [{ type: "text" as const, text: `sudo exited with status ${code}. Output stayed in the terminal.` }],
      details: { exitCode: code }, isError: code !== 0,
    };
  }

  function checkCommand(command: string, ctx: ExtensionContext) {
    if (!directSudo.test(command)) return;
    return { block: true, reason: authorized(ctx, eligibleModel())
      ? "Direct sudo blocked. Call ovis_sudo alone with argv and reason, then the returned ask_user alone. The user authenticates to sudo, never in chat."
      : denied };
  }
  return { checkCommand, approve };
}
