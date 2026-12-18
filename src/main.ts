import { collector } from "./collector.ts";
import { validWorkers } from "./dispatch.ts";
import { resolver } from "./source.ts";
import type { OrcaWorkerApi } from "orca/worker";
import { existsSync } from "node:fs";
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
  function authorized(c?: Config) {
    return c?.workers &&
      validWorkers(c.workers) &&
      c.workers.runId &&
      c.captureContent === "worker"
      ? hash("worker", queueScope(c), c.workers.runId)
      : undefined;
  }
  if (!initial) {
    if (existsSync(file)) {
      try {
        const stale = new Store(file, "");
        try {
          stale.stripContent();
        } finally {
          stale.db.close();
        }
      } catch {
        return log.report("Startup: storage unavailable", "ERROR");
      }
    }
    return log.report("Startup: configuration unavailable or disabled");
  }
  const policy = (c: Config) =>
    JSON.stringify([c.workers, c.workers && c.captureContent]);
  const initialPolicy = policy(initial);
  const scope = queueScope(initial);
  let paused = false;
  let allowed = authorized(initial);
  let upload: AbortController | undefined;
  let dirty = false;
  function current() {
    const c = readConfig();
    const next = authorized(c);
    if (dirty || next !== allowed) {
      upload?.abort();
      // A failed revocation must still apply if settings are restored while locked.
      const keep = dirty ? undefined : next;
      dirty = true;
      try {
        store.stripContent(keep);
        allowed = next;
        dirty = false;
      } catch {
        log.report("Queue privacy cleanup failed: paused", "ERROR");
        return;
      }
    }
    if (!c || queueScope(c) !== scope || policy(c) !== initialPolicy) {
      paused = true;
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
    store.stripContent(allowed);
    if (
      initial.workers &&
      validWorkers(initial.workers) &&
      initial.workers.runId
    )
      store.register(initial.workers.runId);
  } catch {
    return log.report("Startup: storage unavailable", "ERROR");
  }
  log.report("Startup: ready", "INFO");
  let closed = false;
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
        if (job.worker?.input || job.worker?.output)
          upload = new AbortController();
        result = await send(
          job.signal,
          encode(job, c)[job.signal],
          c,
          upload?.signal,
        );
      } catch {
        result = { kind: "encoding" } as const;
      }
      upload = undefined;
      current();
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
  const settings = initial.workers ?? {};
  if (!validWorkers(settings))
    log.report("Invalid legacy Worker settings: ignoring overrides");
  const workers = collector(
    validWorkers(settings) ? settings : {},
    store,
    current,
    log.report,
    flush,
  );
  const sub = orca.events.on("agent.status.changed", (event) => {
    try {
      workers.wake(true);
      if (closed || !current()) return;
      const e = sanitize(event);
      if (!e) return;
      const lookup =
        e.state === "done" && e.outcome ? resolve(event) : undefined;
      const start = store.record(e, !!lookup);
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
  const timer = setInterval(() => {
    workers.wake();
    flush();
  }, 2000);
  workers.wake();
  timer.unref();
  flush();
  stop = async () => {
    current();
    closed = true;
    sub.dispose();
    clearInterval(timer);
    await workers.stop();
    await pending;
    log.summary(Infinity);
    store.db.close();
  };
}
export async function deactivate() {
  await stop?.();
  stop = undefined;
}
