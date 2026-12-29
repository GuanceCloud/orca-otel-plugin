import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
  readdirSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import proto from "../node_modules/@opentelemetry/otlp-transformer/build/src/generated/root.js";
import activate, { deactivate } from "../src/main.ts";
import { Store } from "../src/store.ts";
import { hooks } from "../src/hooks.ts";
import { resolver } from "../src/source.ts";

function decode(bytes) {
  const [resource] =
    proto.opentelemetry.proto.collector.trace.v1.ExportTraceServiceRequest.decode(
      bytes,
    ).resourceSpans;
  const spans = resource.scopeSpans[0].spans;
  assert.equal(spans.length, 1);
  assert.equal(spans[0].parentSpanId?.length ?? 0, 0);
  return Object.fromEntries(
    spans[0].attributes.map((a) => [a.key, a.value.stringValue]),
  );
}
const terminalId = "PRIVATE-terminal";
const event = (state, at) => ({
  terminalId,
  paneKey: "PRIVATE-pane",
  workspaceId: "PRIVATE-internal",
  workspaceListId: "PRIVATE-list",
  sessionId: "PRIVATE-session",
  state,
  receivedAt: at,
  mainAgent: { state, stateStartedAt: at, outcome: "success" },
});
function sandbox(t) {
  const old = process.env.HOME;
  const home = (process.env.HOME = mkdtempSync(join(tmpdir(), "native-")));
  const root = join(home, ".config/orca-otel-plugin");
  mkdirSync(root, { recursive: true });
  t.after(async () => {
    await deactivate();
    process.env.HOME = old;
    rmSync(home, { recursive: true, force: true });
  });
  return {
    file: join(root, "activity.sqlite"),
    save: (c) => writeFileSync(join(root, "gtrace.json"), JSON.stringify(c)),
  };
}
function host(call) {
  const handlers = new Map();
  const on = (k, f) => {
    handlers.set(k, f);
    return {
      dispose() {
        handlers.delete(k);
      },
    };
  };
  const logs = [];
  return {
    api: { major: 1, minor: 10 },
    grantedCapabilities: ["agent:read"],
    events: { on },
    hooks: { on },
    host: { call },
    log: (m) => logs.push(m),
    logs,
    handlers,
    fire: (key, e) => handlers.get(key)(e),
  };
}
test("native API only, working snapshot and pre-send hints survive restart and reach the loopback receiver", async (t) => {
  const { file, save } = sandbox(t);
  const payloads = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    payloads.push([req.url, Buffer.concat(chunks)]);
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  save({
    enabled: true,
    endpoint: "http://127.0.0.1:" + server.address().port,
    workers: { runId: "PRIVATE", cli: "/PRIVATE" },
    captureContent: "worker",
  });
  let reads = 0,
    at = 0;
  const calls = [];
  const api = host(async (method, arg) => {
    calls.push([method, arg]);
    return {
      agents: [
        {
          terminalId,
          agent: "codex",
          state: "working",
          stateStartedAt: at,
          get title() {
            reads++;
          },
          task: {
            get title() {
              reads++;
            },
          },
        },
      ],
    };
  });
  const sensitive = {
    terminalId,
    agent: "codex",
    inputKind: "orchestration",
    get prompt() {
      reads++;
    },
    get command() {
      reads++;
    },
    get env() {
      reads++;
    },
  };
  activate(api);
  assert.equal(api.fire("agent.launch.before", sensitive), undefined);
  assert.equal(api.fire("agent.prompt.before", sensitive), undefined);
  at = Date.now();
  const emit = (s, n) => api.fire("agent.status.changed", event(s, at + n));
  emit("working", 0);
  emit("working", 0);
  await delay(15);
  emit("blocked", 1);
  emit("waiting", 2);
  await deactivate();
  assert.equal(api.handlers.size, 0);
  activate(api);
  await delay(5);
  emit("done", 3);
  emit("done", 3);
  for (let i = 0; i < 100 && payloads.length < 2; i++) await delay(10);
  await deactivate();
  assert.equal(reads, 0);
  assert.deepEqual(calls, [["agents.list", { workspaceId: "PRIVATE-list" }]]);
  assert.equal(payloads.length, 2);
  const span = decode(payloads.find(([url]) => url.endsWith("llm"))[1]);
  assert.equal(span["orca.executor"], "codex");
  assert.equal(span["orca.task.observation"], "present");
  assert.equal(span["orca.input.kind"], "orchestration");
  assert.equal(span["orca.launch.observed"], "true");
  assert.equal(span["orca.scope"], "pane_activity");
  assert(
    !Object.keys(span).some((k) =>
      /dispatch|session|token|messages|preview|output|worker/.test(k),
    ),
  );
  for (const bytes of [
    readFileSync(file),
    Buffer.from(api.logs.join(" ")),
    ...payloads.map((p) => p[1]),
  ])
    assert(!bytes.includes("PRIVATE"));
  assert.match(api.logs.join(" "), /Legacy Worker settings ignored/);
});
test("cache refresh waits for the same working state and collapses conflicting snapshots", async (t) => {
  const { save, file } = sandbox(t);
  save({ enabled: true, endpoint: "http://127.0.0.1:1" });
  let calls = 0;
  const api = host(() => ({
    agents: [
      {
        terminalId,
        agent: ++calls === 1 ? "codex" : "antigravity",
        state: "working",
        stateStartedAt: 1,
        task: calls === 1 ? null : {},
      },
    ],
  }));
  activate(api);
  api.fire("agent.status.changed", event("working", 1));
  await delay(1250);
  assert.equal(calls, 2);
  api.fire("agent.status.changed", event("waiting", 2));
  await deactivate();
  const db = new Store(file, "test");
  const pane = db.db.prepare("SELECT task,executor FROM panes").get();
  assert.equal(pane.task, "unknown");
  assert.equal(pane.executor, "unknown");
  db.db.close();
});
test("unique matching task observation requires a scoped, current snapshot and explicit null for absence", async () => {
  const current = event("working", 1);
  const row = {
    terminalId,
    agent: "codex",
    state: "working",
    stateStartedAt: 1,
  };
  for (const [rows, expected] of [
    [[{ ...row, task: null }], "absent_at_snapshot"],
    [[{ ...row, task: {} }], "present"],
    [[row], undefined],
    [[{ ...row, task: 1 }], undefined],
    [[row, row]],
    [[{ ...row, sessionId: "other", task: {} }]],
    [[{ ...row, stateStartedAt: 2, task: {} }]],
    [[{ ...row, state: "done", task: {} }]],
  ]) {
    let observed;
    await resolver(host(() => ({ agents: rows })))(current, (_, task) => {
      observed = task;
    })();
    assert.equal(observed, expected);
  }
  for (const key of ["workspaceListId", "terminalId", "workspaceId"]) {
    assert.equal(
      resolver(host(() => assert.fail()))(
        { ...current, [key]: null },
        () => {},
      ),
      undefined,
    );
  }
});
test("hooks are one-shot, reject ambiguous and stale attempts, and never block", () => {
  const api = host();
  const hints = hooks(api, () => true);
  const fire = (id = terminalId, kind = "driving") =>
    api.fire("agent.prompt.before", {
      terminalId: id,
      inputKind: kind,
      agent: "codex",
    });
  fire();
  fire();
  assert(!hints.take(terminalId, Date.now()));
  fire();
  assert(!hints.take(terminalId, Date.now() + 6000));
  fire();
  assert(!hints.take("other", Date.now()));
  assert.equal(hints.take(terminalId, Date.now()).inputKind, "driving");
  assert(!hints.take(terminalId, Date.now()));
  fire(terminalId, "PRIVATE");
  assert(!hints.take(terminalId, Date.now()));
  fire();
  for (let i = 0; i < 256; i++) fire("other" + i);
  assert(!hints.take(terminalId, Date.now()));
  hints.dispose();
});
test("late results cannot relabel closed, blocked or reused windows", (t) => {
  const { file } = sandbox(t);
  const db = new Store(file, "scope");
  const record = (state, at) =>
    db.record({ pane: "p", state, at, outcome: "success" });
  record("working", 1);
  record("blocked", 2);
  db.sample("p", 1, "codex", "present");
  record("working", 3);
  db.sample("p", 3, "antigravity", "absent_at_snapshot");
  record("done", 4);
  record("working", 5);
  db.sample("p", 3, "codex", "present");
  record("done", 6);
  for (const [start, signal, task] of [
    [1, "traces", "absent_at_snapshot"],
    [1, "metrics", "absent_at_snapshot"],
    [5, "metrics", null],
  ]) {
    const job = db.claim();
    assert.deepEqual([job.start, job.signal, job.task], [start, signal, task]);
    db.finish(job, true);
  }
  assert(!db.claim());
  db.db.close();
});
test("disabled upgrade erases all legacy dispatch payloads and isolates even a matching queue", async (t) => {
  const { file, save } = sandbox(t);
  const db = new Store(file, "scope");
  for (const scope of ["scope", "other"]) {
    db.db
      .prepare(
        "INSERT INTO jobs(pane,start,end,signal,created,dispatch) VALUES(?,1,2,'traces',?,?)",
      )
      .run(
        scope + ":p",
        Date.now(),
        JSON.stringify({ input: "PRIVATE", output: "PRIVATE" }),
      );
  }
  db.db.close();
  save({ enabled: false });
  activate(host());
  await deactivate();
  assert(!readFileSync(file).includes("PRIVATE"));
  const reopened = new Store(file, "scope");
  assert.equal(
    reopened.db
      .prepare("SELECT count(*) AS n FROM jobs WHERE dispatch='{}'")
      .get().n,
    2,
  );
  assert(!reopened.claim());
  reopened.db.close();
});
test("only the scoped discovery adapter can query orchestration metadata", () => {
  for (const name of readdirSync("src").filter((f) => f.endsWith(".ts"))) {
    assert.doesNotMatch(
      readFileSync(join("src", name), "utf8"),
      /inbox|launcher-path|worker-read|worker-start|run-use|--from|--include-remote|--preamble/,
    );
    if (!["launcher.ts", "discovery.ts"].includes(name))
      assert.doesNotMatch(
        readFileSync(join("src", name), "utf8"),
        /child_process|worker-list|worker-show|task-list/,
      );
  }
});
test("approval before configuration starts discovery without an event and disabling removes handlers", async (t) => {
  const { file, save } = sandbox(t);
  const api = host();
  activate(api);
  assert.equal(api.handlers.size, 0);
  save({ enabled: true, endpoint: "http://127.0.0.1:1" });
  await delay(850);
  assert(api.handlers.has("agent.status.changed"));
  const db = new Store(file, "other");
  assert.equal(
    db.db.prepare("SELECT count(*) n FROM coord_observers").get().n,
    1,
  );
  save({ enabled: false });
  await delay(850);
  assert.equal(api.handlers.size, 0);
  db.db.close();
});

test("failed and timed out completion lookups release only duration metrics", async (t) => {
  const { save } = sandbox(t);
  const received = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    assert(!body.includes("PRIVATE"));
    assert(req.url.endsWith("metrics"));
    const metric =
      proto.opentelemetry.proto.collector.metrics.v1.ExportMetricsServiceRequest.decode(
        body,
      ).resourceMetrics[0].scopeMetrics[0].metrics[0];
    received.push(metric.histogram.dataPoints[0].sum);
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  save({
    enabled: true,
    endpoint: "http://127.0.0.1:" + server.address().port,
  });
  let calls = 0;
  const api = host(async () => {
    if (++calls === 1) throw Error("PRIVATE");
    await delay(180);
    return {
      agents: [
        { terminalId, state: "done", stateStartedAt: 3001, agent: "codex" },
      ],
    };
  });
  activate(api);
  for (const [index, at] of [1, 2001].entries()) {
    api.fire("agent.status.changed", {
      ...event("working", at),
      workspaceId: null,
    });
    api.fire("agent.status.changed", event("done", at + 1000));
    for (let i = 0; i < 300 && received.length <= index; i++) await delay(10);
    await delay(220);
  }
  await deactivate();
  assert.equal(calls, 2);
  assert.deepEqual(received, [1, 1]);
  assert.doesNotMatch(api.logs.join(" "), /PRIVATE|traces accepted/);
});
