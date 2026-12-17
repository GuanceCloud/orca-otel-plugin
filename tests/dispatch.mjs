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
const row = (s) => ({
  dispatchId: s.dispatch.id,
  runId,
  taskId,
  dispatchStatus: s.dispatch.status,
});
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
test("activated plugin runs a scoped CLI, follows pages and exports independent protobuf signals", async (t) => {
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
 if(args[0]!=="orchestration"||get("--environment")!=="local"||!args.includes("--full")||process.env.ORCA_TERMINAL_HANDLE||cmd!=="worker-show"&&get("--run")!==runId)process.exit(1);
 fs.appendFileSync("calls",cmd+"\\n");
 let result;
 if(cmd==="worker-list"){
 const tail=get("--cursor")==="opaque:2";
 const taskId=task.id;const workers=(tail?[shows[0],shows[2]]:[shows[0],shows[1]]).map(${row.toString()});
 result={workers,scope:{run:runId,source:"flag"},page:{hasMore:!tail,nextCursor:tail?null:"opaque:2"}};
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
  const s = show();
  s.dispatch.dispatchedAt = new Date(Date.now() - 5000).toISOString();
  s.dispatch.completedAt = new Date().toISOString();
  const responses = {
    "worker-list": {
      workers: [row(s)],
      scope: { source: "flag", run: runId },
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
  scope: { source: "flag", run: runId },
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
      assert.equal(store.dispatched(key(id)), undefined);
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
      const next = rows.length > 10 ? "cursor" + snapshots.size : undefined;
      if (next) snapshots.set(next, rows.slice(10));
      return page(rows.slice(0, 10), next);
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
      assert(!store.dispatched(key(id)));
      active.dispatch.status = "completed";
      items.unshift(show(child));
    }
    if (round === 2) {
      for (const i of [id, child, active.dispatch.id, items[29].dispatch.id])
        assert(store.dispatched(key(i)), i);
      assert.match(
        store.db
          .prepare("SELECT dispatch FROM jobs WHERE pane=? AND signal='traces'")
          .get("scope:" + key(id)).dispatch,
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
