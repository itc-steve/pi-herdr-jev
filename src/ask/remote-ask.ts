/** Ovis's existing @eko24ive/pi-ask v1 event contract; no transport of our own. */
import { randomUUID } from "node:crypto";
import { isCommandApproval } from "./herdr-attention.ts";
import type { Answer, AskUserResult, Question } from "./types.ts";

export const PI_ASK_EVENTS = {
  started: "@eko24ive/pi-ask:started",
  completed: "@eko24ive/pi-ask:completed",
  submit: "@eko24ive/pi-ask:submit",
  submitResult: "@eko24ive/pi-ask:submit-result",
} as const;

type EventBus = {
  on(name: string, handler: (data: unknown) => void): () => void;
  emit(name: string, data: unknown): void;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const optionValue = (index: number): string => `option-${index + 1}`;

function parseAnswers(questions: Question[], raw: unknown): AskUserResult | string {
  if (!isRecord(raw) || Object.keys(raw).some((id) => !questions.some((q) => q.id === id))) {
    return "Answers must be an object keyed by the displayed question IDs.";
  }
  const answers: Answer[] = [];
  for (const q of questions) {
    const rawAnswer = Object.hasOwn(raw, q.id) ? raw[q.id] : {};
    if (!isRecord(rawAnswer)) return "Each answer must be an object.";
    const { values = [], customText } = rawAnswer;
    if (!Array.isArray(values) || values.some((value) => typeof value !== "string" || !q.options.some((_, i) => optionValue(i) === value))
      || new Set(values).size !== values.length) return "Choose only the displayed option values, without duplicates.";
    if (customText !== undefined && (typeof customText !== "string" || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(customText))) {
      return "Custom text must be a string without terminal control characters.";
    }
    const custom = (customText as string | undefined)?.trim() || undefined;
    if (!q.multiSelect && (values.length > 1 || (values.length > 0 && custom))) return "This question takes one choice or custom text, not both.";
    if (values.length === 0 && !custom) {
      if (q.allowSkip === false) return `Answer required: ${q.header}`;
      answers.push({ id: q.id, tab: q.tab, kind: "skipped" });
      continue;
    }
    const labels = values.map((value) => q.options.find((_, i) => optionValue(i) === value)!.label);
    const identity = { id: q.id, tab: q.tab };
    if (q.multiSelect) answers.push({ ...identity, kind: "multi", options: labels, ...(custom ? { custom } : {}) });
    else if (custom) answers.push({ ...identity, kind: "custom", text: custom });
    else answers.push({ ...identity, kind: "single", option: labels[0]! });
  }
  return { questions, answers, cancelled: false };
}

export function createRemoteAsk(events: EventBus) {
  const flows = new Map<string, { questions: Question[]; finish(result: AskUserResult): void }>();
  let disposed = false;
  const unsubscribe = events.on(PI_ASK_EVENTS.submit, (data) => {
    const request = isRecord(data) ? data : {};
    const reply = (ok: boolean, error?: string, message?: string) => events.emit(PI_ASK_EVENTS.submitResult, {
      version: 1, requestId: request.requestId, flowId: request.flowId, ok, ...(ok ? {} : { error, message }),
    });
    const response = request.response;
    if (request.version !== 1 || typeof request.requestId !== "string" || !request.requestId
      || typeof request.flowId !== "string" || !request.flowId || !isRecord(response)
      || !(response.kind === "cancel" || (response.kind === "answer" && response.mode === "submit"))) {
      reply(false, "invalid_request", "Expected a v1 submit or cancel request with requestId and flowId.");
      return;
    }
    const flow = flows.get(request.flowId);
    if (!flow) {
      reply(false, "flow_not_found", "Ask flow is not active.");
      return;
    }
    const result = response.kind === "cancel"
      ? { questions: flow.questions, answers: [], cancelled: true }
      : parseAnswers(flow.questions, response.answers);
    if (typeof result === "string") {
      reply(false, "invalid_answer", result);
      return;
    }
    flow.finish(result);
    reply(true);
  });

  return {
    async run(
      toolCallId: string,
      questions: Question[],
      runPanel: (signal: AbortSignal, onResult: (result: AskUserResult) => void) => Promise<AskUserResult>,
      signal?: AbortSignal,
    ): Promise<AskUserResult> {
      const cancelled: AskUserResult = { questions, answers: [], cancelled: true };
      if (disposed || signal?.aborted) return cancelled;
      const flowId = `pi-ask-complete-${randomUUID()}`;
      const controller = new AbortController();
      let settled = false;
      let resolve!: (result: AskUserResult) => void;
      let reject!: (error: unknown) => void;
      const outcome = new Promise<AskUserResult>((yes, no) => { resolve = yes; reject = no; });
      const finish = (result: AskUserResult, error?: unknown) => {
        if (settled) return;
        settled = true;
        flows.delete(flowId);
        controller.abort();
        events.emit(PI_ASK_EVENTS.completed, { version: 1, flowId, toolCallId, cancelled: result.cancelled });
        if (error !== undefined) reject(error);
        else resolve(result);
      };
      const abort = () => finish(cancelled);
      flows.set(flowId, { questions, finish });
      signal?.addEventListener("abort", abort, { once: true });
      let panelTask: Promise<void> | undefined;
      try {
        events.emit(PI_ASK_EVENTS.started, {
          version: 1, flowId, toolCallId, source: "ask_user", title: "Ask User", createdAt: Date.now(),
          questions: questions.map((q) => ({
            id: q.id, label: q.displayTab,
            // Ovis collapses whitespace in plain questions. Mark command breaks and preserve indentation.
            prompt: isCommandApproval(q) && q.prompt
              ? `${q.header}\n\n${q.prompt.replace(/ {2,}/g, spaces => "\u00a0".repeat(spaces.length)).replaceAll("\n", " ↵\n")}`
              : [q.header, q.prompt].filter(Boolean).join("\n\n"),
            type: q.multiSelect ? "multi" : "single", required: q.allowSkip === false,
            options: q.options.map((option, i) => ({ ...option, value: optionValue(i) })),
          })),
        });
        if (!settled) {
          panelTask = Promise.resolve(runPanel(controller.signal, finish)).then(
            (result) => finish(result), (error) => finish(cancelled, error),
          );
        }
        return await outcome;
      } catch (error) {
        finish(cancelled);
        throw error;
      } finally {
        signal?.removeEventListener("abort", abort);
        // The custom UI must restore the editor and clear Herdr attention before execute returns.
        await panelTask;
      }
    },
    dispose() {
      disposed = true;
      for (const flow of flows.values()) flow.finish({ questions: flow.questions, answers: [], cancelled: true });
      unsubscribe();
    },
  };
}
