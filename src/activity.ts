import { executor, observation } from "./source.ts";
import type { PluginEvents } from "orca/host";
import { createHash } from "node:crypto";

export type Event = PluginEvents["agent.status.changed"];
export type Outcome = "success" | "failure" | "cancellation" | "interruption";
export type Interval = {
  pane: string;
  start: number;
  end: number;
  outcome: Outcome;
};
export const hash = (...parts: unknown[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");

export const activityId = ({ pane, start }: Interval) =>
  hash("orca.activity.v1", pane, start);

// Keep the boundary here. Even queued events must contain no title, resume id or body.
export function sanitize(event: Event) {
  const { paneKey, mainAgent: agent, receivedAt, state } = event;
  if (
    typeof paneKey !== "string" ||
    !paneKey.trim() ||
    paneKey.length > 2048 ||
    !Number.isSafeInteger(receivedAt) ||
    receivedAt <= 0 ||
    receivedAt > Number(2n ** 64n / 1000000n)
  )
    return;
  const pane = hash("pane", paneKey);
  const at = agent?.stateStartedAt;
  if (
    !agent ||
    !at ||
    !Number.isSafeInteger(at) ||
    at < 1 ||
    at > receivedAt ||
    agent.state !== state
  ) {
    // An ambiguous terminal event still separates consecutive windows.
    if (state === "done" || agent?.state === "done")
      return { pane, state: "done" as const, at: receivedAt };
    return;
  }
  const result = agent.outcome;
  const outcome: Outcome | undefined =
    result === "success" ||
    result === "failure" ||
    result === "cancellation" ||
    result === "interruption"
      ? result
      : undefined;
  return { pane, state, at, outcome };
}
export type Change = NonNullable<ReturnType<typeof sanitize>>;

// Explicit absence is an observation. Launch and input hints alone prove neither field.
export function paneSignals(agent: unknown, task: unknown) {
  return executor(agent) === "unknown" && observation(task) === "unknown"
    ? (["metrics"] as const)
    : (["traces", "metrics"] as const);
}
