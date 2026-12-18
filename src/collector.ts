import { query, reason, Unavailable } from "./launcher.ts";
import {
  key,
  content,
  normalize,
  localSettlement,
  validDispatch,
  type Workers,
  type Row,
} from "./dispatch.ts";
import type { Store } from "./store.ts";
import type { Config } from "./config.ts";

export function collector(
  w: Workers,
  store: Store,
  current: () => Config | undefined,
  report: (message: string, level?: "INFO") => void,
  flush: () => void,
  lookup = query,
) {
  let cursor: string | undefined, pending: Promise<void> | undefined;

  const historical = new Set<string>();
  const waiting = new Set<string>();
  let verified = false;
  let due = 0,
    closed = false,
    controller: AbortController | undefined;
  async function scan(signal: AbortSignal) {
    const active = () => !closed && !signal.aborted && current();
    const read = (...args: string[]) => {
      if (!active()) throw Error();
      return lookup(w, signal, args);
    };
    const since = store.discoveryStart();
    let tasks: Row[] = [],
      messages: Row[] = [],
      records: "unread" | "ready" | "failed" = "unread";
    async function page(after?: string) {
      const limit = after ? 10 : 20;
      const result = await read(
        "worker-list",
        "--limit",
        String(limit),
        ...(after ? ["--cursor", after] : []),
      );
      const rows = result.workers;
      if (
        result.scope?.source !== "all" ||
        result.scope.run != null ||
        !Array.isArray(rows) ||
        rows.length > limit ||
        (result.partialHostErrors != null &&
          (!Array.isArray(result.partialHostErrors) ||
            result.partialHostErrors.length !== 0)) ||
        (result.page?.hasMore && !rows.length) ||
        typeof result.page?.hasMore !== "boolean"
      )
        throw new Unavailable(
          "coverage incomplete: expected an unbound all-Runs page without host errors",
        );
      const next = result.page.hasMore ? result.page.nextCursor : undefined;
      if (
        result.page.hasMore &&
        (typeof next !== "string" ||
          !/^[^-\s\0][^\0\r\n]{0,1023}$/.test(next) ||
          next === after)
      )
        throw Error();
      return { rows, next };
    }
    // Refresh recent entries and advance independently through older Runs.
    // Never use a remembered id or an earlier pass as permission for worker-show.
    const head = await page();
    const rows = [...head.rows];
    const after = cursor ?? head.next;
    cursor = undefined;
    if (after) {
      try {
        const history = await page(after);
        rows.push(...history.rows);
        cursor = history.next;
      } catch (error) {
        if (error instanceof Unavailable) throw error;
        report("Worker history unavailable: restarting pagination");
      }
    }
    if (!verified) report("Worker discovery: all local Runs verified", "INFO");
    verified = true;
    // A dispatch-only lookup cannot disambiguate conflicting rows.
    const candidates = new Map<string, ReturnType<typeof localSettlement>>();
    for (const raw of rows) {
      if (!validDispatch(raw?.dispatchId)) continue;
      const candidate = localSettlement(raw);
      const prior = candidates.get(raw.dispatchId);
      if (
        candidates.has(raw.dispatchId) &&
        (!prior ||
          !candidate ||
          prior.taskId !== candidate.taskId ||
          prior.runId !== candidate.runId ||
          prior.workerState !== candidate.workerState ||
          prior.dispatchStatus !== candidate.dispatchStatus)
      ) {
        candidates.set(raw.dispatchId, undefined);
      } else candidates.set(raw.dispatchId, candidate);
    }
    for (const row of candidates.values()) {
      if (!row) continue;
      const { dispatchId: id, runId } = row;
      const token = runId + ":" + id;
      if (!active()) return;
      if (historical.has(token)) continue;
      if (store.dispatched(key(id), runId)) {
        // Rediscover a v0.1.2 queue even after its legacy settings were removed.
        store.register(runId);
        continue;
      }
      try {
        const show = await read("worker-show", "--dispatch", id);
        const d = normalize(show, row, w);
        if (!d) {
          report("Worker skipped: inconsistent dispatch");
          continue;
        }
        if (d.end < since) {
          if (historical.size >= 4096)
            historical.delete(historical.values().next().value!);
          historical.add(token);
          continue;
        }
        const c = active();
        if (!c) return;
        const creator = show.dispatch.creatorDispatchId;
        const recent = Date.now() - d.end < 60000;
        if (
          !d.worker.parentSpanId &&
          validDispatch(creator) &&
          creator !== row.dispatchId
        ) {
          const parent = store.dispatched(key(creator), runId);
          if (parent) {
            d.worker.traceId = parent.traceId;
            d.worker.parentSpanId = parent.spanId;
          } else if (recent || (!waiting.has(token) && waiting.size < 1024)) {
            if (waiting.size < 1024) waiting.add(token);
            continue;
          } else report("Worker root: creator unavailable");
        }
        if (w.runId === runId && c.captureContent === "worker") {
          const run = ["--run", runId];
          if (records === "unread") {
            try {
              const snapshot = await read("task-list", ...run);
              if (
                snapshot.runId !== w.runId ||
                !Array.isArray(snapshot.tasks) ||
                snapshot.tasks.some((t: Row) => t?.run_id !== runId)
              )
                throw Error();
              tasks = snapshot.tasks;
              const inbox = await read("inbox", ...run, "--limit", "100");
              if (
                !Array.isArray(inbox.messages) ||
                inbox.messages.some((m: Row) => m?.run_id !== runId)
              )
                throw Error();
              messages = inbox.messages;
              records = "ready";
            } catch {
              records = "failed";
              report("Worker content: local records unavailable");
            }
          }
          if (records === "failed") continue;
          const fields = content(
            show.dispatch,
            tasks,
            messages,
            Object.values(c.headers ?? {}).flatMap((v) => [
              v,
              v.trim(),
              v.trim().split(/\s+/).at(-1)!,
            ]),
          );
          if (!fields.output) {
            if (recent) continue;
            report("Worker content: missing or unverified report");
          }
          Object.assign(d.worker, fields);
        }
        if (!active()) return;
        waiting.delete(token);
        store.enqueue(d, runId);
        flush();
      } catch {
        report("Worker skipped: local lookup or storage failed");
      }
    }
  }
  function wake(event = false) {
    if (closed) return;
    if (!current()) {
      controller?.abort();
      cursor = undefined;
      waiting.clear();
      return;
    }
    if (pending || Date.now() < due - (event ? 12000 : 0)) return;
    controller = new AbortController();
    pending = scan(controller.signal)
      .catch((error) => {
        verified = false;
        if (!closed) report("Worker discovery unavailable: " + reason(error));
      })
      .finally(() => {
        pending = undefined;
        due = Date.now() + 15000;
      });
    return pending;
  }
  return {
    wake,
    async stop() {
      closed = true;
      controller?.abort();
      await pending;
    },
  };
}
