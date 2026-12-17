import { homedir } from "node:os";
import { realpathSync, statSync } from "node:fs";
import { basename } from "node:path";
import {
  key,
  content,
  normalize,
  terminal,
  validDispatch,
  type Workers,
  type Row,
} from "./dispatch.ts";
import type { Store } from "./store.ts";
import type { Config } from "./config.ts";

// No inherited session, pairing, node, shell initialization or remote selection.
async function query(w: Workers, signal: AbortSignal, args: string[]) {
  const { execFile } = await import("node:child_process");
  const file = realpathSync(w.cli);
  const stat = statSync(file);
  if (
    basename(file) !== (process.platform === "darwin" ? "orca" : "orca-ide") ||
    !stat.isFile() ||
    stat.mode & 0o022 ||
    (stat.uid !== 0 && stat.uid !== process.getuid?.())
  )
    throw Error();
  const env: NodeJS.ProcessEnv = { HOME: homedir(), PATH: "/usr/bin:/bin" };
  for (const k of [
    "XDG_CONFIG_HOME",
    "XDG_RUNTIME_DIR",
    "XDG_DATA_HOME",
    "TMPDIR",
  ])
    if (process.env[k]) env[k] = process.env[k];
  const output = await new Promise<string>((resolve, reject) => {
    execFile(
      file,
      ["orchestration", ...args, "--environment", "local", "--full", "--json"],
      {
        cwd: homedir(),
        env,
        timeout: 4000,
        maxBuffer: 4 * 1024 * 1024,
        signal,
        killSignal: "SIGKILL",
        shell: false,
      },
      (err, stdout) => (err ? reject(Error()) : resolve(stdout)),
    );
  });
  const data = JSON.parse(output);
  if (data?.ok !== true || !data.result) throw Error();
  return data.result as Row;
}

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
  const waiting = new Set<string>();
  let due = 0,
    closed = false,
    controller: AbortController | undefined;
  async function scan(signal: AbortSignal) {
    const active = () => !closed && !signal.aborted && current();
    const read = (...args: string[]) => {
      if (!active()) throw Error();
      return lookup(w, signal, args);
    };
    const run = ["--run", w.runId];
    let tasks: Row[] = [],
      messages: Row[] = [],
      records: "unread" | "ready" | "failed" = "unread";
    async function page(after?: string) {
      const result = await read(
        "worker-list",
        ...run,
        "--limit",
        "10",
        ...(after ? ["--cursor", after] : []),
      );
      const rows = result.workers;
      if (
        result.scope?.source !== "flag" ||
        result.scope.run !== w.runId ||
        !Array.isArray(rows) ||
        rows.length > 10 ||
        typeof result.page?.hasMore !== "boolean"
      )
        throw Error();
      const next = result.page.hasMore ? result.page.nextCursor : undefined;
      if (
        result.page.hasMore &&
        (typeof next !== "string" ||
          !/^[^-\s\0][^\0\r\n]{0,1023}$/.test(next) ||
          next === after)
      )
        throw Error();
      report("Worker discovery: local scope verified", "INFO");
      return { rows, next };
    }
    const head = await page();
    const candidates = new Map<string, Row>();
    function add(rows: Row[]) {
      for (const row of rows) {
        if (
          row?.runId !== w.runId ||
          !validDispatch(row.dispatchId) ||
          typeof row.taskId !== "string" ||
          !/^task_[a-f0-9]{12}$/.test(row.taskId) ||
          candidates.has(row.dispatchId)
        )
          continue;
        candidates.set(row.dispatchId, {
          runId: w.runId,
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
    for (const [id, row] of candidates) {
      if (!active()) return;
      revisit.delete(id);
      if (store.dispatched(key(id))) continue;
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
        const c = active();
        if (!c) return;
        const creator = show.dispatch.creatorDispatchId;
        const recent = Date.now() - d.end < 60000;
        if (
          !d.worker.parentSpanId &&
          validDispatch(creator) &&
          creator !== row.dispatchId
        ) {
          const parent = store.dispatched(key(creator));
          if (parent) {
            d.worker.traceId = parent.traceId;
            d.worker.parentSpanId = parent.spanId;
          } else if (recent || (!waiting.has(d.pane) && waiting.size < 1024)) {
            if (waiting.size < 1024) waiting.add(d.pane);
            continue;
          } else report("Worker root: creator unavailable");
        }
        if (c.captureContent === "worker") {
          if (records === "unread") {
            try {
              const snapshot = await read("task-list", ...run);
              if (snapshot.runId !== w.runId || !Array.isArray(snapshot.tasks))
                throw Error();
              tasks = snapshot.tasks;
              const inbox = await read("inbox", ...run, "--limit", "100");
              if (!Array.isArray(inbox.messages)) throw Error();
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
        waiting.delete(d.pane);
        store.enqueue(d);
        flush();
      } catch {
        report("Worker skipped: local lookup or storage failed");
      } finally {
        if (active() && revisit.size < 1024 && !store.dispatched(key(id)))
          revisit.set(id, {
            runId: w.runId,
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
      .catch(() => {
        if (!closed)
          report(
            "Worker discovery unavailable: check local CLI, access and scope",
          );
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
