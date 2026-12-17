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
) {
  let cursor: string | undefined, pending: Promise<void> | undefined;
  const waiting = new Set<string>();
  let due = 0,
    closed = false,
    controller: AbortController | undefined;
  async function scan(signal: AbortSignal) {
    const active = () => !closed && !signal.aborted && current();
    const read = (...args: string[]) => {
      if (!active()) throw Error();
      return query(w, signal, args);
    };
    const run = ["--run", w.runId];
    let tasks: Row[] = [],
      messages: Row[] = [],
      loaded = false;
    // Limit the work per pass. Resume at the next page and wrap after the tail.
    for (let page = 0; page < 2; page++) {
      const result = await read(
        "worker-list",
        ...run,
        "--limit",
        "10",
        ...(cursor ? ["--cursor", cursor] : []),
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
          next === cursor)
      )
        throw Error();
      report("Worker discovery: local scope verified", "INFO");
      for (const row of rows) {
        if (!active()) return;
        if (
          row?.runId !== w.runId ||
          !validDispatch(row.dispatchId) ||
          !terminal(row.dispatchStatus) ||
          store.dispatched(key(row.dispatchId))
        )
          continue;
        try {
          const show = await read("worker-show", "--dispatch", row.dispatchId);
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
            } else if (
              recent ||
              (!waiting.has(d.pane) && waiting.size < 1024)
            ) {
              if (waiting.size < 1024) waiting.add(d.pane);
              continue;
            } else report("Worker root: creator unavailable");
          }
          if (c.captureContent === "worker") {
            if (!loaded) {
              loaded = true;
              try {
                const snapshot = await read("task-list", ...run);
                if (
                  snapshot.runId !== w.runId ||
                  !Array.isArray(snapshot.tasks)
                )
                  throw Error();
                tasks = snapshot.tasks;
                const inbox = await read("inbox", ...run, "--limit", "100");
                if (!Array.isArray(inbox.messages)) throw Error();
                messages = inbox.messages;
              } catch {
                report("Worker content: local records unavailable");
              }
            }
            const fields = content(
              show.dispatch,
              tasks,
              messages,
              Object.values(c.headers ?? {}).flatMap((v) => [
                v,
                v.split(" ").at(-1)!,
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
        }
      }
      cursor = next;
      if (!cursor) return;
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
      .catch(() => {
        cursor = undefined;
        if (!closed)
          report(
            "Worker discovery unavailable: check local CLI, access and scope",
          );
      })
      .finally(() => {
        pending = undefined;
        due = Date.now() + 15000;
      });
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
