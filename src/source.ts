import { setTimeout, clearTimeout } from "node:timers";
import type { OrcaWorkerApi } from "orca/worker";
import type { Event } from "./activity.ts";

export function executor(value: unknown) {
  return value === "codex" || value === "antigravity" ? value : "unknown";
}

export function identifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 2048 &&
    !!value.trim() &&
    value === value.trim()
  );
}

export type Observation = "present" | "absent_at_snapshot";
export function observation(value: unknown) {
  return value === "present" || value === "absent_at_snapshot"
    ? value
    : "unknown";
}

// Only workspaceListId is documented as the public workspace.list identifier.
// Reserve slots until the underlying RPC settles, even after a timeout.
export function resolver(orca: OrcaWorkerApi) {
  let active = 0;
  return (
    event: Event,
    observe?: (type: string, task: Observation | undefined) => void,
  ) => {
    const state = observe ? "working" : "done";
    try {
      const { workspaceListId: workspaceId, terminalId, sessionId } = event;
      const at = event.mainAgent?.stateStartedAt;
      if (
        active >= 8 ||
        orca.api?.major !== 1 ||
        !Number.isSafeInteger(orca.api.minor) ||
        orca.api.minor < 10 ||
        !orca.grantedCapabilities.includes("agent:read") ||
        !identifier(event.workspaceId) ||
        !identifier(workspaceId) ||
        !identifier(terminalId) ||
        event.state !== state ||
        event.mainAgent?.state !== state ||
        !at
      )
        return;
      return async () => {
        if (active >= 8) return "unknown";
        active++;
        let timer: NodeJS.Timeout | undefined;
        try {
          const deadline = performance.now() + 100;
          const rows = Promise.resolve()
            .then(() => orca.host.call("agents.list", { workspaceId }))
            .finally(() => {
              active--;
            });
          const snapshot = await Promise.race([
            rows,
            new Promise<undefined>((resolve) => {
              timer = setTimeout(() => resolve(undefined), 100);
            }),
          ]);
          if (
            performance.now() > deadline ||
            !snapshot ||
            !Array.isArray(snapshot.agents) ||
            snapshot.agents.length > 1024
          )
            return "unknown";
          const matches = snapshot.agents.filter(
            (row) => row.terminalId === terminalId,
          );
          const row = matches[0];
          if (
            matches.length !== 1 ||
            row.state !== state ||
            row.stateStartedAt !== at ||
            (sessionId != null &&
              row.sessionId != null &&
              sessionId !== row.sessionId)
          )
            return "unknown";
          if (observe) {
            const task = row.task;
            observe(
              executor(row.agent),
              task === null
                ? "absent_at_snapshot"
                : task && typeof task === "object" && !Array.isArray(task)
                  ? "present"
                  : undefined,
            );
          }
          return executor(row.agent);
        } catch {
          return "unknown";
        } finally {
          clearTimeout(timer);
        }
      };
    } catch {
      return;
    }
  };
}
