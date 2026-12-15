import type { OrcaWorkerApi } from "orca/worker";
import { join } from "node:path";
import { sanitize } from "./activity.ts";
import { root, readConfig } from "./config.ts";
import { encode, send } from "./export.ts";
import { Store } from "./store.ts";

let stop: (() => Promise<void>) | undefined;
export default function activate(orca: OrcaWorkerApi) {
  if (!readConfig()) return;
  let store: Store;
  try {
    store = new Store(join(root(), "activity.sqlite"));
  } catch {
    return;
  }
  let closed = false;
  let pending: Promise<void> | undefined;
  let pruneAt = Date.now() + 3600000;
  async function drain() {
    for (let i = 0; i < 32 && !closed; i++) {
      const c = readConfig();
      if (!c) return;
      if (Date.now() > pruneAt) {
        store.prune();
        pruneAt = Date.now() + 3600000;
      }
      const job = store.claim();
      if (!job) return;
      const ok = await send(job.signal, encode(job, c)[job.signal], c);
      store.finish(job, ok);
    }
  }
  function flush() {
    pending ??= drain()
      .catch(() => {})
      .finally(() => {
        pending = undefined;
      });
  }
  const sub = orca.events.on("agent.status.changed", (event) => {
    try {
      if (closed || !readConfig()) return;
      const e = sanitize(event);
      if (e) store.record(e);
      if (e?.state === "done") flush();
    } catch {
      /* Fail open without logging host payloads. */
    }
  });
  const timer = setInterval(flush, 2000);
  timer.unref();
  flush();
  stop = async () => {
    closed = true;
    sub.dispose();
    clearInterval(timer);
    await pending;
    store.db.close();
  };
}
export async function deactivate() {
  await stop?.();
  stop = undefined;
}
