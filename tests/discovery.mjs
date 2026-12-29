import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import proto from "../node_modules/@opentelemetry/otlp-transformer/build/src/generated/root.js";
import { Store } from "../src/store.ts";
import { hash } from "../src/activity.ts";
import { discovery } from "../src/discovery.ts";
import { bundledCLI } from "../src/launcher.ts";
import { drainQueue } from "../src/export.ts";

const runId = "run_aaaaaaaaaaaa",
  taskId = "task_bbbbbbbbbbbb",
  dispatchId = "ctx_cccccccccccc";
const identity = { runId, taskId, dispatchId };
function fixture() {
  const now = Date.now() - 10;
  const worker = {
    ...identity,
    workerState: "succeeded",
    dispatchStatus: "completed",
    terminalState: "released",
    coordinatedFrom: null,
    resource: { ownerDispatchId: dispatchId },
    projection: {
      ...identity,
      id: dispatchId,
      role: "worker",
      host: { kind: "local", id: "local" },
      stage: {
        worker: "succeeded",
        dispatch: "completed",
        activity: "unknown",
      },
      resource: { state: "released" },
      outcome: "succeeded",
    },
  };
  const task = {
    id: taskId,
    run_id: runId,
    created_at: now - 6000,
    completed_at: now - 50,
    status: "completed",
    get spec() {
      throw Error();
    },
    get result() {
      throw Error();
    },
  };
  const dispatch = {
    id: dispatchId,
    task_id: taskId,
    run_id: runId,
    creator_orca_session_id: "PRIVATE",
    depth: 1,
    creator_dispatch_id: null,
    status: "completed",
    dispatched_at: now - 5000,
    completed_at: now,
    host_scope: JSON.stringify({ kind: "local", hostId: "local" }),
  };
  const show = {
    coordinatedFrom: null,
    terminalResource: worker.resource,
    dispatch: {
      id: dispatchId,
      taskId,
      runId,
      depth: 1,
      status: "completed",
      dispatchedAt: dispatch.dispatched_at,
      completedAt: now,
      hostScope: { kind: "local", hostId: "local" },
    },
    worker: {
      dispatchId,
      state: "succeeded",
      startOptions: { launch: { effective: { agent: "codex" } } },
    },
  };
  const head = {
    workers: [worker],
    scope: { source: "all" },
    page: { hasMore: false, nextCursor: null },
  };
  const calls = [];
  const lookup = async (signal, args) => {
    assert(!signal.aborted);
    calls.push(args);
    switch (args[0]) {
      case "worker-list":
        return head;
      case "task-list":
        assert.deepEqual(args.slice(1), [
          "--run",
          runId,
          "--status",
          "completed",
          "--brief",
        ]);
        return { runId, tasks: [task] };
      case "dispatch-show":
        assert.deepEqual(args.slice(1), ["--task", taskId]);
        return { dispatch };
      case "worker-show":
        assert.deepEqual(args.slice(1), ["--dispatch", dispatchId]);
        return show;
      default:
        throw Error();
    }
  };
  return { head, worker, task, dispatch, show, calls, lookup };
}
function open(file = ":memory:") {
  const store = new Store(file, "target");
  store.activateObserver(hash("orca.desktop.v1"), Date.now() - 60000);
  return store;
}
const collector = (store, lookup) =>
  discovery(
    store,
    () => true,
    () => {},
    lookup,
  );
test("desktop launchers are bundle-relative on Linux, macOS and Windows", () => {
  assert.equal(
    bundledCLI("/opt/Orca/orca-ide", "linux"),
    "/opt/Orca/resources/bin/orca-ide",
  );
  assert.equal(
    bundledCLI(
      "/Applications/Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper",
      "darwin",
    ),
    "/Applications/Orca.app/Contents/Resources/bin/orca",
  );
  assert.equal(
    bundledCLI("C:\\Orca IDE\\Orca.exe", "win32"),
    "C:\\Orca IDE\\resources\\bin\\orca.exe",
  );
});
test("unbound discovery, concurrent writers, exact task timing, executor, replay and signal isolation", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "auto-"));
  const file = join(dir, "activity.sqlite");
  const f = fixture(),
    a = open(file),
    b = open(file);
  const readers = [collector(a, f.lookup), collector(b, f.lookup)];
  await Promise.all(readers.map((c) => c.tick()));
  await Promise.all(readers.map((c) => c.stop()));
  assert.equal(f.calls.filter(([k]) => k === "worker-show").length, 1);
  const traces = [],
    metrics = [];
  let reject = true;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bytes = Buffer.concat(chunks);
    if (req.url.endsWith("metrics")) {
      metrics.push(bytes);
      if (reject) res.statusCode = 503;
    } else
      traces.push(
        ...proto.opentelemetry.proto.collector.trace.v1.ExportTraceServiceRequest.decode(
          bytes,
        ).resourceSpans[0].scopeSpans[0].spans,
      );
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const config = () => ({
    enabled: true,
    endpoint: "http://127.0.0.1:" + server.address().port,
  });
  assert.equal((await drainQueue(a, config)).retried, 2);
  a.db.close();
  b.db.close();
  assert(!readFileSync(file).includes("PRIVATE"));
  const resumed = new Store(file, "target");
  resumed.db.exec("UPDATE jobs SET due=0");
  await collector(resumed, f.lookup).tick();
  reject = false;
  assert.equal((await drainQueue(resumed, config)).accepted, 2);
  resumed.db.close();
  assert.equal(metrics.length, 4);
  assert.equal(traces.length, 2);
  const root = traces.find((s) => s.name === "invoke_agent"),
    child = traces.find((s) => s.name === "worker (codex)");
  assert.deepEqual(child.parentSpanId, root.spanId);
  assert.deepEqual(child.traceId, root.traceId);
  assert.equal(
    child.attributes.find((a) => a.key === "orca.executor").value.stringValue,
    "codex",
  );
  for (const [s, start, end] of [
    [root, f.task.created_at, f.task.completed_at],
    [child, f.dispatch.dispatched_at, f.dispatch.completed_at],
  ]) {
    assert.equal(s.startTimeUnixNano.toString(), start + "000000");
    assert.equal(s.endTimeUnixNano.toString(), end + "000000");
  }
});
test("implicit binding enumerates scoped Runs and follows both cursor types without assuming a caller", async () => {
  const f = fixture(),
    store = open();
  const other = "run_eeeeeeeeeeee",
    calls = [];
  const c = collector(store, async (signal, args) => {
    calls.push(args);
    const cursor = args.includes("--cursor") ? args.at(-1) : null;
    if (args[0] === "run-list")
      return cursor
        ? { runs: [{ id: runId }] }
        : { runs: [{ id: other }], nextCursor: "runs+" };
    if (args[0] !== "worker-list") return f.lookup(signal, args);
    if (!args.includes("--run"))
      return { ...f.head, workers: [], scope: { source: "bound", run: other } };
    const run = args[args.indexOf("--run") + 1];
    return {
      ...f.head,
      scope: { source: "flag", run },
      workers:
        run === other
          ? []
          : cursor
            ? [f.worker]
            : [{ runId, workerState: "starting" }],
      page:
        run === other || cursor
          ? { hasMore: false }
          : { hasMore: true, nextCursor: "workers+" },
    };
  });
  for (let i = 0; i < 3; i++) await c.tick();
  assert(store.claim());
  assert(calls.some((a) => a.at(-1) === "workers+"));
  assert(calls.some((a) => a.at(-1) === "runs+"));
  assert(
    !calls
      .flat()
      .some((a) =>
        [
          "--from",
          "run-current",
          "--preamble",
          "--include-remote",
          "check",
        ].includes(a),
      ),
  );
  store.db.close();
});
test("no detail lookup for remote, active, ambiguous, stale, nested or unowned dispatches", async () => {
  for (const mutate of [
    (f) => (f.worker.coordinatedFrom = "remote"),
    (f) => (f.worker.projection.host.kind = "ssh"),
    (f) => (f.worker.workerState = "starting"),
    (f) => (f.worker.workerState = "stopping"),
    (f) => (f.worker.resource.ownerDispatchId = "another"),
    (f) => (f.head.partialHostErrors = [{}]),
    (f) => f.head.workers.push({ ...f.worker, server: {} }),
    (f) => (f.dispatch.depth = 2),
    (f) => (f.dispatch.creator_orca_session_id = null),
    (f) => (f.dispatch.task_id = "other"),
    (f) => (f.task.run_id = "other"),
    (f) => (f.task.completed_at = null),
    (f) => (f.head.scope = { source: "bound", run: "run_eeeeeeeeeeee" }),
    (f) => (f.dispatch.host_scope = JSON.stringify({ kind: "ssh" })),
  ]) {
    const f = fixture(),
      store = open();
    mutate(f);
    await collector(store, f.lookup).tick();
    assert(!f.calls.some(([k]) => k === "worker-show"), String(mutate));
    assert(!store.claim());
    store.db.close();
  }
});
test("no inferred parent or export for inconsistent receipts and old completions", async () => {
  for (const mutate of [
    (f) => (f.show.worker.dispatchId = "other"),
    (f) => f.show.dispatch.completedAt++,
    (f) => (f.show.dispatch.creatorDispatchId = "ctx_other"),
    (f) => (f.show.dispatch.hostScope.kind = "ssh"),
    (f) => (f.show.worker.state = "starting"),
    (f) => (f.show.coordinatedFrom = "remote"),
    null,
  ]) {
    const f = fixture(),
      store = !mutate ? new Store(":memory:", "target") : open();
    mutate?.(f);
    await collector(store, f.lookup).tick();
    assert(!store.claim(), String(mutate));
    store.db.close();
  }
});
test("deactivation cancels the pending inventory without further reads", async () => {
  const store = open();
  let count = 0;
  const c = collector(
    store,
    (signal) =>
      new Promise((_, reject) => {
        count++;
        signal.addEventListener("abort", () => reject(Error()));
      }),
  );
  void c.tick();
  void c.tick();
  await c.stop();
  await c.tick();
  assert.equal(count, 1);
  assert(!store.claim());
  store.db.close();
});
test("a pending 0.1.4 observer binding keeps its owner and original executor", async () => {
  for (const owner of ["PRIVATE", "another"]) {
    const f = fixture(),
      store = open();
    const runHash = hash("orca.run.v1", runId),
      taskHash = hash("orca.task.v1", taskId);
    const input = {
      callerHash: hash("orca.caller.v1", owner),
      runHash,
      taskHash,
      dispatchHash: hash("orca.dispatch.v1", dispatchId),
      opHash: hash("orca.native.task.v1", runHash, taskHash),
      executor: "codex",
      startedAt: f.task.created_at,
      dispatchedAt: f.dispatch.dispatched_at,
    };
    assert(store.bindTask(input));
    delete f.show.worker.startOptions;
    await collector(store, f.lookup).tick();
    assert.equal(
      store.hasBoundDispatch(input.dispatchHash).status,
      owner === "PRIVATE" ? "settled" : "pending",
    );
    if (owner === "PRIVATE") {
      assert.equal(
        store.db.prepare("SELECT executor FROM coord_dispatches").get()
          .executor,
        "codex",
      );
      assert.equal(store.db.prepare("SELECT COUNT(*) n FROM jobs").get().n, 4);
    } else assert(!store.claim());
    store.db.close();
  }
});
test("restart recovers a missed completion from an older page and never follows a cyclic cursor", async () => {
  const f = fixture(),
    store = open();
  const head = {
    ...f.head,
    workers: [
      { ...f.worker, workerState: "starting", dispatchId: "ctx_ffffffffffff" },
    ],
    page: { hasMore: true, nextCursor: "opaque+" },
  };
  let cyclic = true;
  const lookup = async (signal, args) => {
    if (args[0] !== "worker-list") return f.lookup(signal, args);
    if (!args.includes("--cursor")) return head;
    return cyclic ? { ...f.head, page: head.page } : f.head;
  };
  await collector(store, lookup).tick();
  assert(!store.claim());
  cyclic = false;
  await collector(store, lookup).tick();
  assert(store.claim());
  store.db.close();
});
