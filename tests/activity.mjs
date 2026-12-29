import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  existsSync,
} from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import proto from "../node_modules/@opentelemetry/otlp-transformer/build/src/generated/root.js";
import { sanitize } from "../src/activity.ts";
import { Store } from "../src/store.ts";
import { encode, send } from "../src/export.ts";
import { url } from "../src/config.ts";
const collector = proto.opentelemetry.proto.collector;
const decodeTrace = (b) =>
  collector.trace.v1.ExportTraceServiceRequest.decode(b).resourceSpans;
const decodeMetrics = (b) =>
  collector.metrics.v1.ExportMetricsServiceRequest.decode(b).resourceMetrics;
const attributes = (a) =>
  Object.fromEntries(a.map((x) => [x.key, x.value.stringValue]));
const base = 1740000000000;
function event(paneKey, state, n, outcome) {
  return {
    paneKey,
    workspaceId: null,
    title: "PRIVATE",
    sessionId: "PRIVATE",
    state,
    receivedAt: base + n + 1,
    mainAgent: { state, stateStartedAt: base + n, outcome },
  };
}
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "orca-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "test.sqlite");
}
test("no identity, unconfirmed result, stale events, waiting, consecutive activity", (t) => {
  const db = new Store(fixture(t), "fixture");
  const record = (...args) => db.record(sanitize(event("pane", ...args)));
  assert.equal(sanitize(event("", "working", 1)), undefined);
  assert.equal(
    sanitize({ ...event("a", "working", 1), mainAgent: undefined }),
    undefined,
  );
  record("done", 1, "success");
  record("working", 2);
  record("done", 3, "unconfirmed");
  record("done", 4, "success");
  record("working", 10);
  record("working", 11);
  record("blocked", 12);
  record("waiting", 14);
  record("done", 13, "success");
  assert.equal(db.claim(), undefined);
  record("working", 15);
  record("done", 18, "success");
  record("done", 18, "success");
  record("working", 19);
  record("done", 18, "success");
  record("done", 20, "failure");
  for (const n of [10, 19]) {
    const job = db.claim();
    assert.equal(job.start, base + n);
    assert.equal(job.signal, "metrics");
    db.finish(job, true);
  }
  assert.equal(db.claim(), undefined);
  db.db.close();
});
test("two writers, restart, expired lease and independent signal completion", (t) => {
  const file = fixture(t);
  const a = new Store(file, "fixture"),
    b = new Store(file, "fixture");
  for (const s of [a, b]) s.record(sanitize(event("p", "working", 10)));
  a.sample(sanitize(event("p", "working", 10)).pane, base + 10, "codex");
  for (const s of [b, a]) s.record(sanitize(event("p", "done", 20, "success")));
  const tr = a.claim(),
    mt = b.claim();
  assert.equal(tr.signal, "traces");
  assert.equal(mt.signal, "metrics");
  assert(!a.claim());
  a.finish(tr, true);
  a.db.close();
  b.db.close();
  const next = new Store(file, "fixture");
  assert(!next.claim());
  const retry = next.claim(Date.now() + 31000);
  assert.equal(retry.signal, "metrics");
  next.finish(mt, true);
  next.finish(retry, false);
  assert(!next.claim());
  assert.equal(next.claim(Date.now() + 10000).tries, 1);
  next.db.close();
});
test("disabled worker cannot subscribe or touch state", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "disabled-"));
  const old = process.env.HOME;
  process.env.HOME = home;
  try {
    const dir = join(home, ".config/orca-otel-plugin");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "gtrace.json"), '{"enabled":false}');
    const { default: activate } = await import("../src/main.ts");
    activate({ events: { on: () => assert.fail() } });
    assert(!existsSync(join(dir, "activity.sqlite")));
  } finally {
    process.env.HOME = old;
    rmSync(home, { recursive: true, force: true });
  }
});
test("synthetic Chat, Bot and Worker share the same public shape; decode both signals", async (t) => {
  const server = createServer(async (req, res) => {
    const data = [];
    for await (const c of req) data.push(c);
    const b = Buffer.concat(data);
    assert.equal(req.headers["content-type"], "application/x-protobuf");
    assert.equal(req.headers["x-token"], "PRIVATE");
    assert(!b.includes("PRIVATE"));
    received.push([req.url, b]);
    res.end();
  });
  const received = [];
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const endpoint = "http://127.0.0.1:" + server.address().port;
  const config = {
    endpoint,
    headers: { "X-Token": "PRIVATE" },
    resourceAttributes: {
      session_id: "PRIVATE",
      env: "test",
      team: "Bearer PRIVATE",
    },
  };
  assert.equal(
    url(
      { endpoint: endpoint + "/v1/traces", metricsPath: "v1/metrics" },
      "metrics",
    ).href,
    endpoint + "/v1/metrics",
  );
  const file = fixture(t);
  const store = new Store(file, "fixture");
  const outcomes = ["success", "failure", "cancellation"];
  for (const pane of ["chat", "bot", "worker"]) {
    const start = sanitize(event(pane, "working", 10));
    store.record(start);
    store.sample(start.pane, start.at, "codex");
  }
  for (const [i, pane] of ["chat", "bot", "worker"].entries())
    store.record(sanitize(event(pane, "done", 1510, outcomes[i])));
  for (let i = 0; i < 6; i++) {
    const job = store.claim();
    const bodies = encode(job, config);
    assert.deepEqual(bodies, encode(job, config));
    const { kind } = await send(job.signal, bodies[job.signal], config);
    assert.equal(kind, "accepted");
    store.finish(job, true);
  }
  assert(!store.claim());
  store.db.close();
  assert(!readFileSync(file).includes("PRIVATE"));
  assert.equal(received.length, 6);
  const ids = new Set();
  for (let i = 0; i < 3; i++) {
    const [a, tr] = received[2 * i],
      [b, mt] = received[2 * i + 1];
    assert.equal(a, "/v1/write/otel-llm");
    assert.equal(b, "/v1/write/otel-metrics");
    const rs = decodeTrace(tr),
      rm = decodeMetrics(mt);
    assert.equal(rs.length, 1);
    assert.equal(rm.length, 1);
    assert.deepEqual(rs[0].resource, rm[0].resource);
    const spans = rs.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans));
    assert.deepEqual(
      spans.map((s) => s.name),
      ["invoke_agent"],
    );
    const s = spans[0];
    ids.add(s.traceId.toString("hex"));
    assert.equal(s.parentSpanId?.length ?? 0, 0);
    assert.equal(s.status.code, i ? 2 : 1);
    assert.equal(attributes(s.attributes)["orca.outcome"], outcomes[i]);
    assert.equal(
      s.startTimeUnixNano.toString(),
      String(BigInt(base + 10) * 1000000n),
    );
    const metrics = rm.flatMap((r) => r.scopeMetrics.flatMap((s) => s.metrics));
    assert.deepEqual(
      metrics.map((m) => m.name),
      ["gen_ai.workflow.duration"],
    );
    const h = metrics[0].histogram;
    assert.equal(h.aggregationTemporality, 1);
    assert.equal(h.dataPoints.length, 1);
    const point = h.dataPoints[0];
    assert.equal(point.sum, 1.5);
    assert.equal(Number(point.count), 1);
    assert.equal(Number(point.bucketCounts[1]), 1);
    assert.deepEqual(attributes(point.attributes), {
      "orca.scope": "pane_activity",
      final_status: i === 2 ? "cancelled" : "completed",
      status: i ? "error" : "completed",
    });
  }
  assert.equal(ids.size, 3);
});
test("unattributed pane retries only metrics after HTTP 503 and restart", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "retry-"));
  const old = process.env.HOME;
  process.env.HOME = home;
  const { default: activate, deactivate } = await import("../src/main.ts");
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    if (requests.length === 1) res.statusCode = 503;
    res.end();
  });
  t.after(async () => {
    await deactivate();
    process.env.HOME = old;
    server.close();
    rmSync(home, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const dir = join(home, ".config/orca-otel-plugin");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "gtrace.json"),
    JSON.stringify({
      enabled: true,
      endpoint: "http://127.0.0.1:" + server.address().port,
      tracePath: "v1/traces",
      metricsPath: "v1/metrics",
    }),
  );
  let emit;
  const host = {
    events: {
      on(_, fn) {
        emit = fn;
        return { dispose() {} };
      },
    },
  };
  activate(host);
  emit(event("example", "working", 1));
  await deactivate();
  activate(host);
  await new Promise((resolve) => setImmediate(resolve));
  emit(event("example", "done", 100, "success"));
  for (let i = 0; i < 80 && requests.length < 1; i++)
    await new Promise((r) => setTimeout(r, 50));
  await deactivate();
  assert.deepEqual(requests, ["/v1/metrics"]);
  await new Promise((r) => setTimeout(r, 1100));
  activate(host);
  emit(event("example", "working", 1));
  emit(event("example", "done", 100, "success"));
  for (let i = 0; i < 50 && requests.length < 2; i++)
    await new Promise((r) => setTimeout(r, 50));
  await deactivate();
  assert.deepEqual(requests, ["/v1/metrics", "/v1/metrics"]);
});
test("retained jobs and open windows belong only to their original configuration", (t) => {
  const file = fixture(t);
  const a = new Store(file, "old");
  a.record(sanitize(event("active", "working", 1)));
  a.record(sanitize(event("done", "working", 1)));
  a.record(sanitize(event("done", "done", 2, "success")));
  a.db.close();
  const b = new Store(file, "new");
  b.record(sanitize(event("active", "done", 2, "success")));
  assert(!b.claim());
  b.db.close();
  const restored = new Store(file, "old");
  assert.equal(restored.claim().signal, "metrics");
  assert(!restored.claim());
  restored.db.close();
});

test("legacy migration and late lookup cannot change a leased pair", (t) => {
  const file = fixture(t);
  const previous = new Store(file, "fixture");
  previous.record(sanitize(event("pane", "working", 1)));
  previous.sample(
    sanitize(event("pane", "working", 1)).pane,
    base + 1,
    "codex",
  );
  previous.record(sanitize(event("pane", "done", 2, "success")));
  previous.db.exec("ALTER TABLE jobs DROP COLUMN executor");
  previous.db.close();
  const db = new Store(file, "fixture");
  const first = db.claim();
  assert.equal(first.executor, null);
  db.identify(first.pane, first.start, "codex");
  assert.equal(db.claim().executor, null);
  db.db.close();
});

test("executor enriches the span without changing metric dimensions", () => {
  const interval = { pane: "example", start: 1, end: 2, outcome: "success" };
  const config = { enabled: true, endpoint: "http://127.0.0.1" };
  const body = encode({ ...interval, executor: "codex" }, config);
  assert.deepEqual(body.metrics, encode(interval, config).metrics);
  assert.equal(
    attributes(decodeTrace(body.traces)[0].scopeSpans[0].spans[0].attributes)[
      "orca.executor"
    ],
    "codex",
  );
});

test("pane evidence, held lookups, restart deadlines and late delivery", (t) => {
  const file = fixture(t);
  let store = new Store(file, "scope");
  const queue = (pane, agent, task, lookup = true) => {
    store.record({ pane, state: "working", at: 1 }, false, {
      inputKind: "launch",
      launched: true,
    });
    store.sample(pane, 1, agent, task);
    return store.record(
      { pane, state: "done", at: 2, outcome: "success" },
      lookup,
    ).lookupStart;
  };
  function take(expected, now = Date.now()) {
    const signals = [];
    for (let job; (job = store.claim(now));) {
      signals.push(job.signal);
      store.finish(job, true);
    }
    assert.deepEqual(signals.sort(), expected);
  }
  const both = ["metrics", "traces"];
  for (const task of ["present", "absent_at_snapshot"]) {
    assert.equal(queue(task, "unknown", task), 1);
    take([], 0);
    store.identify(task, 1, "unknown");
    take(both);
  }
  assert.equal(queue("executor", "antigravity"), undefined);
  take(both);
  queue("resolved", "unknown");
  take([], 0);
  store.identify("resolved", 1, "codex");
  store.identify("resolved", 1, "unknown");
  const rows = store.db.prepare("SELECT executor,launched FROM jobs").all();
  assert(rows.every((r) => r.executor === "codex" && r.launched === 1));
  take(both);
  queue("miss", "unknown");
  store.identify("miss", 1, "unknown");
  store.identify("miss", 1, "codex");
  take(["metrics"]);
  queue("restart", "unknown");
  queue("known", "unknown", "present");
  store.db.close();
  store = new Store(file, "scope");
  take([], 0);
  const later = Date.now() + 1000;
  const leased = store.claim(later);
  assert.equal(leased.signal, "metrics");
  store.identify("restart", 1, "codex");
  store.finish(leased, false);
  store.identify("restart", 1, "antigravity");
  take(["metrics", "metrics", "traces"], later + 2000);
  store.db.close();
});

test("upgrade preserves queued unknown traces and partial deliveries", (t) => {
  const file = fixture(t);
  const old = new Store(file, "scope");
  const insert = old.db.prepare(
    "INSERT INTO jobs(pane,start,end,outcome,signal,tries,created) VALUES(?,1,2,'success',?,?,?)",
  );
  for (const signal of ["metrics", "traces"]) {
    insert.run("scope:pair", signal, 0, Date.now());
    insert.run("scope:" + signal, signal, 1, Date.now());
  }
  old.db.close();
  const store = new Store(file, "scope");
  for (const signal of ["metrics", "metrics", "traces", "traces"]) {
    const job = store.claim();
    assert.equal(job.signal, signal);
    store.finish(job, true);
  }
  assert(!store.claim());
  store.db.close();
});
