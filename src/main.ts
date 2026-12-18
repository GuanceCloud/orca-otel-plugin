import { existsSync } from "node:fs";
import { hooks } from "./hooks.ts";
import { resolver } from "./source.ts";
import type { OrcaWorkerApi } from "orca/worker";
import { join } from "node:path";
import { hash, sanitize } from "./activity.ts";
import { root, readConfig, url, type Config } from "./config.ts";
import { encode, send } from "./export.ts";
import { diagnostics } from "./diagnostics.ts";
import { Store, maxRetries } from "./store.ts";

// Do not send retained jobs through a freshly provisioned configuration.
function queueScope(c: Config) {
  return hash(
    "queue",
    c.queueId ?? "manual",
    url(c, "traces").href,
    url(c, "metrics").href,
    Object.entries(c.headers ?? {}).sort(([a], [b]) => a.localeCompare(b)),
  );
}
let stop: (() => Promise<void>) | undefined;
export default function activate(orca: OrcaWorkerApi) {
  const initial = readConfig();
  const log = diagnostics(orca, initial);
  const resolve = resolver(orca);
  const file = join(root(), "activity.sqlite");
  if (!initial) {
    if (existsSync(file)) {
      try {
        new Store(file, "").db.close();
      } catch {
        return log.report("Startup: storage unavailable", "ERROR");
      }
    }
    return log.report("Startup: configuration unavailable or disabled");
  }
  const scope = queueScope(initial);
  let paused = false;
  function current() {
    const c = readConfig();
    if (!c || queueScope(c) !== scope) {
      paused = true;
      hints.clear();
      cancelAll();
      log.report(
        c
          ? "Configuration changed: paused"
          : "configuration unavailable or disabled: paused",
      );
      return;
    }
    if (paused) log.report("Configuration restored: resumed", "INFO");
    paused = false;
    return c;
  }
  let store: Store;
  try {
    store = new Store(file, scope);
  } catch {
    return log.report("Startup: storage unavailable", "ERROR");
  }
  log.report("Startup: ready", "INFO");
  log.report("Coverage: pane_activity, task snapshots only", "INFO");
  if (initial.workers || initial.captureContent === "worker")
    log.report(
      "Legacy Worker settings ignored, dispatch collection and text capture disabled",
    );
  let closed = false;
  const hints = hooks(orca, () => !closed && !paused);
  const timers = new Map<string, NodeJS.Timeout>();
  function cancel(pane: string) {
    clearTimeout(timers.get(pane));
    timers.delete(pane);
  }
  function cancelAll() {
    for (const pane of timers.keys()) cancel(pane);
  }
  function sample(
    pane: string,
    at: number,
    lookup: ReturnType<typeof resolve>,
  ) {
    if (!lookup) return;
    void lookup();
    // Orca caches active task projections for one second.
    if (timers.size >= 256) return;
    const timer = setTimeout(() => {
      timers.delete(pane);
      try {
        if (!closed && current() && store.active(pane, at)) void lookup();
      } catch {
        log.report("Activity refresh unavailable");
      }
    }, 1100);
    timer.unref();
    timers.set(pane, timer);
  }
  let pending: Promise<void> | undefined;
  let pruneAt = Date.now() + 3600000;
  async function drain() {
    for (let i = 0; i < 32 && !closed; i++) {
      const c = current();
      if (!c) return;
      if (Date.now() > pruneAt) {
        store.prune();
        pruneAt = Date.now() + 3600000;
      }
      const job = store.claim();
      if (!job) return;
      // Older workers could retry indefinitely. Retire only the leased row.
      if (job.tries > maxRetries) {
        log.delivery(job, { kind: "legacy_limit" }, store.finish(job, false));
        continue;
      }
      let result;
      try {
        result = await send(job.signal, encode(job, c)[job.signal], c);
      } catch {
        result = { kind: "encoding" } as const;
      }
      const terminal =
        result.kind === "accepted" ||
        result.kind === "warning" ||
        result.kind === "rejected";
      log.delivery(job, result, store.finish(job, terminal));
    }
  }
  function flush() {
    log.summary();
    pending ??= drain()
      .catch(() => log.report("Storage or queue processing failed", "ERROR"))
      .finally(() => {
        pending = undefined;
      });
  }
  const sub = orca.events.on("agent.status.changed", (event) => {
    try {
      if (closed || !current()) return;
      const e = sanitize(event);
      if (!e) return;
      const lookup =
        e.state === "done" && e.outcome ? resolve(event) : undefined;
      const { pane, at } = e;
      const hint = hints.take(event.terminalId, at);
      const recorded = store.record(
        e,
        !!lookup,
        e.state === "working" ? hint : undefined,
      );
      if (!recorded) return;
      cancel(pane);
      if (e.state === "working") {
        const query = resolve(event, (agent, task) => {
          if (!closed && !paused) store.sample(pane, at, agent, task);
        });
        sample(pane, at, query);
      }
      const start = recorded.lookupStart;
      if (start && lookup) {
        void lookup().then((type) => {
          if (closed) return;
          try {
            store.identify(e.pane, start, type);
          } catch {
            // The jobs become eligible automatically with unknown attribution.
          }
          flush();
        });
      } else if (e.state === "done") flush();
    } catch {
      log.report("Event processing or storage failed", "ERROR");
    }
  });
  const timer = setInterval(flush, 2000);
  timer.unref();
  flush();
  stop = async () => {
    closed = true;
    sub.dispose();
    hints.dispose();
    cancelAll();
    clearInterval(timer);
    await pending;
    log.summary(Infinity);
    store.db.close();
  };
}
export async function deactivate() {
  await stop?.();
  stop = undefined;
}
