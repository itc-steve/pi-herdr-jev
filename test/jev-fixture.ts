import type { RoutingContext } from "../src/herd/jev.ts";

export const preferenceAnswer = (names: string[], choice = "AUTO") => ({
  type: "choice", choice, confidence: 1,
  probabilities: Object.fromEntries(["AUTO", ...names].map(name => [name, Number(name === choice)])),
});

/** Synthetic classifier boundary only; inherited tests still exercise the real admission/executor. */
export function routingFixture(names: string[], choose: (task: string) => string = () => names[0]!) {
  return {
    hasUI: false, ui: {}, localModelProbe: () => true, modelRegistry: {
      findOfType: () => ({ provider: "typesafe", id: "jev-latest" }),
      classify: async (_model: unknown, request: { state: { task: string; workers?: Array<{ name: string }> }; questions: { preference?: unknown; worker?: { criteria: Record<string, string> } } }) => {
        const stateNames = request.state.workers?.map((w) => w.name) ?? names;
        const choiceNames = Object.keys(request.questions?.worker?.criteria ?? {});
        const wanted = choose(request.state.task);
        const worker = choiceNames.includes(wanted) ? wanted : choiceNames[0] ?? wanted;
        return { stopReason: "stop", answers: {
          ...(request.questions.preference ? { preference: preferenceAnswer(stateNames) } : {}),
          sensitive: { type: "bool", probability: 0.01 },
          ...(choiceNames.length === 0 ? {} : { worker: { type: "choice", choice: worker, confidence: 0.99,
            probabilities: Object.fromEntries(choiceNames.map(name => [name, name === worker ? 1 : 0])) } }),
        } };
      },
    },
  } as unknown as RoutingContext;
}
