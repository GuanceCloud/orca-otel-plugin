import { query, reason, Unavailable } from "./launcher.ts";
import {
  key,
  content,
  normalize,
  terminal,
  validDispatch,
  validRun,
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
  // Only identifiers survive a scan. Overflow is rediscovered by history.
  const revisit = new Map<string, Row>();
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
      const result = await read(
        "worker-list",
        "--limit",
        "10",
        ...(after ? ["--cursor", after] : []),
      );
      const rows = result.workers;
      if (
        result.scope?.source !== "all" ||
        result.scope.run != null ||
        !Array.isArray(rows) ||
        rows.length > 10 ||
        typeof result.page?.hasMore !== "boolean"
      )
        throw new Unavailable("expected all local Runs and a valid page");
      const next = result.page.hasMore ? result.page.nextCursor : undefined;
      if (
        result.page.hasMore &&
        (typeof next !== "string" ||
          !/^[^-\s\0][^\0\r\n]{0,1023}$/.test(next) ||
          next === after)
      )
        throw Error();
      if (!verified)
        report("Worker discovery: all local Runs verified", "INFO");
      verified = true;
      return { rows, next };
    }
    const head = await page();
    const candidates = new Map<string, Row>();
    function add(rows: Row[]) {
      for (const row of rows) {
        if (
          row?.workerState === "unsupervised" ||
          !validRun(row?.runId) ||
          !validDispatch(row.dispatchId) ||
          typeof row.taskId !== "string" ||
          !/^task_[a-f0-9]{12}$/.test(row.taskId) ||
          candidates.has(row.runId + ":" + row.dispatchId)
        )
          continue;
        candidates.set(row.runId + ":" + row.dispatchId, {
          runId: row.runId,
          taskId: row.taskId,
          dispatchId: row.dispatchId,
          dispatchStatus: row.dispatchStatus,
        });
      }
    }
    add(head.rows);
    // Refresh the head independently of the older inventory snapshot.
    const after = cursor ?? head.next;
    cursor = undefined;
    if (after) {
      try {
        const history = await page(after);
        add(history.rows);
        cursor = history.next;
      } catch {
        report("Worker history unavailable: restarting pagination");
      }
    }
    // Rotate even on failure. Never use a cached terminal status as proof.
    for (const [id, row] of Array.from(revisit).slice(0, 10)) {
      revisit.delete(id);
      if (!candidates.has(id)) candidates.set(id, row);
    }
    for (const [token, row] of candidates) {
      const { dispatchId: id, runId } = row;
      if (!active()) return;
      revisit.delete(token);
      if (historical.has(token)) continue;
      if (store.dispatched(key(id), runId)) {
        // Rediscover a v0.1.2 queue even after its legacy settings were removed.
        store.register(runId);
        continue;
      }
      try {
        if (row.dispatchStatus !== undefined && !terminal(row.dispatchStatus))
          continue;
        const show = await read("worker-show", "--dispatch", id);
        const status = show.dispatch?.status;
        if (!terminal(status)) continue;
        row.dispatchStatus ??= status;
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
      } finally {
        if (
          active() &&
          revisit.size < 1024 &&
          !historical.has(token) &&
          !store.dispatched(key(id), runId)
        )
          revisit.set(token, {
            runId,
            dispatchId: id,
            taskId: row.taskId,
          });
      }
    }
  }
  function wake(event = false) {
    if (closed) return;
    if (!current()) {
      controller?.abort();
      cursor = undefined;
      waiting.clear();
      revisit.clear();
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
