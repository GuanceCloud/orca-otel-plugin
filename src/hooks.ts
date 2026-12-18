import type { OrcaWorkerApi } from "orca/worker";
import { hash } from "./activity.ts";
import { executor, identifier } from "./source.ts";

export function inputKind(value: unknown) {
  return value === "driving" || value === "launch" || value === "orchestration"
    ? value
    : undefined;
}
export type Hint = {
  inputKind?: ReturnType<typeof inputKind>;
  launched?: true;
};
type Pending = Hint & { at: number; agent: string; ambiguous: boolean };

// A hook observes an attempt only. Never read prompt, command or env, or
// return a decision. Retain a bounded, one-use hint for the same terminal.
export function hooks(orca: OrcaWorkerApi, enabled: () => boolean) {
  const recent = new Map<string, Pending>();
  const lifetime = 5000;
  function note(
    terminal: unknown,
    agent: unknown,
    kind?: unknown,
    launch = false,
  ) {
    if (!enabled() || !identifier(terminal)) return;
    const key = hash("terminal", terminal);
    const now = Date.now();
    const previous = recent.get(key);
    const type = executor(agent);
    const prior =
      previous && now >= previous.at && now - previous.at <= lifetime
        ? previous
        : undefined;
    const hint: Pending = prior ?? { at: now, agent: type, ambiguous: false };
    if (hint.agent !== "unknown" && type !== "unknown" && hint.agent !== type)
      hint.ambiguous = true;
    if (hint.agent === "unknown") hint.agent = type;
    if (launch) {
      if (prior) hint.ambiguous = true;
      hint.launched = true;
    } else {
      if (hint.inputKind || !inputKind(kind)) hint.ambiguous = true;
      hint.inputKind = inputKind(kind);
    }
    recent.set(key, hint);
    if (recent.size > 256) recent.delete(recent.keys().next().value!);
  }
  const launch = orca.hooks?.on("agent.launch.before", (event) => {
    try {
      note(event.terminalId, event.agent, undefined, true);
    } catch {
      /* Always continue. */
    }
  });
  const prompt = orca.hooks?.on("agent.prompt.before", (event) => {
    try {
      note(event.terminalId, event.agent, event.inputKind);
    } catch {
      /* Always continue. */
    }
  });
  return {
    take(terminal: unknown, at: number): Hint | undefined {
      if (!identifier(terminal)) return;
      const key = hash("terminal", terminal);
      const hint = recent.get(key);
      if (!hint || at < hint.at) return;
      recent.delete(key);
      if (
        hint.ambiguous ||
        at - hint.at > lifetime ||
        Date.now() - hint.at > lifetime
      )
        return;
      return { inputKind: hint.inputKind, launched: hint.launched };
    },
    clear() {
      recent.clear();
    },
    dispose() {
      launch?.dispose();
      prompt?.dispose();
      recent.clear();
    },
  };
}
