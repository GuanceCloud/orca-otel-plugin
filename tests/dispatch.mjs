import { encode, send } from "../src/export.ts";
import { collector } from "../src/collector.ts";
import { hash } from "../src/activity.ts";
import { url, readConfig } from "../src/config.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import proto from "../node_modules/@opentelemetry/otlp-transformer/build/src/generated/root.js";
import {
  content,
  identity,
  key,
  normalize,
  validWorkers,
} from "../src/dispatch.ts";
import { Store } from "../src/store.ts";
import activate, { deactivate } from "../src/main.ts";

const runId = "run_aaaaaaaaaaaa",
  taskId = "task_bbbbbbbbbbbb",
  id = "ctx_cccccccccccc",
  retry = "ctx_dddddddddddd",
  child = "ctx_eeeeeeeeeeee";
const traceId = "1".repeat(32),
  spanId = "2".repeat(16);
const context = {
  runId,
  taskId,
  dispatchId: id,
  traceparent: "00-" + traceId + "-" + spanId + "-01",
};
const w = { runId, cli: "/usr/bin/orca-ide", contexts: [context] };
function show(i = id, status = "completed") {
  return {
    coordinatedFrom: null,
    dispatch: {
      id: i,
      taskId,
      runId,
      status,
      hostScope: { kind: "local" },
      assigneeHandle: "reused",
      dispatchedAt: "2026-01-01T00:00:00Z",
      completedAt: "2026-01-01T00:00:02Z",
    },
    worker: {
      state:
        status === "completed"
          ? "succeeded"
          : status === "failed"
            ? "failed"
            : status === "cancelled"
              ? "stopped"
              : "ready",
      dispatchId: i,
      startOptions: {
        launch: {
          effective: { agent: "codex" },
          requested: { agent: "other" },
        },
      },
    },
  };
}
const row = ({ dispatch: d, worker: w }) => {
  const ids = { dispatchId: d.id, taskId: d.taskId, runId: d.runId };
  return {
    ...ids,
    dispatchStatus: d.status,
    workerState: w.state,
    coordinatedFrom: null,
    terminalState: "released",
    resource: { ownerDispatchId: d.id },
    projection: {
      ...ids,
      id: d.id,
      role: "worker",
      host: { kind: "local", id: "local" },
      stage: { worker: w.state, dispatch: d.status, activity: "unknown" },
      resource: { state: "released" },
      outcome: w.state,
    },
  };
};
const body = "answer secret=PRIVATE",
  outcome = "succeeded";
const result = {
  provenance: "worker_report",
  body,
  reportedBy: "reused",
  messageId: "msg_test",
  outcome,
};
const task = {
  run_id: runId,
  id: taskId,
  result: JSON.stringify(result),
  spec: "request token=PRIVATE",
  status: "completed",
};
const message = {
  run_id: runId,
  id: result.messageId,
  body,
  type: "worker_done",
  from_handle: "reused",
  payload: JSON.stringify({ dispatchId: id, taskId, outcome }),
};

test("only a uniquely owned report survives retries and ambiguous joins", () => {
  const d = show().dispatch;
  assert.equal(content(d, [task], [message], []).output, "answer [redacted]");
  for (const messages of [
    [],
    [message, message],
    [{ ...message, type: "status" }],
    [{ ...message, body: "different" }],
    [{ ...message, run_id: "other" }],
    [{ ...message, from_handle: "other" }],
    [{ ...message, payload: "{}" }],
    [message, { ...message, id: "different" }],
  ]) {
    assert.equal(content(d, [task], messages, []).output, undefined);
  }
  assert.equal(
    content({ ...d, id: retry }, [task], [message], []).output,
    undefined,
  );
  assert.deepEqual(content(d, [task, task], [message], []), {});
  assert.equal(
    content(d, [{ ...task, result: "error" }], [message], []).output,
    undefined,
  );
  assert.equal(
    content(d, [{ ...task, spec: "a".repeat(9000) }], [], []).input.length,
    4096,
  );
});
test("context belongs to exactly this dispatch, task and run", () => {
  const s = show();
  for (const patch of [
    { runId: "other" },
    { dispatchId: child },
    { taskId: "other" },
    { traceparent: context.traceparent.replace(traceId, "0".repeat(32)) },
    { traceparent: "malformed" },
  ]) {
    assert.equal(
      identity(s.dispatch, { ...w, contexts: [{ ...context, ...patch }] })
        .parentSpanId,
      undefined,
    );
  }
  assert.equal(
    identity(s.dispatch, { ...w, contexts: [context, context] }).parentSpanId,
    undefined,
  );
  assert.equal(identity(s.dispatch, w).parentSpanId, spanId);
  for (const status of ["active", "starting", "unknown", "stopping"])
    assert.equal(
      normalize(show(id, status), row(show(id, status)), w),
      undefined,
    );
  assert.equal(normalize(s, row(show(retry)), w), undefined);
  for (const patch of [
    { runId: "--environment" },
    { cli: "orca" },
    { cli: "/bin/sh" },
    { cli: "/bin/orca --pairing-code x" },
    { args: ["--on"] },
  ])
    assert.equal(validWorkers({ ...w, ...patch }), false);
});

test("dispatch claim is atomic across concurrent writers; privacy downgrade strips queued content", (t) => {
  const home = mkdtempSync(join(tmpdir(), "ledger-"));
  const path = join(home, "db");
  const a = new Store(path, "a"),
    b = new Store(path, "a"),
    c = new Store(path, "b");
  t.after(() => {
    for (const db of [a, b, c]) db.db.close();
    rmSync(home, { recursive: true, force: true });
  });
  const d = normalize(show(), row(show()), w);
  d.worker.input = "private";
  a.enqueue(d);
  b.enqueue({ ...d, start: d.start + 1 });
  assert.equal(c.claim(), undefined);
  b.stripContent();
  const first = a.claim();
  assert.equal(first.worker.input, undefined);
  a.finish(first, true);
  const second = b.claim();
  b.finish(second, true);
  b.enqueue(d);
  assert.equal(a.claim(), undefined);
  assert.equal(b.dispatched(d.pane).traceId, traceId);
});

async function until(fn) {
  for (let i = 0; i < 250; i++) {
    if (fn()) return;
    await wait(40);
  }
  assert.fail("timeout");
}
// Simulate a restart with dispatches completed while the plugin was down.
function earlierActivation(dir, cfg) {
  const store = new Store(
    join(dir, "activity.sqlite"),
    hash(
      "queue",
      cfg.queueId ?? "manual",
      url(cfg, "traces").href,
      url(cfg, "metrics").href,
      [],
    ),
  );
  store.discoveryStart();
  store.db.exec("UPDATE discovery SET since=1");
  store.db.close();
}
test("activated plugin runs an unbound CLI, follows pages and exports independent protobuf signals", async (t) => {
  const old = process.env.HOME,
    home = mkdtempSync(join(tmpdir(), "dispatch-"));
  process.env.HOME = home;
  const dir = join(home, ".config", "orca-otel-plugin");
  mkdirSync(dir, { recursive: true });
  const cli = join(home, process.platform === "darwin" ? "orca" : "orca-ide"),
    file = join(dir, "gtrace.json");
  const traces = [],
    metrics = [],
    logs = [];
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const p of req) parts.push(p);
    (req.url.endsWith("llm") ? traces : metrics).push(Buffer.concat(parts));
    res.end();
  });
  t.after(async () => {
    await deactivate();
    server.close();
    process.env.HOME = old;
    rmSync(home, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const cfg = {
    enabled: true,
    endpoint: "http://127.0.0.1:" + server.address().port,
    workers: { ...w, cli },
    captureContent: "worker",
  };
  const save = () => writeFileSync(file, JSON.stringify(cfg));
  save();
  earlierActivation(dir, cfg);
  const a = show(),
    b = show(retry, "failed"),
    c = show(child, "cancelled");
  b.dispatch.retryOfDispatchId = id;
  c.dispatch.followUpOf = retry;
  c.dispatch.creatorDispatchId = id;
  const fixtures = { shows: [a, b, c], task, message, runId };
  writeFileSync(
    cli,
    `#!${process.execPath}
 const fs=require("node:fs"),args=process.argv.slice(2),cmd=args[1],get=k=>args[args.indexOf(k)+1];
 const {shows,task,message,runId}=${JSON.stringify(fixtures)};
 if(args[0]!=="orchestration"||get("--environment")!=="local"||!args.includes("--full")||process.env.ORCA_TERMINAL_HANDLE||(cmd==="task-list"||cmd==="inbox"?get("--run")!==runId:args.includes("--run")))process.exit(1);
 fs.appendFileSync("calls",cmd+"\\n");
 let result;
 if(cmd==="worker-list"){
 const tail=get("--cursor")==="opaque:2";
 const taskId=task.id;const workers=(tail?[shows[0],shows[2]]:[shows[0],shows[1]]).map(${row.toString()});
 result={workers,scope:{source:"all"},page:{hasMore:!tail,nextCursor:tail?null:"opaque:2"}};
 }else if(cmd==="worker-show")result=shows.find(s=>s.dispatch.id===get("--dispatch"));
 else if(cmd==="task-list")result={tasks:[task],runId};
 else if(cmd==="inbox")result={messages:[message]};
 console.log(JSON.stringify({ok:true,result}));
 `,
    { mode: 0o700 },
  );
  let emit;
  const host = {
    events: {
      on(_, fn) {
        emit = fn;
        return { dispose() {} };
      },
    },
    log(s) {
      logs.push(s);
    },
  };
  activate(host);
  for (const state of ["working", "done"])
    emit({
      paneKey: "reused",
      receivedAt: 42,
      state,
      mainAgent: { state, stateStartedAt: 41, outcome: "success" },
    });
  await until(() => traces.length === 3 && metrics.length === 3);
  await wait(100);
  await deactivate();
  const collector = proto.opentelemetry.proto.collector;
  const spans = traces.map(
    (buf) =>
      collector.trace.v1.ExportTraceServiceRequest.decode(buf).resourceSpans[0]
        .scopeSpans[0].spans[0],
  );
  const attrs = (s) =>
    Object.fromEntries(s.attributes.map((x) => [x.key, x.value.stringValue]));
  const byId = (i) =>
    spans.find((s) => attrs(s)["orca.dispatch.id"] === key(i));
  const parent = byId(id),
    nested = byId(child),
    failed = byId(retry);
  assert.equal(parent.traceId.toString("hex"), traceId);
  assert.equal(parent.parentSpanId.toString("hex"), spanId);
  assert.deepEqual(nested.parentSpanId, parent.spanId);
  assert.deepEqual(nested.traceId, parent.traceId);
  assert.equal(failed.parentSpanId, null);
  assert.equal(attrs(failed)["orca.retry_of_dispatch_id"], key(id));
  assert.equal(attrs(nested)["orca.follow_up_of"], key(retry));
  assert.equal(attrs(nested).final_status, "cancelled");
  assert.equal(attrs(failed).output, undefined);
  assert.equal(attrs(parent)["orca.worker.agent"], "codex");
  assert.equal(attrs(parent)["gtrace.observation.input"], "request [redacted]");
  assert.equal(attrs(parent)["gtrace.observation.output"], "answer [redacted]");
  assert.equal(attrs(parent).input_preview, "request [redacted]");
  assert.equal(
    JSON.parse(attrs(parent)["gen_ai.output.messages"])[0].parts[0].content,
    "answer [redacted]",
  );
  for (const b of metrics) {
    const metric =
      collector.metrics.v1.ExportMetricsServiceRequest.decode(b)
        .resourceMetrics[0].scopeMetrics[0].metrics[0];
    assert.equal(metric.histogram.dataPoints[0].sum, 2);
    assert.doesNotMatch(
      b.toString(),
      /answer|request|dispatch.id|task.id|run.id/,
    );
  }
  for (const value of [
    ...metrics,
    ...traces,
    logs.join(" "),
    readFileSync(join(dir, "activity.sqlite")),
  ])
    assert.doesNotMatch(
      value.toString(),
      /PRIVATE|ctx_cccc|run_aaaa|task_bbbb/,
    );
  cfg.captureContent = "none";
  save();
  activate(host);
  await until(
    () =>
      readFileSync(join(home, "calls"), "utf8").split("worker-list").length ===
      5,
  );
  await deactivate();
  assert.equal(traces.length, 3);
  cfg.queueId = "different";
  earlierActivation(dir, cfg);
  save();
  activate(host);
  await until(() => traces.length === 6 && metrics.length === 6);
  assert.equal(
    readFileSync(join(home, "calls"), "utf8").split("inbox").length,
    2,
  );
  for (const b of traces.slice(3))
    assert.doesNotMatch(b.toString(), /answer|request|messages|preview/);
});

test("events recover a late report, pause after policy changes and abort a stalled lookup", async (t) => {
  const old = process.env.HOME,
    home = mkdtempSync(join(tmpdir(), "late-"));
  process.env.HOME = home;
  const dir = join(home, ".config", "orca-otel-plugin");
  mkdirSync(dir, { recursive: true });
  const cli = join(home, process.platform === "darwin" ? "orca" : "orca-ide"),
    file = join(dir, "gtrace.json");
  const cfg = {
    enabled: true,
    endpoint: "http://127.0.0.1:1",
    workers: { ...w, cli },
    captureContent: "worker",
  };
  const save = () => writeFileSync(file, JSON.stringify(cfg));
  save();
  earlierActivation(dir, cfg);
  const s = show();
  s.dispatch.dispatchedAt = new Date(Date.now() - 5000).toISOString();
  s.dispatch.completedAt = new Date().toISOString();
  const responses = {
    "worker-list": {
      workers: [row(s)],
      scope: { source: "all" },
      page: { hasMore: false },
    },
    "worker-show": s,
    "task-list": { runId, tasks: [task] },
    inbox: { messages: [message] },
  };
  writeFileSync(
    cli,
    `#!${process.execPath}
 const fs=require("node:fs"),cmd=process.argv[3],result=${JSON.stringify(responses)}[cmd];
 fs.appendFileSync("calls",cmd+"\\n");
 if(fs.existsSync("hang")){
 fs.writeFileSync("pid",String(process.pid));
 setTimeout(()=>{},30000);
 }else{
 if(cmd==="inbox"&&!fs.existsSync("ready"))result.messages=[];
 console.log(JSON.stringify({ok:true,result}));
 }`,
    { mode: 0o700 },
  );
  let emit;
  const logs = [],
    host = {
      events: {
        on(_, fn) {
          emit = fn;
          return { dispose() {} };
        },
      },
      log(s) {
        logs.push(s);
      },
    };
  const db = new Store(join(dir, "activity.sqlite"), "test");
  t.after(async () => {
    await deactivate();
    db.db.close();
    process.env.HOME = old;
    rmSync(home, { recursive: true, force: true });
  });
  const calls = () => readFileSync(join(home, "calls"), "utf8");
  const count = () =>
    db.db.prepare("SELECT count(*) AS n FROM dispatches").get().n;
  writeFileSync(join(home, "calls"), "");
  activate(host);
  await until(() => calls().includes("inbox"));
  await wait(200);
  assert.equal(count(), 0);
  writeFileSync(join(home, "ready"), "");
  cfg.captureContent = "none";
  save();
  emit({});
  assert(logs.some((s) => s.includes("paused")));
  assert.equal(count(), 0);
  cfg.captureContent = "worker";
  save();
  await until(() => {
    emit({});
    return count() === 1;
  });
  assert.match(
    db.db.prepare("SELECT dispatch FROM jobs WHERE signal='traces'").get()
      .dispatch,
    /answer/,
  );
  await deactivate();
  writeFileSync(join(home, "hang"), "");
  activate(host);
  await until(() => {
    try {
      return !!readFileSync(join(home, "pid"));
    } catch {
      return false;
    }
  });
  const pid = Number(readFileSync(join(home, "pid")));
  await deactivate();
  await until(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  });
});

test("sender evidence follows the assigned pane and exact report", () => {
  const leaf = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const d = { ...show().dispatch, assigneePaneKey: "tab:" + leaf };
  const alias = "orca_session_id:synthetic";
  const m = {
    ...message,
    from_handle: alias,
    sender_pane_key: "other:" + leaf,
  };
  const t = {
    ...task,
    result: JSON.stringify({ ...result, reportedBy: alias }),
  };
  for (const sender_pane_key of [d.assigneePaneKey, m.sender_pane_key])
    assert.equal(
      content(d, [t], [{ ...m, sender_pane_key }], []).output,
      "answer [redacted]",
    );
  for (const [dispatch, record, mail] of [
    [d, task, { ...message, sender_pane_key: "other" }],
    [d, t, { ...m, sender_pane_key: null }],
    [show().dispatch, t, m],
    [d, task, m],
    [
      d,
      t,
      { ...m, payload: JSON.stringify({ dispatchId: retry, taskId, outcome }) },
    ],
    [
      { ...d, assigneePaneKey: "tab:1" },
      t,
      { ...m, sender_pane_key: "other:1" },
    ],
  ])
    assert.equal(content(dispatch, [record], [mail], []).output, undefined);
});

test("short header values never discard the surrounding field", () => {
  const { input } = content(
    show().dispatch,
    [{ ...task, spec: "try v1 with Q! and LONG_VALUE" }],
    [],
    ["v1", "Q!", "LONG_VALUE"],
  );
  assert.match(input, /^try .* with .* and /);
  assert.doesNotMatch(input, /Q!|LONG_VALUE/);
});

function scans(t, store, lookup) {
  store.discoveryStart();
  store.db.exec("UPDATE discovery SET since=1");
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const logs = [];
  const create = () =>
    collector(
      w,
      store,
      () => ({
        captureContent: "worker",
        headers: { "X-Mode": "v1", Authorization: "Bearer Q!" },
      }),
      (s) => logs.push(s),
      () => {},
      lookup,
    );
  let instance = create();
  t.after(async () => {
    await instance.stop();
    store.db.close();
    assert.doesNotMatch(logs.join(" "), /PRIVATE|Q!/);
  });
  return async (restart = false) => {
    if (restart) {
      await instance.stop();
      instance = create();
    }
    now += 16000;
    await instance.wake();
  };
}
const page = (workers, nextCursor) => ({
  scope: { source: "all" },
  workers,
  page: { hasMore: !!nextCursor, nextCursor },
});
for (const failure of ["task-list", "inbox"])
  test(
    "old dispatch retries after temporary " + failure + " failure",
    async (t) => {
      const store = new Store(":memory:", "scope");
      let fail = true,
        reads = 0;
      const scan = scans(t, store, async (_, signal, [cmd]) => {
        if (cmd === failure) {
          reads++;
          if (fail) throw Error("PRIVATE");
        }
        if (cmd === "worker-list") return page([row(show()), row(show())]);
        if (cmd === "worker-show") return show();
        if (cmd === "task-list")
          return {
            runId,
            tasks: [{ ...task, spec: "request v1 Q! token=PRIVATE" }],
          };
        return { messages: [message] };
      });
      await scan();
      assert.equal(store.dispatched(key(id), runId), undefined);
      fail = false;
      await scan();
      await scan(true);
      assert.equal(reads, 2);
      const jobs = store.db.prepare("SELECT * FROM jobs ORDER BY signal").all();
      assert.equal(jobs.length, 2);
      assert.doesNotMatch(jobs[0].dispatch, /answer|request/);
      assert.match(jobs[1].dispatch, /request .*answer/);
      assert.doesNotMatch(JSON.stringify(jobs), /PRIVATE|Q!/);
      const received = [];
      const receiver = createServer(async (req, res) => {
        const buffers = [];
        for await (const chunk of req) buffers.push(chunk);
        received.push(Buffer.concat(buffers));
        res.end();
      });
      receiver.listen(0, "127.0.0.1");
      await once(receiver, "listening");
      t.after(() => receiver.close());
      const config = {
        endpoint: "http://127.0.0.1:" + receiver.address().port,
        workers: w,
        captureContent: "worker",
      };
      for (let n = 0; n < 2; n++) {
        const job = store.claim();
        const result = await send(
          job.signal,
          encode(job, config)[job.signal],
          config,
        );
        assert.equal(result.kind, "accepted");
        store.finish(job, true);
      }
      await scan(true);
      assert.equal(store.claim(), undefined);
      assert.equal(received.length, 2);
      assert.equal(
        received.filter((b) => b.includes("answer") && b.includes("request"))
          .length,
        1,
      );
      assert.doesNotMatch(received.join(" "), /PRIVATE|Q!/);
    },
  );

test("fresh head, changed status and late report progress independently of snapshot expiration", async (t) => {
  const store = new Store(":memory:", "scope");
  const items = Array.from({ length: 45 }, (_, i) =>
    show("ctx_" + i.toString(16).padStart(12, "0")),
  );
  const active = items[12],
    late = show();
  late.dispatch.completedAt = new Date().toISOString();
  items[13] = late;
  active.dispatch.status = "active";
  let calls = [],
    round = 0,
    expired = false;
  const snapshots = new Map();
  const scan = scans(t, store, async (_, signal, args) => {
    const cmd = args[0];
    calls.push(cmd);
    if (cmd === "worker-list") {
      const cursor = args.includes("--cursor") ? args.at(-1) : null;
      if (cursor && round === 3 && !expired) {
        expired = true;
        throw Error();
      }
      const rows = cursor ? snapshots.get(cursor) : items.map(row);
      const limit = Number(args[args.indexOf("--limit") + 1]);
      const next = rows.length > limit ? "cursor" + snapshots.size : undefined;
      if (next) snapshots.set(next, rows.slice(limit));
      return page(rows.slice(0, limit), next);
    }
    if (cmd === "worker-show")
      return items.find((x) => x.dispatch.id === args.at(-1));
    if (cmd === "task-list") return { runId, tasks: [task] };
    return { messages: round === 1 ? [] : [message] };
  });
  for (round = 1; round <= 12; round++) {
    calls = [];
    await scan(round === 5);
    assert.equal(calls[0], "worker-list");
    assert.equal(calls.filter((x) => x === "worker-list").length, 2);
    assert(calls.length <= 34);
    if (round === 1) {
      assert(!store.dispatched(key(id), runId));
      active.dispatch.status = "completed";
      items.unshift(show(child));
    }
    if (round === 2) {
      for (const i of [id, child, active.dispatch.id, items[29].dispatch.id])
        assert(store.dispatched(key(i), runId), i);
      assert.match(
        store.db
          .prepare("SELECT dispatch FROM jobs WHERE pane=? AND signal='traces'")
          .get(store.workerQueue(runId) + ":" + key(id)).dispatch,
        /answer/,
      );
    }
  }
  assert(expired);
  assert.equal(
    store.db.prepare("SELECT count(*) n FROM jobs").get().n,
    items.length * 2,
  );
});

test("revoked content stays stripped across leases, policy changes, restart and loopback retries", async (t) => {
  const old = process.env.HOME,
    home = mkdtempSync(join(tmpdir(), "policy-"));
  process.env.HOME = home;
  const dir = join(home, ".config", "orca-otel-plugin");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "gtrace.json"),
    path = join(dir, "activity.sqlite");
  const traces = [],
    metrics = [],
    logs = [];
  let emit,
    hold = true;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const part of req) chunks.push(part);
    const trace = req.url.endsWith("llm");
    (trace ? traces : metrics).push(Buffer.concat(chunks));
    if (!hold || !trace) res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const cfg = {
    enabled: true,
    endpoint: "http://127.0.0.1:" + server.address().port,
    workers: { ...w, cli: join(home, "orca-ide") },
    captureContent: "worker",
    timeoutMs: 5000,
  };
  const save = (changes = {}) =>
    writeFileSync(file, JSON.stringify({ ...cfg, ...changes }));
  const base = hash(
    "queue",
    "manual",
    url(cfg, "traces").href,
    url(cfg, "metrics").href,
    [],
  );
  const store = new Store(path, hash("worker", base, runId));
  const host = {
    log: (s) => logs.push(s),
    events: {
      on(_, fn) {
        emit = fn;
        return { dispose() {} };
      },
    },
  };
  t.after(async () => {
    await deactivate();
    server.closeAllConnections();
    server.close();
    store.db.close();
    process.env.HOME = old;
    rmSync(home, { recursive: true, force: true });
  });
  const d = normalize(show(), row(show()), w);
  Object.assign(d.worker, {
    input: "SENSITIVE_INPUT",
    output: "SENSITIVE_OUTPUT",
  });
  store.enqueue(d);
  const jobs = () =>
    store.db
      .prepare(
        "SELECT signal,tries,due,owner,dispatch FROM jobs ORDER BY signal",
      )
      .all();
  save();
  activate(host);
  await until(() => traces.length === 1);
  assert(traces[0].includes("SENSITIVE_INPUT"));
  assert(jobs().some((x) => x.owner));
  save({ captureContent: "none" });
  emit({});
  assert.doesNotMatch(JSON.stringify(jobs()), /SENSITIVE/);
  await deactivate();
  assert.equal(jobs().find((x) => x.signal === "traces").tries, 1);
  hold = false;
  // Metadata queues now drain across Runs. Keep the metric pending while
  // checking that privacy cleanup alone never changes leases or retry state.
  store.db
    .prepare("UPDATE jobs SET due=? WHERE signal='metrics'")
    .run(Date.now() + 30000);
  for (const changes of [
    { workers: undefined },
    { workers: { ...cfg.workers, runId: "run_111111111111" } },
    { queueId: "other" },
    { enabled: false },
    { headers: { "X-Token": 123 } },
  ]) {
    store.db
      .prepare(
        "UPDATE jobs SET dispatch=?,owner='leased',due=? WHERE signal='traces'",
      )
      .run(JSON.stringify(d.worker), Date.now() + 30000);
    const before = jobs();
    save(changes);
    if (changes.headers) assert.equal(readConfig(), undefined);
    activate(host);
    await deactivate();
    const after = jobs();
    assert.doesNotMatch(JSON.stringify(after), /SENSITIVE/);
    assert.deepEqual(
      after.map((x) => ({ ...x })),
      before.map((x) => {
        const { input, output, ...metadata } = JSON.parse(x.dispatch);
        return { ...x, dispatch: JSON.stringify(metadata) };
      }),
    );
    assert.equal(store.dispatched(d.pane).traceId, traceId);
  }
  assert(!readFileSync(path).includes("SENSITIVE"));
  store.db.exec("UPDATE jobs SET due=0");
  save();
  activate(host);
  await until(() => !jobs().length);
  await deactivate();
  assert.equal(traces.length, 2);
  assert.equal(metrics.length, 1);
  assert.doesNotMatch(
    [traces[1], metrics[0], ...logs].join(" "),
    /SENSITIVE|input_preview|output_preview/,
  );
  const span =
    proto.opentelemetry.proto.collector.trace.v1.ExportTraceServiceRequest.decode(
      traces[1],
    ).resourceSpans[0].scopeSpans[0].spans[0];
  assert.equal(span.traceId.toString("hex"), traceId);
});

test("unconfigured discovery shares idle and startup recovery with panes without widening legacy consent", async (t) => {
  const old = process.env.HOME;
  const home = (process.env.HOME = mkdtempSync(join(tmpdir(), "auto-")));
  const dir = join(home, ".config/orca-otel-plugin");
  const bin = join(
    home,
    process.platform === "darwin"
      ? "Applications/Orca.app/Contents/Resources/bin"
      : ".local/bin",
  );
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  mkdirSync(bin, { recursive: true, mode: 0o700 });
  const cli = join(bin, process.platform === "darwin" ? "orca" : "orca-ide");
  const config = join(dir, "gtrace.json");
  let now = Date.now(),
    emit,
    tick;
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "setInterval", (fn) => {
    tick = fn;
    return { unref() {} };
  });
  const traces = [],
    metrics = [],
    logs = [];
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    (req.url.endsWith("llm") ? traces : metrics).push(Buffer.concat(parts));
    res.end();
  });
  t.after(async () => {
    await deactivate();
    server.close();
    process.env.HOME = old;
    rmSync(home, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const cfg = {
    enabled: true,
    endpoint: "http://127.0.0.1:" + server.address().port,
  };
  const save = () => writeFileSync(config, JSON.stringify(cfg));
  save();
  const host = {
    events: {
      on(_, fn) {
        emit = fn;
        return { dispose() {} };
      },
    },
    log: (m) => logs.push(m),
  };
  const other = "run_111111111111";
  const items = [show(), show(retry, "active")];
  items[0].dispatch.completedAt = new Date(now - 1000).toISOString();
  items[0].dispatch.dispatchedAt = new Date(now - 2000).toISOString();
  items[1].dispatch.runId = other;
  const update = () =>
    writeFileSync(join(home, "items"), JSON.stringify(items));
  const complete = (s) => {
    s.worker.state = "succeeded";
    Object.assign(s.dispatch, {
      status: "completed",
      dispatchedAt: new Date(now - 120000).toISOString(),
      completedAt: new Date(now).toISOString(),
      progressNote: "PRIVATE",
    });
  };
  update();
  const calls = () => readFileSync(join(home, "calls"), "utf8");
  writeFileSync(join(home, "calls"), "");
  writeFileSync(
    cli,
    `#!${process.execPath}
const fs=require("fs"),args=process.argv.slice(2),cmd=args[1];
const items=JSON.parse(fs.readFileSync("items"));
fs.appendFileSync("calls",cmd+"\\n");
if(args.includes("--run")||args[args.indexOf("--environment")+1]!=="local")process.exit(2);
const result=cmd==="worker-list"?{scope:{source:"all"},page:{hasMore:false},workers:items.map(${row.toString()})}:cmd==="worker-show"?items.find(x=>x.dispatch.id===args[args.indexOf("--dispatch")+1]):null;
console.log(JSON.stringify({ok:true,result}));`,
    { mode: 0o700 },
  );
  activate(host);
  for (const state of ["working", "done", "done"]) {
    const at = state === "working" ? 1 : 2;
    emit({
      state,
      receivedAt: at,
      paneKey: "reused",
      mainAgent: { state, stateStartedAt: at, outcome: "success" },
    });
  }
  await wait(0);
  tick();
  await until(
    () =>
      traces.length === 1 &&
      metrics.length === 1 &&
      calls().includes("worker-show"),
  );
  await wait(150);
  now += 16000;
  complete(items[1]);
  const fresh = show(child);
  complete(fresh);
  items.unshift(fresh);
  update();
  tick();
  await until(() => traces.length === 3 && metrics.length === 3);
  await deactivate();
  now += 360000; // Simulate host retirement and later event-driven reactivation.
  const late = show("ctx_111111111111");
  complete(late);
  late.dispatch.runId = "run_222222222222";
  items.push(late);
  update();
  Object.assign(cfg, {
    workers: { runId, contexts: [context] },
    captureContent: "worker",
  });
  save();
  activate(host);
  await until(() => traces.length === 4 && metrics.length === 4);
  await deactivate();
  assert.doesNotMatch(calls(), /task-list|inbox/);
  const p = proto.opentelemetry.proto.collector;
  const attrs = (s) =>
    Object.fromEntries(s.attributes.map((a) => [a.key, a.value.stringValue]));
  const spans = traces.map(
    (b) =>
      p.trace.v1.ExportTraceServiceRequest.decode(b).resourceSpans[0]
        .scopeSpans[0].spans[0],
  );
  const points = metrics.map(
    (b) =>
      p.metrics.v1.ExportMetricsServiceRequest.decode(b).resourceMetrics[0]
        .scopeMetrics[0].metrics[0].histogram.dataPoints[0],
  );
  for (const values of [spans, points])
    assert.deepEqual(values.map((s) => attrs(s)["orca.scope"]).sort(), [
      "pane_activity",
      ...Array(3).fill("worker_dispatch"),
    ]);
  assert.equal(
    new Set(spans.slice(1).map((s) => attrs(s)["orca.run.id"])).size,
    3,
  );
  assert(spans.every((s) => !s.parentSpanId));
  assert.doesNotMatch(
    [
      ...traces,
      ...metrics,
      ...logs,
      readFileSync(join(dir, "activity.sqlite")),
    ].join(" "),
    /PRIVATE|run_1111|ctx_1111|task_bbbb/,
  );
  cfg.enabled = false;
  save();
  const before = calls();
  activate(host);
  await deactivate();
  assert.equal(calls(), before);
});

test("mixed Run history beyond 100, scope changes and creator isolation", async (t) => {
  const store = new Store(":memory:", "dest");
  let now = Date.now(),
    calls = [],
    bad = true;
  t.mock.method(Date, "now", () => now);
  const other = "run_111111111111";
  const items = Array.from({ length: 125 }, (_, i) => {
    const s = show("ctx_" + i.toString(16).padStart(12, "0"));
    Object.assign(s.dispatch, {
      runId: i % 2 ? other : runId,
      dispatchedAt: new Date(now - 5000).toISOString(),
      completedAt: new Date(now).toISOString(),
    });
    return s;
  });
  items[1].dispatch.creatorDispatchId = items[0].dispatch.id;
  const lookup = async (_, signal, args) => {
    calls.push(args);
    if (args[0] === "worker-show")
      return items.find((x) => x.dispatch.id === args.at(-1));
    const start = args.includes("--cursor") ? Number(args.at(-1)) : 0;
    const data = page(
      items
        .slice(start, start + 10)
        .map((s) => ({ ...row(s), runId: s.dispatch.runId })),
      start + 10 < items.length ? String(start + 10) : undefined,
    );
    if (bad && start) data.scope = { source: "bound", run: runId };
    return data;
  };
  const c = collector(
    {},
    store,
    () => ({ captureContent: "worker" }),
    () => {},
    () => {},
    lookup,
  );
  t.after(async () => {
    await c.stop();
    store.db.close();
  });
  for (let i = 0; i < 16; i++) {
    calls = [];
    await c.wake();
    assert(calls.length <= 32);
    assert(
      calls.every(
        (a) =>
          !a.includes("--run") && ["worker-list", "worker-show"].includes(a[0]),
      ),
    );
    if (i === 0) assert(!store.dispatched(key(items[10].dispatch.id), runId));
    bad = false;
    now += 16000;
  }
  assert.equal(store.db.prepare("SELECT count(*) n FROM jobs").get().n, 250);
  const childId = items[1].dispatch.id;
  assert.equal(
    store.dispatched(key(childId), other).traceId,
    key(childId).slice(0, 32),
  );
  assert.equal(store.dispatched(key(childId), runId), undefined);
});

test("SQLite dispatch UTC and ISO completion use one time base", () => {
  const s = show();
  s.dispatch.dispatchedAt = "2026-01-01 00:00:00";
  const d = normalize(s, row(s), {});
  assert.equal(d.end - d.start, 2000);
});

test("unavailable and denied launchers fail closed for discovery and keep the pane listener", async (t) => {
  const old = process.env.HOME;
  const home = (process.env.HOME = mkdtempSync(join(tmpdir(), "unavailable-")));
  const dir = join(home, ".config/orca-otel-plugin");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const logs = [];
  let emit;
  const host = {
    events: {
      on(_, fn) {
        emit = fn;
        return { dispose() {} };
      },
    },
    log: (s) => logs.push(s),
  };
  const cli = join(home, process.platform === "darwin" ? "orca" : "orca-ide");
  const config = {
    enabled: true,
    endpoint: "http://127.0.0.1:1",
    workers: { runId, cli },
  };
  writeFileSync(join(dir, "gtrace.json"), JSON.stringify(config));
  t.after(async () => {
    await deactivate();
    process.env.HOME = old;
    rmSync(home, { recursive: true, force: true });
  });
  for (const mode of [0o600, 0o700]) {
    writeFileSync(cli, "#!/bin/sh\necho PRIVATE >&2\nexit 1\n", { mode });
    activate(host);
    await until(() =>
      logs.some((m) =>
        m.includes(
          mode === 0o600
            ? "trusted local IDE CLI not found"
            : "check runtime and permissions",
        ),
      ),
    );
    for (const state of ["working", "done"]) {
      const at = state === "working" ? 1 : 2;
      emit({
        state,
        paneKey: "pane" + mode,
        receivedAt: at,
        mainAgent: { state, stateStartedAt: at, outcome: "success" },
      });
    }
    await until(() =>
      logs.some((s) => s.includes("activity=") && s.includes("metrics failed")),
    );
    assert.equal(
      logs.filter((s) => s.includes("Worker discovery unavailable")).length,
      1,
    );
    assert.doesNotMatch(logs.join(" "), /PRIVATE|run_aaaa/);
    await deactivate();
    logs.length = 0;
    rmSync(cli);
  }
});

test("only fresh local supervised settlements can trigger dispatch-only reads", async (t) => {
  const store = new Store(":memory:", "scope");
  const settled = show();
  let inventory = [],
    calls = [],
    details = settled;
  const scan = scans(t, store, async (_, signal, args) => {
    if (args[0] === "worker-list") return page(inventory);
    calls.push(args);
    if (args[0] === "worker-show") return details;
    if (args[0] === "task-list") return { runId, tasks: [task] };
    return { messages: [message] };
  });
  // Neither an active row nor its disappearance authorizes a later probe.
  for (const unsafe of [
    ...[
      "ready",
      "starting",
      "stopping",
      "stop_unknown",
      "unsupervised",
      "unknown",
      undefined,
    ].map((workerState) => (r) => {
      r.workerState = r.projection.stage.worker = workerState;
    }),
    ...["dispatched", "active", "unknown", undefined].map((status) => (r) => {
      r.dispatchStatus = r.projection.stage.dispatch = status;
    }),
    (r) => {
      r.server = {};
    },
    (r) => {
      r.coordinatedFrom = "peer";
    },
    (r) => {
      r.hostScope = { kind: "remote" };
    },
    (r) => {
      delete r.projection;
    },
    (r) => {
      delete r.projection.host;
    },
    (r) => {
      r.projection.host.kind = "remote";
    },
    (r) => {
      r.projection.host.id = "peer";
    },
    (r) => {
      r.projection.stage.worker = "stopping";
    },
    (r) => {
      r.projection.stage.activity = "working";
    },
    (r) => {
      r.projection.outcome = "in_progress";
    },
    (r) => {
      r.projection.taskId = "task_111111111111";
    },
    (r) => {
      r.terminalState = "release_pending";
    },
    (r) => {
      r.terminalState = "active";
    },
    (r) => {
      r.resource = null;
    },
    (r) => {
      r.resource.ownerDispatchId = child;
    },
    (r) => {
      r.projection.resource.state = "transferred";
    },
  ]) {
    const candidate = row(settled);
    unsafe(candidate);
    inventory = [candidate];
    await scan();
    inventory = [];
    await scan();
    assert.deepEqual(calls, [], String(unsafe));
  }
  inventory = [row(settled), { ...row(settled), server: {} }];
  await scan();
  assert.deepEqual(calls, []);
  // Even a previously eligible lookup that failed must not be retried by ID alone.
  inventory = [row(settled)];
  details = { ...settled, server: {} };
  await scan();
  assert.deepEqual(calls, [["worker-show", "--dispatch", id]]);
  calls = [];
  inventory = [];
  await scan();
  assert.deepEqual(calls, []);
  inventory = [row(settled)];
  details = settled;
  await scan();
  await scan();
  assert.deepEqual(calls, [
    ["worker-show", "--dispatch", id],
    ["task-list", "--run", runId],
    ["inbox", "--run", runId, "--limit", "100"],
  ]);
  assert.equal(store.db.prepare("SELECT count(*) n FROM jobs").get().n, 2);
});

test("implicit binding or partial host errors on either page invalidate the pass", async (t) => {
  const store = new Store(":memory:", "scope");
  let badPage = 0,
    issue,
    calls = [],
    now = Date.now();
  t.mock.method(Date, "now", () => now);
  const logs = [];
  const c = collector(
    w,
    store,
    () => ({ captureContent: "worker" }),
    (m) => logs.push(m),
    () => {},
    async (_, signal, args) => {
      calls.push(args[0]);
      const tail = args.includes("--cursor");
      const result = page(
        [row(show(tail ? child : id))],
        tail ? undefined : "cursor",
      );
      if (Number(tail) === badPage) Object.assign(result, issue);
      return result;
    },
  );
  t.after(async () => {
    await c.stop();
    store.db.close();
  });
  for (badPage = 0; badPage < 2; badPage++) {
    for (issue of [
      { scope: { source: "bound", run: runId } },
      { scope: { source: "flag", run: runId } },
      { scope: { source: "all", run: runId } },
      { partialHostErrors: [{ error: "PRIVATE" }] },
    ]) {
      calls = [];
      now += 16000;
      await c.wake();
      assert.deepEqual(calls, Array(badPage + 1).fill("worker-list"));
      assert.match(logs.at(-1), /coverage incomplete/);
    }
  }
  assert.doesNotMatch(logs.join(" "), /PRIVATE|run_aaaa/);
});

test("a new Run appearing mid-snapshot cannot inherit text permission from the previous Run", async (t) => {
  const store = new Store(":memory:", "scope");
  const allowed = show(),
    other = show(child);
  other.dispatch.runId = "run_111111111111";
  let fresh = false,
    calls = [];
  const scan = scans(t, store, async (_, signal, args) => {
    if (args[0] === "worker-list") {
      if (args.includes("--cursor")) {
        fresh = true;
        return page([row(allowed)]);
      }
      return fresh
        ? page([row(other), row(allowed)])
        : page([row(allowed)], "snapshot");
    }
    if (args[0] === "worker-show") return args.at(-1) === id ? allowed : other;
    calls.push(args);
    if (args[0] === "task-list") return { runId, tasks: [task] };
    return { messages: [message] };
  });
  await scan();
  assert(!store.dispatched(key(child), other.dispatch.runId));
  await scan();
  await scan(true);
  assert.deepEqual(calls, [
    ["task-list", "--run", runId],
    ["inbox", "--run", runId, "--limit", "100"],
  ]);
  const traces = store.db
    .prepare("SELECT dispatch FROM jobs WHERE signal='traces' ORDER BY rowid")
    .all();
  assert.equal(traces.length, 2);
  assert.match(traces[0].dispatch, /request.*answer/);
  assert.doesNotMatch(traces[1].dispatch, /request|answer|input|output/);
});
