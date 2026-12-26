/**
 * ask_user tool — multi-question bottom panel the LLM can call.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { isSudoTicket, type registerOvisSudo } from "../herdr/sudo.ts";
import {
  AskUserParams,
  AskUserResultView,
  buildAskUserJsonPayload,
  runAskUserPanel,
  sanitizeQuestions,
  type AskUserResult,
} from "./ask-user-panel.ts";
import { errorResult } from "./helpers.ts";
import { createRemoteAsk } from "./remote-ask.ts";

const ASK_USER_DESCRIPTION =
  "Ask the user one or more questions with selectable options. " +
  "ALWAYS prefer this tool over plain-text multiple-choice questions when you need a decision, preference, or confirmation. " +
  "Supports single-select and multi-select. Every question includes a 'Type something.' row for free-form answers. " +
  "Use for clarifying requirements, picking between distinct paths, or confirming decisions. " +
  "Pass 2–4 options per question with short labels and descriptions. " +
  "Result JSON: { cancelled, answers: [{ tab, answer|custom|answers|skipped }], message? }.";

const ASK_USER_PROMPT_GUIDELINES = [
  "Use ask_user whenever you need the user to choose between options, confirm a decision, or answer a clarifying question (including blocked herd routing). Do not present multiple-choice questions as plain text when ask_user is available.",
];

const NOOP_EVENTS = { on: () => () => {}, emit: () => {} };

export function registerAskUser(pi: ExtensionAPI, approveSudo?: ReturnType<typeof registerOvisSudo>["approve"]): { dispose(): void } {
  const remote = createRemoteAsk(pi.events ?? NOOP_EVENTS);
  pi.on("session_shutdown", () => remote.dispose());
  pi.registerTool<typeof AskUserParams, AskUserResult | { exitCode: number }>({
    name: "ask_user",
    label: "Ask User",
    description: ASK_USER_DESCRIPTION,
    promptSnippet: "Ask the user structured questions with selectable options and free-form input",
    promptGuidelines: ASK_USER_PROMPT_GUIDELINES,
    parameters: AskUserParams,
    executionMode: "sequential",

    async execute(toolCallId, params, signal, _onUpdate, ctx) {
      if (!ctx.hasUI) {
        return errorResult("Error: UI not available (running in non-interactive mode)");
      }
      if (params.questions.length === 0) {
        return errorResult("Error: No questions provided");
      }

      const ticket = params.questions[0]?.header;
      if (isSudoTicket(ticket)) {
        if (!approveSudo) throw new Error("Sudo unavailable. Nothing ran.");
        return approveSudo(toolCallId, ticket, signal, ctx, remote);
      }
      const questions = sanitizeQuestions(params.questions);
      const result = await remote.run(toolCallId, questions,
        (panelSignal, onResult) => runAskUserPanel(ctx, questions, panelSignal, onResult), signal);
      const payload = buildAskUserJsonPayload(questions, result);

      return {
        content: [{ type: "text", text: JSON.stringify(payload) }],
        details: result,
      };
    },

    renderResult(result, options, theme, context) {
      if (isSudoTicket(context.args?.questions?.[0]?.header)) {
        const status = result.content[0];
        return new Text(status?.type === "text" ? status.text : "", 0, 0);
      }
      const questions = (context.args?.questions ?? []).map(
        (question: { header: string; tab: string }, index: number) => ({
          ...question,
          id: `question-${index + 1}`,
        }),
      );
      const raw = (result.details ?? {}) as Partial<AskUserResult>;
      const details: AskUserResult = {
        questions: raw.questions ?? [],
        answers: raw.answers ?? [],
        cancelled: raw.cancelled ?? true,
        message: raw.message,
      };
      const comp =
        context.lastComponent instanceof AskUserResultView
          ? context.lastComponent
          : new AskUserResultView(questions, details, theme);
      comp.setExpanded(options.expanded);
      return comp;
    },
  });
  return { dispose: () => remote.dispose() };
}
