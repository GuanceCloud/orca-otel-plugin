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
