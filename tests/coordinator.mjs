import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import proto from "../node_modules/@opentelemetry/otlp-transformer/build/src/generated/root.js";
import { diagnostics } from "../src/diagnostics.ts";
import activate, { deactivate } from "../src/main.ts";

const exec = promisify(execFile);
const collector = proto.opentelemetry.proto.collector;
const decodeTrace = (b) =>
  collector.trace.v1.ExportTraceServiceRequest.decode(b).resourceSpans;
const decodeMetrics = (b) =>
  collector.metrics.v1.ExportMetricsServiceRequest.decode(b).resourceMetrics;
const attrs = (list) =>
  Object.fromEntries(list.map((x) => [x.key, x.value.stringValue]));

const cliEntry = resolve("scripts/orca-otel.mjs");

function createFakeOrca(dir) {
  const stub = join(dir, "fake-orca");
  const stateFile = join(dir, "orca-stub-state.json");
  const logFile = join(dir, "orca-stub-calls.jsonl");
  writeFileSync(
    stub,
    `#!/usr/bin/env node
const { appendFileSync, readFileSync, existsSync } = require("node:fs");
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + "\\n");
const state = existsSync(${JSON.stringify(stateFile)})
  ? JSON.parse(readFileSync(${JSON.stringify(stateFile)}, "utf8"))
  : {};
const sub = args[1];
let next = state[sub];
const marker=require("node:path").join(require("node:path").dirname(process.argv[1]),"attempt");
if(next?.once && !existsSync(marker)){appendFileSync(marker,"1");next=next.once;}
if (!next) {
  console.log(JSON.stringify({ ok: true, result: {} }));
  process.exit(0);
}
if (next.stderr) process.stderr.write(next.stderr);
if (next.delay) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,next.delay);
if (next.text) process.stdout.write(next.text);
else console.log(JSON.stringify(next.body));
process.exit(next.exit ?? 0);
`,
    { mode: 0o700 },
  );
  return {
    stub,
    setResponses(map) {
      writeFileSync(stateFile, JSON.stringify(map));
    },
    calls() {
      if (!existsSync(logFile)) return [];
      return readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    },
  };
}

async function setupSandbox(t, handler) {
  const dir = mkdtempSync(join(tmpdir(), "orca-coord-"));
  const home = join(dir, "home");
  const cfgDir = join(home, ".config/orca-otel-plugin");
  mkdirSync(cfgDir, { recursive: true });
  const received = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    received.push({ url: req.url, headers: req.headers, body });
    if (handler) handler(req, res, received.length);
    else res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  const endpoint = "http://127.0.0.1:" + port;
  const config = {
    enabled: true,
    endpoint,
    tracePath: "v1/traces",
    metricsPath: "v1/metrics",
    headers: { "X-Token": "PRIVATE-TOKEN" },
    resourceAttributes: { env: "test", agent_name: "orca_coord_test" },
  };
  writeFileSync(join(cfgDir, "gtrace.json"), JSON.stringify(config));
  const orca = createFakeOrca(dir);
  const env = {
    HOME: home,
    PATH: process.env.PATH,
    ORCA_CLI_COMMAND: orca.stub,
    ORCA_TERMINAL_HANDLE: "orca_session_id:PRIVATE-COORD-SESSION",
    XDG_CONFIG_HOME: join(home, "xdg-cfg"),
    XDG_DATA_HOME: join(home, "xdg-data"),
  };
  t.after(async () => {
    await deactivate();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  async function runCli(args, options = {}) {
    return exec(process.execPath, [cliEntry, ...args], {
      env: options.env ?? env,
      ...options,
    });
  }
  return {
    dir,
    home,
    cfgDir,
    dbPath: join(cfgDir, "activity.sqlite"),
    configPath: join(cfgDir, "gtrace.json"),
    endpoint,
    received,
    orca,
    env,
    runCli,
  };
}

test("explicit coordinator root binds worker-start receipt, settles via check, and exports OTLP immediately", async (t) => {
  const s = await setupSandbox(t);
  const runId = "run_PRIVATE111111";
  const taskId = "task_PRIVATE222222";
  const dispatchId = "ctx_PRIVATE333333";

  s.orca.setResponses({
    "worker-start": {
      body: {
        ok: true,
        result: {
          runId,
          taskId,
          dispatchId,
          state: "outcome_unknown",
          stage: "turn_start_unobserved",
        },
      },
    },
    "worker-show": {
      body: {
        ok: true,
        result: {
          dispatch: {
            id: dispatchId,
            runId,
            taskId,
            status: "completed",
            completedAt: 1600,
          },
        },
      },
    },
    check: {
      body: {
        ok: true,
        result: {
          messages: [
            {
              id: "msg_1",
              type: "worker_done",

              body: "PRIVATE REPLY BODY",
              payload: JSON.stringify({
                dispatchId,
                taskId,
                outcome: "succeeded",
              }),
            },
          ],
        },
      },
    },
  });

  const opStart = JSON.parse(
    (await s.runCli(["op-start", "--at", "1000", "--json"])).stdout,
  );
  assert.equal(opStart.ok, true);
  assert.match(opStart.opId, /^op_[a-f0-9]{32}$/);

  const ws = await s.runCli([
    "worker-start",
    "--dispatched-at",
    "1100",
    "--environment",
    "local",
    "--spec",
    "PRIVATE TASK SPEC --op fake",
    "--worktree",
    "current",
    "--agent",
    "codex",
    "--json",
  ]);
  const wsJson = JSON.parse(ws.stdout);
  assert.equal(wsJson.result.dispatchId, dispatchId);
  assert.deepEqual(s.orca.calls()[0], [
    "orchestration",
    "worker-start",
    "--environment",
    "local",
    "--spec",
    "PRIVATE TASK SPEC --op fake",
    "--worktree",
    "current",
    "--agent",
    "codex",
    "--json",
  ]);

  const chk = await s.runCli(["check", "--json"]);
  assert.equal(JSON.parse(chk.stdout).ok, true);
  assert.equal(s.received.length, 2);

  const opEnd = JSON.parse(
    (await s.runCli(["op-end", "--at", "1800", "--json"])).stdout,
  );
  assert.equal(opEnd.ok, true);
  assert.equal(opEnd.durationMs, 800);
  assert.equal(opEnd.accepted, 2);
  assert.equal(s.received.length, 4);

  const [childTraceReq, childMetricReq, rootTraceReq, rootMetricReq] =
    s.received;
  assert.equal(childTraceReq.url, "/v1/traces");
  assert.equal(childMetricReq.url, "/v1/metrics");
  assert.equal(rootTraceReq.url, "/v1/traces");
  assert.equal(rootMetricReq.url, "/v1/metrics");
  assert.equal(childTraceReq.headers["x-token"], "PRIVATE-TOKEN");

  const childSpan = decodeTrace(childTraceReq.body)[0].scopeSpans[0].spans[0];
  const rootSpan = decodeTrace(rootTraceReq.body)[0].scopeSpans[0].spans[0];
  const childAttrs = attrs(childSpan.attributes);
  const rootAttrs = attrs(rootSpan.attributes);

  assert.equal(rootSpan.name, "invoke_agent");
  assert.equal(childSpan.name, "worker (unknown)");
  assert.equal(childAttrs["orca.executor"], "unknown");
  assert.equal(rootSpan.parentSpanId?.length ?? 0, 0);
  assert.equal(
    Buffer.from(childSpan.traceId).toString("hex"),
    Buffer.from(rootSpan.traceId).toString("hex"),
  );
  assert.equal(
    Buffer.from(childSpan.parentSpanId).toString("hex"),
    Buffer.from(rootSpan.spanId).toString("hex"),
  );
  assert.notEqual(
    Buffer.from(childSpan.spanId).toString("hex"),
    Buffer.from(rootSpan.spanId).toString("hex"),
  );

  assert.equal(String(rootSpan.startTimeUnixNano), "1000000000");
  assert.equal(String(rootSpan.endTimeUnixNano), "1800000000");
  assert.equal(String(childSpan.startTimeUnixNano), "1100000000");
  assert.equal(String(childSpan.endTimeUnixNano), "1600000000");

  assert.equal(rootAttrs["orca.scope"], "coordinator_operation");
  assert.equal(rootAttrs["gen_ai.operation.name"], "invoke_agent");
  assert.equal(rootAttrs.final_status, "completed");
  assert.equal(rootAttrs.status, "ok");

  assert.equal(childAttrs["orca.scope"], "worker_dispatch");
  assert.equal(childAttrs["gen_ai.operation.name"], "invoke_agent");
  assert.equal(childAttrs["orca.timing.basis"], "dispatch_to_settlement");
  assert.equal(childAttrs["orca.settlement.source"], "worker_done");
  assert.equal(childAttrs["orca.operation.id"], rootAttrs["orca.operation.id"]);
  assert.match(childAttrs["orca.run.id"], /^[a-f0-9]{64}$/);
  assert.match(childAttrs["orca.task.id"], /^[a-f0-9]{64}$/);
  assert.match(childAttrs["orca.dispatch.id"], /^[a-f0-9]{64}$/);
  assert(!JSON.stringify(childAttrs).includes("codex"));

  const childMetric = decodeMetrics(childMetricReq.body)[0].scopeMetrics[0]
    .metrics[0];
  const rootMetric = decodeMetrics(rootMetricReq.body)[0].scopeMetrics[0]
    .metrics[0];
  assert.equal(
    attrs(childMetric.histogram.dataPoints[0].attributes)["orca.executor"],
    undefined,
  );
  assert.equal(childMetric.name, "gen_ai.workflow.duration");
  assert.equal(rootMetric.name, "gen_ai.workflow.duration");
  assert.equal(childMetric.histogram.dataPoints[0].sum, 0.5);
  assert.equal(rootMetric.histogram.dataPoints[0].sum, 0.8);
  assert.equal(
    attrs(childMetric.histogram.dataPoints[0].attributes)["orca.scope"],
    "worker_dispatch",
  );
  assert.equal(
    attrs(rootMetric.histogram.dataPoints[0].attributes)["orca.scope"],
    "coordinator_operation",
  );

  // Verify no plaintext IDs, specs, replies, or tokens hit SQLite or wire payloads.
  const dbBytes = readFileSync(s.dbPath);
  for (const buf of [dbBytes, ...s.received.map((r) => r.body)]) {
    assert(!buf.includes("PRIVATE"));
  }
});

test("strict ownership verification rejects missing op, failed starts, mismatched IDs, and premature op-end", async (t) => {
  const s = await setupSandbox(t);
  await assert.rejects(
    s.runCli([
      "worker-start",
      "--json",
      "--environment",
      "local",
      "--spec",
      "PRIVATE",
      "--agent",
      "codex",
    ]),
    (err) => /No active coordinator operation/.test(err.stderr),
  );
  assert.equal(s.orca.calls().length, 0);

  const op = JSON.parse(
    (await s.runCli(["op-start", "--at", "1000", "--json"])).stdout,
  );
  s.orca.setResponses({
    "worker-start": {
      exit: 1,
      body: { ok: false, error: { code: "agent_readiness" } },
    },
  });
  await assert.rejects(
    s.runCli([
      "worker-start",
      "--json",
      "--dispatched-at",
      "1100",
      "--spec",
      "x",
      "--agent",
      "codex",
    ]),
  );
  // Failed worker-start must not bind a dispatch, so op-end succeeds cleanly.
  s.orca.setResponses({
    "worker-start": {
      body: {
        ok: true,
        result: {
          runId: "run_1",
          taskId: "task_1",
          dispatchId: "ctx_1",
        },
      },
    },
  });
  await s.runCli([
    "worker-start",
    "--json",
    "--dispatched-at",
    "1200",
    "--spec",
    "x",
    "--agent",
    "codex",
  ]);

  // Reject wrong runId, wrong taskId, unknown dispatch, wrong op, invalid timestamp, and premature op-end.
  for (const badArgs of [
    [
      "--run",
      "run_WRONG",
      "--task",
      "task_1",
      "--dispatch",
      "ctx_1",
      "--outcome",
      "succeeded",
      "--at",
      "1500",
    ],
    [
      "--run",
      "run_1",
      "--task",
      "task_WRONG",
      "--dispatch",
      "ctx_1",
      "--outcome",
      "succeeded",
      "--at",
      "1500",
    ],
    [
      "--run",
      "run_1",
      "--task",
      "task_1",
      "--dispatch",
      "ctx_UNKNOWN",
      "--outcome",
      "succeeded",
      "--at",
      "1500",
    ],
    [
      "--run",
      "run_1",
      "--task",
      "task_1",
      "--dispatch",
      "ctx_1",
      "--op",
      "op_OTHER",
      "--outcome",
      "succeeded",
      "--at",
      "1500",
    ],
    [
      "--run",
      "run_1",
      "--task",
      "task_1",
      "--dispatch",
      "ctx_1",
      "--outcome",
      "succeeded",
      "--at",
      "1200",
    ],
  ]) {
    await assert.rejects(
      s.runCli(["worker-settle", ...badArgs]),
      (err) =>
        err.code === 1 &&
        !err.stderr.includes("run_1") &&
        !err.stderr.includes("ctx_1"),
    );
  }
  await assert.rejects(s.runCli(["op-end", "--at", "1600"]), (err) =>
    /pending_dispatches/.test(err.stderr),
  );
  assert.equal(s.received.length, 0);

  // Settle cleanly, then reject conflicting re-settlement and late settlement after op-end.
  await s.runCli([
    "worker-settle",
    "--run",
    "run_1",
    "--task",
    "task_1",
    "--dispatch",
    "ctx_1",
    "--outcome",
    "succeeded",
    "--at",
    "1500",
    "--json",
  ]);
  await assert.rejects(
    s.runCli([
      "worker-settle",
      "--run",
      "run_1",
      "--task",
      "task_1",
      "--dispatch",
      "ctx_1",
      "--outcome",
      "failed",
      "--at",
      "1500",
    ]),
    (err) => /already_settled/.test(err.stderr),
  );
  await s.runCli(["op-end", "--op", op.opId, "--at", "1700", "--json"]);
  assert.equal(s.received.length, 4);
});

test("explicit terminations, worker-show reconciliation, receipt piping, and escalation stopReasons", async (t) => {
  const s = await setupSandbox(t);
  await s.runCli(["op-start", "--at", "1000", "--json"]);

  let count = 0;
  for (const d of ["ctx_a", "ctx_b", "ctx_c", "ctx_d"]) {
    count++;
    s.orca.setResponses({
      "worker-start": {
        body: {
          ok: true,
          result: { runId: "run_x", taskId: "task_" + count, dispatchId: d },
        },
      },
    });
    await s.runCli([
      "worker-start",
      "--json",
      "--dispatched-at",
      String(1000 + count * 10),
      "--spec",
      "s",
      "--agent",
      "codex",
    ]);
  }

  // 1. worker-stop concise receipt falls back to worker-show for runId/taskId
  s.orca.setResponses({
    "worker-stop": {
      body: { ok: true, result: { processAction: "closed_agent_terminal" } },
    },
    "worker-show": {
      body: {
        ok: true,
        result: {
          dispatch: {
            id: "ctx_a",
            runId: "run_x",
            taskId: "task_1",
            status: "cancelled",
          },
        },
      },
    },
  });
  await s.runCli([
    "worker-stop",
    "--dispatch",
    "ctx_a",
    "--json",
    "--at",
    "1200",
  ]);

  // 2. worker-abandon
  s.orca.setResponses({
    "worker-abandon": {
      body: { ok: true, result: { dispatchId: "ctx_b" } },
    },
    "worker-show": {
      body: {
        ok: true,
        result: {
          dispatch: {
            id: "ctx_b",
            runId: "run_x",
            taskId: "task_2",
            status: "cancelled",
          },
        },
      },
    },
  });
  await s.runCli([
    "worker-abandon",
    "--dispatch",
    "ctx_b",
    "--json",
    "--at",
    "1300",
  ]);

  // 3. escalation stopReason=exited via check
  s.orca.setResponses({
    "worker-show": {
      body: {
        ok: true,
        result: {
          dispatch: {
            id: "ctx_c",
            runId: "run_x",
            taskId: "task_3",
            status: "failed",
            stopReason: "exited",
            completedAt: 1400,
          },
        },
      },
    },
    check: {
      body: {
        ok: true,
        result: {
          messages: [
            {
              type: "escalation",
              run_id: "run_x",
              payload: JSON.stringify({
                dispatchId: "ctx_c",
                taskId: "task_3",
                stopReason: "exited",
              }),
            },
          ],
        },
      },
    },
  });
  await s.runCli(["check", "--json", "--at", "1400"]);

  // 4. worker-settle --from-show
  s.orca.setResponses({
    "worker-show": {
      body: {
        ok: true,
        result: {
          dispatch: {
            id: "ctx_d",
            runId: "run_x",
            taskId: "task_4",
            status: "failed",
            completedAt: 1500,
          },
          task: {
            result: JSON.stringify({
              provenance: "worker_report",
              outcome: "failed",
            }),
          },
        },
      },
    },
  });
  await s.runCli(["worker-settle", "--dispatch", "ctx_d", "--from-show"]);

  await s.runCli(["op-end", "--at", "1600", "--json"]);
  assert.equal(s.received.length, 10);

  const traceSpans = s.received
    .filter((r) => r.url === "/v1/traces")
    .map((r) => decodeTrace(r.body)[0].scopeSpans[0].spans[0]);
  const errorTypes = traceSpans.map((sp) => attrs(sp.attributes)["error.type"]);
  assert.deepEqual(errorTypes, [
    "orca.stopped",
    "orca.abandoned",
    "orca.exited",
    "orca.failure",
    undefined,
  ]);
});

test("HTTP 503 retries only failed signal via flush and shares SQLite queue with plugin worker", async (t) => {
  let reqCount = 0;
  const s = await setupSandbox(t, (req, res) => {
    reqCount++;
    // Fail the first metrics request (req #2) with 503.
    if (reqCount === 2) res.statusCode = 503;
    res.end();
  });
  s.orca.setResponses({
    "worker-start": {
      body: {
        ok: true,
        result: { runId: "run_r", taskId: "task_r", dispatchId: "ctx_r" },
      },
    },
  });
  await s.runCli(["op-start", "--at", "1000"]);
  await s.runCli([
    "worker-start",
    "--json",
    "--dispatched-at",
    "1100",
    "--spec",
    "x",
    "--agent",
    "codex",
  ]);
  const settle = JSON.parse(
    (
      await s.runCli([
        "worker-settle",
        "--run",
        "run_r",
        "--task",
        "task_r",
        "--dispatch",
        "ctx_r",
        "--outcome",
        "succeeded",
        "--at",
        "1200",
        "--json",
      ])
    ).stdout,
  );
  assert.equal(settle.accepted, 1);
  assert.equal(settle.retried, 1);
  assert.equal(s.received.length, 2);

  // Wait for 1s backoff, then let flush deliver only the failed metric.
  await delay(1100);
  const flushed = JSON.parse((await s.runCli(["flush", "--json"])).stdout);
  assert.equal(flushed.attempted, 1);
  assert.equal(flushed.accepted, 1);
  assert.equal(s.received.length, 3);
  assert.equal(s.received[2].url, "/v1/metrics");

  // Also test plugin worker + coordinator coexistence in the same activity.sqlite.
  const oldHome = process.env.HOME;
  process.env.HOME = s.home;
  try {
    let emit;
    activate({
      events: {
        on(_, fn) {
          emit = fn;
          return { dispose() {} };
        },
      },
    });
    emit({
      paneKey: "PRIVATE-PANE",
      state: "working",
      receivedAt: 1300,
      mainAgent: { state: "working", stateStartedAt: 1300 },
    });
    emit({
      paneKey: "PRIVATE-PANE",
      state: "done",
      receivedAt: 1400,
      mainAgent: { state: "done", stateStartedAt: 1400, outcome: "success" },
    });
    for (let i = 0; i < 60 && s.received.length < 4; i++) await delay(20);
    await deactivate();
  } finally {
    process.env.HOME = oldHome;
  }
  await s.runCli(["op-end", "--at", "1500", "--json"]);
  assert.equal(s.received.length, 6);
  assert.equal(s.received[3].url, "/v1/metrics");
  const point = decodeMetrics(s.received[3].body)[0].scopeMetrics[0].metrics[0]
    .histogram.dataPoints[0];
  assert.equal(attrs(point.attributes)["orca.scope"], "pane_activity");
  assert.equal(point.sum, 0.1);

  const scopes = s.received
    .filter((r) => r.url === "/v1/traces")
    .map(
      (r) =>
        attrs(decodeTrace(r.body)[0].scopeSpans[0].spans[0].attributes)[
          "orca.scope"
        ],
    );
  assert.deepEqual(scopes, ["worker_dispatch", "coordinator_operation"]);
  const db = new DatabaseSync(s.dbPath);
  assert.equal(db.prepare("SELECT count(*) AS n FROM jobs").get().n, 0);
  db.close();
});

test("disabled configuration passes through without requiring op-start or touching SQLite", async (t) => {
  const s = await setupSandbox(t);
  writeFileSync(s.configPath, JSON.stringify({ enabled: false }));
  rmSync(s.dbPath, { force: true });
  s.orca.setResponses({
    "worker-start": {
      body: {
        ok: true,
        result: { runId: "run_d", taskId: "task_d", dispatchId: "ctx_d" },
      },
    },
  });
  const ws = await s.runCli([
    "worker-start",
    "--json",
    "--spec",
    "x",
    "--agent",
    "codex",
  ]);
  assert.equal(JSON.parse(ws.stdout).ok, true);
  const op = JSON.parse((await s.runCli(["op-start", "--json"])).stdout);
  assert.equal(op.telemetry, "disabled");
  assert(!existsSync(s.dbPath));
  assert.equal(s.received.length, 0);
});

test("real Orca 1.4.299 worker-show --full shapes, completedAt accuracy, replay dedup, and non-worker_done classification", async (t) => {
  const s = await setupSandbox(t);
  // Make stub return concise shape without --full, and full shape with --full.
  writeFileSync(
    s.orca.stub,
    `#!/usr/bin/env node
const { appendFileSync, readFileSync } = require("node:fs");
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(join(s.dir, "orca-stub-calls.jsonl"))}, JSON.stringify(args) + "\\n");
const state = JSON.parse(readFileSync(${JSON.stringify(join(s.dir, "orca-stub-state.json"))}, "utf8"));
const sub = args[1];
const full = args.includes("--full");
const next = state[sub];
if (sub === "worker-show" && next) {
  console.log(JSON.stringify(full ? next.full : next.concise));
  process.exit(0);
}
console.log(JSON.stringify(next.body));
process.exit(next.exit ?? 0);
`,
    { mode: 0o700 },
  );

  const completedIso = "2026-12-18T12:30:05.500Z";
  const completedMs = Date.parse(completedIso);
  const startMs = completedMs - 4500;

  await s.runCli(["op-start", "--at", String(startMs - 100), "--json"]);
  s.orca.setResponses({
    "worker-start": {
      body: {
        ok: true,
        result: {
          runId: "run_14299",
          taskId: "task_14299",
          dispatchId: "ctx_14299",
        },
      },
    },
    "worker-show": {
      concise: {
        ok: true,
        result: {
          dispatchId: "ctx_14299",
          taskId: "task_14299",
          runId: "run_14299",
          state: "succeeded",
        },
      },
      full: {
        ok: true,
        result: {
          dispatchId: "ctx_14299",
          taskId: "task_14299",
          runId: "run_14299",
          state: "succeeded",
          dispatch: {
            id: "ctx_14299",
            taskId: "task_14299",
            runId: "run_14299",
            status: "completed",
            completedAt: completedIso,
          },
        },
      },
    },
  });

  await s.runCli([
    "worker-start",
    "--json",
    "--dispatched-at",
    String(startMs),
    "--item",
    "42",
    "--spec",
    "PRIVATE",
    "--worktree",
    "current",
    "--agent",
    "codex",
  ]);

  // Unbound dispatch must reject before querying Orca worker-show.
  const callsBefore = s.orca.calls().length;
  await assert.rejects(
    s.runCli(["worker-settle", "--dispatch", "ctx_UNBOUND", "--from-show"]),
    (err) => /unknown_dispatch/.test(err.stderr),
  );
  assert.equal(s.orca.calls().length, callsBefore);

  // Conflicting --at against authoritative completedAt must reject.
  await assert.rejects(
    s.runCli([
      "worker-settle",
      "--dispatch",
      "ctx_14299",
      "--from-show",
      "--at",
      String(completedMs + 999),
    ]),
    (err) => /conflicts with authoritative completedAt/.test(err.stderr),
  );

  // Settle using authoritative --full completedAt (NOT Date.now()).
  const settled = JSON.parse(
    (
      await s.runCli([
        "worker-settle",
        "--dispatch",
        "ctx_14299",
        "--from-show",
        "--json",
      ])
    ).stdout,
  );
  assert.equal(settled.ok, true);
  assert.equal(settled.idempotent, false);
  assert.equal(settled.durationMs, 4500);
  const showCall = s.orca.calls().at(-1);
  assert(showCall.includes("--full"));
  assert(showCall.includes("--json"));

  // Replay with same --from-show must be idempotent and emit no duplicate OTLP.
  const replayed = JSON.parse(
    (
      await s.runCli([
        "worker-settle",
        "--dispatch",
        "ctx_14299",
        "--from-show",
        "--json",
      ])
    ).stdout,
  );
  assert.equal(replayed.idempotent, true);
  assert.equal(s.received.length, 2);
  const span = decodeTrace(s.received[0].body)[0].scopeSpans[0].spans[0];
  assert.equal(
    String(span.endTimeUnixNano),
    String(BigInt(completedMs) * 1000000n),
  );
  assert.equal(attrs(span.attributes)["orca.settlement.source"], "worker_done");

  // Stopped / unknown / missing completedAt cases must never be disguised as worker_done.
  for (const [label, fullPayload] of [
    [
      "missing_completedAt",
      {
        ok: true,
        result: {
          dispatch: {
            id: "ctx_bad",
            taskId: "task_bad",
            runId: "run_14299",
            status: "completed",
          },
        },
      },
    ],
    [
      "unknown_state",
      {
        ok: true,
        result: {
          state: "unknown",
          dispatch: {
            id: "ctx_bad",
            taskId: "task_bad",
            runId: "run_14299",
            status: "completed",
            completedAt: completedIso,
          },
        },
      },
    ],
  ]) {
    s.orca.setResponses({
      "worker-start": {
        body: {
          ok: true,
          result: {
            runId: "run_14299",
            taskId: "task_bad",
            dispatchId: "ctx_bad_" + label,
          },
        },
      },
      "worker-show": {
        full: {
          ...fullPayload,
          result: {
            ...fullPayload.result,
            dispatch: {
              ...fullPayload.result.dispatch,
              id: "ctx_bad_" + label,
            },
          },
        },
      },
    });
    await s.runCli([
      "worker-start",
      "--json",
      "--dispatched-at",
      String(startMs),
      "--spec",
      "x",
      "--agent",
      "codex",
    ]);
    await assert.rejects(
      s.runCli([
        "worker-settle",
        "--dispatch",
        "ctx_bad_" + label,
        "--from-show",
      ]),
    );
    // Clean up via worker-stop/settle so op-end can close later.
    await s.runCli([
      "worker-settle",
      "--run",
      "run_14299",
      "--task",
      "task_bad",
      "--dispatch",
      "ctx_bad_" + label,
      "--outcome",
      "stopped",
      "--at",
      String(completedMs),
    ]);
  }

  // Cancelled+stopped via --from-show must record worker_stop, never worker_done.
  s.orca.setResponses({
    "worker-start": {
      body: {
        ok: true,
        result: {
          runId: "run_14299",
          taskId: "task_stop",
          dispatchId: "ctx_stop",
        },
      },
    },
    "worker-show": {
      full: {
        ok: true,
        result: {
          state: "stopped",
          dispatch: {
            id: "ctx_stop",
            taskId: "task_stop",
            runId: "run_14299",
            status: "cancelled",
            completedAt: completedIso,
          },
        },
      },
    },
  });
  await s.runCli([
    "worker-start",
    "--json",
    "--dispatched-at",
    String(startMs),
    "--spec",
    "x",
    "--agent",
    "codex",
  ]);
  await assert.rejects(
    s.runCli([
      "worker-settle",
      "--dispatch",
      "ctx_stop",
      "--from-show",
      "--source",
      "worker_done",
      "--outcome",
      "cancelled",
    ]),
  );
  await s.runCli([
    "worker-settle",
    "--dispatch",
    "ctx_stop",
    "--from-show",
    "--json",
  ]);
  const stopSpan = decodeTrace(s.received.at(-2).body)[0].scopeSpans[0]
    .spans[0];
  assert.equal(
    attrs(stopSpan.attributes)["orca.settlement.source"],
    "worker_stop",
  );
  assert.equal(attrs(stopSpan.attributes)["error.type"], "orca.stopped");

  await s.runCli(["op-end", "--at", String(completedMs + 100), "--json"]);
  // Verify no global scans were ever invoked.
  assert(
    !s.orca
      .calls()
      .some((c) => ["worker-list", "task-list", "inbox"].includes(c[1])),
  );
});

test("worker-start forwards --item, never re-dispatches, and stays fail-open on telemetry failure", async (t) => {
  const s = await setupSandbox(t);
  s.orca.setResponses({
    "worker-start": {
      body: {
        ok: true,
        result: {
          runId: "run_item",
          taskId: "task_item",
          dispatchId: "ctx_item",
        },
      },
    },
  });
  await s.runCli(["op-start", "--at", "1000"]);
  // Corrupt SQLite file after op-start so preflight/bind fail, while worker-start must still succeed once.
  writeFileSync(s.dbPath, "not-a-sqlite-db");
  const ws = await s.runCli([
    "worker-start",
    "--json",
    "--item",
    "42",
    "--spec",
    "PRIVATE",
    "--agent",
    "codex",
  ]);
  assert.equal(JSON.parse(ws.stdout).result.dispatchId, "ctx_item");
  assert.equal(s.orca.calls().length, 1);
  assert.deepEqual(s.orca.calls()[0], [
    "orchestration",
    "worker-start",
    "--json",
    "--item",
    "42",
    "--spec",
    "PRIVATE",
    "--agent",
    "codex",
  ]);
});

const ids = { runId: "run_a", taskId: "task_a", dispatchId: "ctx_a" };
const start = { "worker-start": { body: { ok: true, result: ids } } };
const manual = [
  "worker-settle",
  "--run",
  "run_a",
  "--task",
  "task_a",
  "--dispatch",
  "ctx_a",
  "--outcome",
  "succeeded",
  "--json",
];
test("late settlement survives close and timestamp-free replay", async (t) => {
  const s = await setupSandbox(t);
  s.orca.setResponses(start);
  await s.runCli(["op-start", "--at", "100"]);
  await s.runCli(["worker-start", "--json", "--dispatched-at", "200"]);
  await s.runCli(["op-end", "--at", "300", "--allow-pending"]);
  const first = JSON.parse((await s.runCli(manual)).stdout);
  const replay = JSON.parse((await s.runCli(manual)).stdout);
  assert.equal(replay.idempotent, true);
  assert.equal(replay.durationMs, first.durationMs);
  await assert.rejects(s.runCli([...manual, "--at", "400"]));
  assert.equal(s.received.length, 4);
  const spans = s.received
    .filter((r) => r.url.endsWith("traces"))
    .map((r) => decodeTrace(r.body)[0].scopeSpans[0].spans[0]);
  assert.equal(
    spans.find((x) => !x.parentSpanId?.length).endTimeUnixNano.toString(),
    "300000000",
  );
  assert.equal(
    spans.find((x) => x.parentSpanId?.length).endTimeUnixNano.toString(),
    String(BigInt(first.durationMs + 200) * 1000000n),
  );
});
test("native text, flags, separator and stderr survive untouched", async (t) => {
  const s = await setupSandbox(t);
  s.orca.setResponses({
    check: { text: "native text", stderr: "native warning" },
  });
  const r = await s.runCli([
    "check",
    "--retry-request",
    "--at=123",
    "--environment",
    "local",
    "--",
    "--op",
    "v",
  ]);
  assert.equal(r.stdout, "native text");
  assert.match(r.stderr, /native warning/);
  assert.deepEqual(s.orca.calls(), [
    [
      "orchestration",
      "check",
      "--retry-request",
      "--environment",
      "local",
      "--",
      "--op",
      "v",
    ],
  ]);
});

test("implicit selection is frozen through dispatch, overlap and close", async (t) => {
  const s = await setupSandbox(t);
  const open = async (env = s.env) =>
    JSON.parse(
      (await s.runCli(["op-start", "--at", "100", "--json"], { env })).stdout,
    ).opId;
  const first = await open();
  s.orca.setResponses({
    "worker-start": { ...start["worker-start"], delay: 2500 },
  });
  const pending = s.runCli([
    "worker-start",
    "--json",
    "--dispatched-at",
    "200",
  ]);
  for (let i = 0; i < 200 && !s.orca.calls().length; i++) await delay(20);
  assert.equal(s.orca.calls().length, 1);
  await assert.rejects(
    s.runCli(["op-end", "--op", first, "--allow-pending"]),
    (e) => e.stderr.includes("dispatch_in_progress"),
  );
  const second = await open();
  await pending;
  await assert.rejects(s.runCli(["worker-start", "--json"]));
  await assert.rejects(s.runCli(["op-end"]));
  await assert.rejects(s.runCli([...manual, "--op", second, "--at", "300"]));
  await s.runCli([...manual, "--op", first, "--at", "300"]);
  const env = { ...s.env, ORCA_TERMINAL_HANDLE: "" };
  const third = await open(env);
  await assert.rejects(s.runCli(["worker-start", "--json"], { env }));
  await s.runCli(["op-end", "--op", third], { env });
  s.orca.setResponses({
    "worker-start": {
      body: { ok: true, result: { ...ids, dispatchId: "ctx_b" } },
    },
  });
  await s.runCli([
    "worker-start",
    "--retry-request",
    "--op=" + second,
    "--environment=local",
    "--spec",
    "--op",
    "--json",
  ]);
  assert.deepEqual(s.orca.calls().at(-1).slice(2), [
    "--retry-request",
    "--environment=local",
    "--spec",
    "--op",
    "--json",
  ]);
  await assert.rejects(s.runCli(["op-end", "--op", second]), (e) =>
    e.stderr.includes("pending_dispatches"),
  );
  await s.runCli(["op-end", "--op", first]);
});

test("check retries only targeted reads and never trusts lost, mismatched or duplicate notifications", async (t) => {
  const s = await setupSandbox(t);
  s.orca.setResponses(start);
  await s.runCli(["op-start", "--at", "100"]);
  await s.runCli(["worker-start", "--json", "--dispatched-at", "200"]);
  const msg = {
    type: "worker_done",
    taskId: ids.taskId,
    dispatchId: ids.dispatchId,
    outcome: "succeeded",
  };
  const show = {
    id: ids.dispatchId,
    runId: ids.runId,
    taskId: ids.taskId,
    status: "completed",
    completedAt: 400,
  };
  const check = {
    body: {
      ok: true,
      result: { messages: [{ ...msg, dispatchId: "ctx_foreign" }, msg, msg] },
    },
  };
  const run = () =>
    s.runCli([
      "check",
      "--json",
      "--retry-request",
      "request_1",
      "--environment=local",
    ]);
  for (const patch of [
    { status: "failed", stopReason: "lost" },
    { taskId: "task_wrong" },
    { runId: "run_wrong" },
    { id: "ctx_wrong" },
    { completedAt: null },
    { status: "running" },
  ]) {
    s.orca.setResponses({
      check: patch.stopReason
        ? {
            body: {
              ok: true,
              result: {
                messages: [{ ...msg, type: "escalation", outcome: undefined }],
              },
            },
          }
        : check,
      "worker-show": {
        body: { ok: true, result: { dispatch: { ...show, ...patch } } },
      },
    });
    await run();
    assert.equal(s.received.length, 0);
  }
  s.orca.setResponses({
    check,
    "worker-show": {
      once: { exit: 1, stderr: "PRIVATE" },
      body: { ok: true, result: { dispatch: show } },
    },
  });
  const before = s.orca.calls().length;
  const r = await run();
  assert.deepEqual(JSON.parse(r.stdout), check.body);
  assert(!r.stderr.includes("PRIVATE"));
  assert.deepEqual(
    s.orca
      .calls()
      .slice(before)
      .map((x) => x[1]),
    ["check", "worker-show", "worker-show"],
  );
  assert.deepEqual(s.orca.calls().at(-1).slice(2), [
    "--dispatch",
    "ctx_a",
    "--environment=local",
    "--full",
    "--json",
  ]);
  await run();
  assert.equal(s.orca.calls().at(-1)[1], "check");
  assert.equal(s.received.length, 2);
});

test("diagnostic source is allowlisted", () => {
  const logs = [];
  const diag = diagnostics({ log: (line) => logs.push(line) });
  const hash = "b".repeat(64);
  for (const kind of [
    "pane_activity",
    "coordinator_operation",
    "worker_dispatch",
    "PRIVATE",
  ]) {
    const meta =
      kind === "pane_activity"
        ? null
        : JSON.stringify({
            kind,
            opHash: hash,
            runHash: hash,
            taskHash: hash,
            dispatchHash: hash,
            settlementSource: "worker_done",
          });
    diag.delivery(
      { meta, signal: "traces", tries: 0, pane: "PRIVATE", start: 1 },
      { kind: "accepted" },
      0,
    );
  }
  assert.deepEqual(
    logs.map((x) => x.split("source=")[1]),
    ["pane_activity", "coordinator_operation", "worker_dispatch", "unknown"],
  );
  assert(!logs.join("").includes("PRIVATE"));
});

test("only complete non-conflicting starts can bind, text stays native", async (t) => {
  const s = await setupSandbox(t);
  await s.runCli(["op-start", "--at", "100"]);
  for (const patch of [
    { failedStage: "turn_start_unobserved" },
    { state: "failed" },
    { state: "outcome_unknown", stage: "remote_attach" },
    { runId: null },
    { dispatch: { taskId: "other" } },
  ]) {
    s.orca.setResponses({
      "worker-start": { body: { ok: true, result: { ...ids, ...patch } } },
    });
    await s.runCli(["worker-start", "--json"]);
  }
  s.orca.setResponses({
    "worker-start": { text: "started\n", stderr: "notice\n", exit: 17 },
  });
  await assert.rejects(
    s.runCli([
      "worker-start",
      "--spec=--op",
      "--retry-request=abc",
      "--",
      "--json",
    ]),
    (e) => e.code === 17 && e.stdout === "started\n" && e.stderr === "notice\n",
  );
  assert.equal(s.orca.calls().length, 6);
  await s.runCli(["op-end"]);
});

test("concurrent delivery replays only the failed trace after restart", async (t) => {
  const s = await setupSandbox(t, (_req, res, n) => {
    if (n === 1) res.statusCode = 503;
    res.end();
  });
  s.orca.setResponses({
    "worker-start": {
      body: {
        ok: true,
        result: {
          ...ids,
          worker: effectiveWorker(ids.dispatchId, "antigravity"),
        },
      },
    },
  });
  await s.runCli(["op-start", "--at", "100"]);
  await s.runCli(["worker-start", "--json", "--dispatched-at", "200"]);
  const results = await Promise.all([s.runCli(manual), s.runCli(manual)]);
  assert.deepEqual(results.map((r) => JSON.parse(r.stdout).idempotent).sort(), [
    false,
    true,
  ]);
  const db = new DatabaseSync(s.dbPath);
  db.exec("UPDATE jobs SET due=0");
  db.close();
  await s.runCli(["flush"]);
  await s.runCli(manual);
  await s.runCli(["flush"]);
  assert.deepEqual(
    s.received.map((x) => x.url),
    ["/v1/traces", "/v1/metrics", "/v1/traces"],
  );
  assert.deepEqual(s.received[0].body, s.received[2].body);
  assert.equal(
    decodeTrace(s.received[2].body)[0].scopeSpans[0].spans[0].name,
    "worker (antigravity)",
  );
});

test("a dead wrapper reservation cannot prevent close after restart", async (t) => {
  const s = await setupSandbox(t);
  const launched = execFile(
    process.execPath,
    [cliEntry, "op-start", "--json"],
    { env: s.env },
  );
  const [code] = await once(launched, "close");
  assert.equal(code, 0);
  const db = new DatabaseSync(s.dbPath);
  db.prepare(
    "INSERT INTO coord_starts SELECT 'orphan', op_key, ? FROM coord_ops",
  ).run(launched.pid);
  db.close();
  await s.runCli(["op-end"]);
  assert.equal(s.received.length, 2);
});

function effectiveWorker(dispatchId, agent) {
  return {
    dispatchId,
    startOptions: {
      agent: "codex",
      launch: {
        requested: { agent: "codex" },
        effective: { agent, model: null },
      },
    },
  };
}

function nativeReceipts(now = Date.now(), result = "success") {
  const run_id = "run_PRIVATE",
    task_id = "task_PRIVATE",
    id = "ctx_PRIVATE";
  const created_at = now - 12000,
    dispatched_at = now - 10000,
    completed_at = now - 1000;
  const status = result === "success" ? "completed" : "failed";
  const receipt = (result) => ({ body: { ok: true, result } });
  return {
    "run-current": receipt({
      run: { id: run_id, legacy: 0, objective: "PRIVATE" },
    }),
    "task-list": receipt({
      runId: run_id,
      tasks: [
        {
          id: task_id,
          run_id,
          created_at,
          completed_at: completed_at - 100,
          status,
          spec: "PRIVATE",
          result: "PRIVATE",
        },
      ],
    }),
    "dispatch-show": receipt({
      dispatch: {
        id,
        task_id,
        run_id,
        creator_orca_session_id: "PRIVATE-COORD-SESSION",
        depth: 1,
        creator_dispatch_id: null,
        dispatched_at,
        completed_at,
        status,
      },
    }),
    "worker-show": receipt({
      dispatch: {
        id,
        taskId: task_id,
        runId: run_id,
        status,
        dispatchedAt: dispatched_at,
        completedAt: completed_at,
        terminationReason: result === "cancel" ? "stopped" : null,
        hostScope: { kind: "local", hostId: "local" },
      },
      projection: { provider: null },
      worker: {
        ...effectiveWorker(id, "codex"),
        state: status === "completed" ? "succeeded" : "failed",
        stage: "settled",
      },
    }),
  };
}
const observe = ["observe", "--once"];
async function activatedSandbox(t) {
  const s = await setupSandbox(t);
  await s.runCli(observe);
  const db = new DatabaseSync(s.dbPath);
  db.exec("UPDATE coord_observers SET enabled_at=enabled_at-60000");
  db.close();
  return s;
}
function retryNow(s) {
  const db = new DatabaseSync(s.dbPath);
  db.exec(
    "UPDATE coord_observations SET due=0 WHERE attempts>0 AND due<9007199254740991",
  );
  db.close();
}

test("ordinary native dispatch recovered from an owned Run, slow show, concurrent observers and restart", async (t) => {
  const s = await activatedSandbox(t),
    now = Date.now(),
    data = nativeReceipts(now);
  data["worker-start"] = { body: { ok: true, result: {} } };
  data["worker-show"].delay = 4900;
  s.orca.setResponses(data);
  await exec(
    s.orca.stub,
    ["orchestration", "worker-start", "--spec", "PRIVATE"],
    { env: s.env },
  );
  const results = await Promise.all([s.runCli(observe), s.runCli(observe)]);
  assert.equal(
    results.reduce((n, r) => n + JSON.parse(r.stdout).verified, 0),
    1,
  );
  await s.runCli(observe);
  const calls = s.orca.calls();
  assert.equal(calls.filter((c) => c[1] === "worker-start").length, 1);
  assert.equal(calls.filter((c) => c[1] === "worker-show").length, 1);
  for (const c of calls.filter((call) => call[1] !== "worker-start")) {
    assert(
      ["run-current", "task-list", "dispatch-show", "worker-show"].includes(
        c[1],
      ),
    );
    assert.equal(c[c.indexOf("--environment") + 1], "local");
    if (c[1] === "task-list")
      assert.equal(c[c.indexOf("--run") + 1], "run_PRIVATE");
  }
  assert.equal(s.received.length, 4);
  const spans = s.received
    .filter((r) => r.url === "/v1/traces")
    .map((r) => decodeTrace(r.body)[0].scopeSpans[0].spans[0]);
  const parent = spans.find((x) => !x.parentSpanId?.length),
    child = spans.find((x) => x.parentSpanId?.length);
  assert.equal(parent.name, "invoke_agent");
  assert.equal(child.name, "worker (codex)");
  assert.equal(attrs(child.attributes)["orca.executor"], "codex");
  assert.equal(
    attrs(child.attributes)["gen_ai.operation.name"],
    "invoke_agent",
  );
  assert.equal(attrs(parent.attributes)["orca.executor"], undefined);
  for (const r of s.received.filter((r) => r.url === "/v1/traces")) {
    const resource = attrs(decodeTrace(r.body)[0].resource.attributes);
    assert.equal(resource.agent_runtime, "orca");
    assert.equal(resource["gen_ai.agent.name"], "orca_coord_test");
  }
  assert.deepEqual(parent.traceId, child.traceId);
  assert.deepEqual(parent.spanId, child.parentSpanId);
  assert.equal(
    attrs(parent.attributes)["orca.timing.basis"],
    "task_creation_to_completion",
  );
  assert.equal(String(parent.endTimeUnixNano), String(now - 1100) + "000000");
  assert.equal(String(child.startTimeUnixNano), String(now - 10000) + "000000");
  assert.equal(String(child.endTimeUnixNano), String(now - 1000) + "000000");
  for (const b of [
    ...s.received.map((r) => r.body),
    readFileSync(s.dbPath),
    ...results.flatMap((r) => [r.stdout, r.stderr]),
  ])
    assert(!b.includes("PRIVATE"));
});

test("timeout stays pending, scoped restart recovers automatically and pins the original destination", async (t) => {
  const s = await activatedSandbox(t),
    data = nativeReceipts();
  data["worker-show"].delay = 12000;
  s.orca.setResponses(data);
  const observer = execFile(process.execPath, [cliEntry, "observe"], {
    env: s.env,
  });
  t.after(() => observer.kill());
  for (
    let i = 0;
    i < 200 && !s.orca.calls().some((c) => c[1] === "worker-show");
    i++
  )
    await delay(50);
  assert(s.orca.calls().some((c) => c[1] === "worker-show"));
  await delay(10500);
  observer.kill();
  assert.equal(s.received.length, 0);
  const db = new DatabaseSync(s.dbPath);
  assert.equal(
    db.prepare("SELECT attempts FROM coord_observations").get().attempts,
    1,
  );
  db.close();
  delete data["worker-show"].delay;
  s.orca.setResponses(data);
  const config = readFileSync(s.configPath);
  writeFileSync(
    s.configPath,
    JSON.stringify({ ...JSON.parse(config), queueId: "other" }),
  );
  await delay(2000);
  await s.runCli(observe);
  assert.equal(s.received.length, 0);
  writeFileSync(s.configPath, config);
  const resumed = execFile(process.execPath, [cliEntry, "observe"], {
    env: s.env,
  });
  t.after(() => resumed.kill());
  for (let i = 0; i < 200 && s.received.length < 4; i++) await delay(50);
  await delay(150);
  resumed.kill();
  assert.equal(s.received.length, 4);
  await s.runCli(observe);
  assert.equal(s.received.length, 4);
});

test("unbound, remote, unrelated creators, conflicting and nonterminal receipts never settle", async (t) => {
  const s = await activatedSandbox(t);
  await assert.rejects(
    s.runCli(observe, { env: { ...s.env, ORCA_TERMINAL_HANDLE: "" } }),
  );
  await assert.rejects(
    s.runCli(observe, { env: { ...s.env, ORCA_ENVIRONMENT: "remote" } }),
  );
  assert.equal(s.orca.calls().length, 1);
  await s.runCli(observe);
  assert.deepEqual(
    s.orca.calls().map((c) => c[1]),
    ["run-current", "run-current"],
  );
  const now = Date.now();
  for (const patch of [
    (d) => (d["task-list"].body.result.runId = "other"),
    (d) =>
      (d["dispatch-show"].body.result.dispatch.creator_orca_session_id =
        "other"),
    (d) =>
      (d["dispatch-show"].body.result.dispatch.creator_dispatch_id =
        "ctx_other"),
    (d) => (d["worker-show"].body.result.dispatch.hostScope.kind = "ssh"),
    (d) => (d["worker-show"].body.result.dispatch.taskId = "task_other"),
    (d) => (d["worker-show"].body.result.dispatch.completedAt = null),
    (d) => (d["worker-show"].body.result.worker.state = "running"),
    (d) => (d["worker-show"].body.result.dispatch.terminationReason = "lost"),
  ]) {
    const data = nativeReceipts(now);
    patch(data);
    // A changed Task projection invalidates a definitive foreign verdict.
    data["task-list"].body.result.tasks[0].completed_at -=
      s.orca.calls().length;
    s.orca.setResponses(data);
    retryNow(s);
    await s.runCli(observe);
    assert.equal(s.received.length, 0);
  }
  retryNow(s);
  s.orca.setResponses(nativeReceipts(now));
  await s.runCli(observe);
  assert.equal(s.received.length, 4);
});

for (const [result, outcome] of [
  ["failure", "failure"],
  ["cancel", "cancellation"],
])
  test("native verified " + result, async (t) => {
    const s = await activatedSandbox(t);
    s.orca.setResponses(nativeReceipts(Date.now(), result));
    await s.runCli(observe);
    assert.equal(s.received.length, 4);
    for (const r of s.received.filter((r) => r.url === "/v1/traces"))
      assert.equal(
        attrs(decodeTrace(r.body)[0].scopeSpans[0].spans[0].attributes)[
          "orca.outcome"
        ],
        outcome,
      );
  });

test("explicit late child uses its original parent during automatic native recovery", async (t) => {
  const s = await setupSandbox(t);
  const now = Date.now();
  const data = nativeReceipts(now);
  data["worker-start"] = {
    body: {
      ok: true,
      result: {
        runId: "run_PRIVATE",
        taskId: "task_PRIVATE",
        dispatchId: "ctx_PRIVATE",
      },
    },
  };
  s.orca.setResponses(data);
  await s.runCli(["op-start", "--at", String(now - 15000)]);
  await s.runCli([
    "worker-start",
    "--json",
    "--dispatched-at",
    String(now - 10000),
  ]);
  await s.runCli(["op-end", "--allow-pending", "--at", String(now - 5000)]);
  assert.equal(s.received.length, 2);
  await s.runCli(observe);
  assert.equal(s.received.length, 4);
  const spans = s.received
    .filter((r) => r.url === "/v1/traces")
    .map((r) => decodeTrace(r.body)[0].scopeSpans[0].spans[0]);
  assert.deepEqual(spans[0].spanId, spans[1].parentSpanId);
  assert.deepEqual(spans[0].traceId, spans[1].traceId);
  assert.equal(attrs(spans[0].attributes)["orca.timing.basis"], undefined);
  data["worker-show"].delay = 4900;
  s.orca.setResponses(data);
  const replay = await s.runCli([
    "worker-settle",
    "--dispatch",
    "ctx_PRIVATE",
    "--from-show",
    "--json",
  ]);
  assert.equal(JSON.parse(replay.stdout).idempotent, true);
  assert.equal(s.received.length, 4);
  assert.equal(s.orca.calls().filter((c) => c[1] === "worker-start").length, 1);
});

test("activation suppresses historical completions for each destination and caller, including after restart", async (t) => {
  const s = await setupSandbox(t);
  s.orca.setResponses(nativeReceipts(Date.now() - 30000));
  await s.runCli(observe);
  const db = new DatabaseSync(s.dbPath);
  const boundary = () =>
    db
      .prepare("SELECT enabled_at FROM coord_observers ORDER BY rowid LIMIT 1")
      .get().enabled_at;
  const first = boundary();
  await s.runCli(observe);
  assert.equal(boundary(), first);
  await s.runCli(observe, {
    env: { ...s.env, ORCA_AGENT_SESSION_ID: "PRIVATE-other" },
  });
  writeFileSync(
    s.configPath,
    JSON.stringify({
      ...JSON.parse(readFileSync(s.configPath)),
      queueId: "second",
    }),
  );
  await s.runCli(observe);
  assert.equal(db.prepare("SELECT count(*) n FROM coord_observers").get().n, 3);
  db.close();
  assert(!s.orca.calls().some((c) => c[1] === "dispatch-show"));
  assert.equal(s.received.length, 0);
});

test("whole second completion overlapping activation remains eligible after downtime", async (t) => {
  const s = await setupSandbox(t);
  await s.runCli(observe);
  const db = new DatabaseSync(s.dbPath);
  const boundary = db
    .prepare("SELECT enabled_at FROM coord_observers")
    .get().enabled_at;
  db.close();
  const data = nativeReceipts(boundary + 1000);
  const utc = new Date(boundary).toISOString().slice(0, 19).replace("T", " ");
  data["task-list"].body.result.tasks[0].completed_at = utc;
  data["dispatch-show"].body.result.dispatch.completed_at = utc;
  data["worker-show"].body.result.dispatch.completedAt = utc;
  s.orca.setResponses(data);
  await s.runCli(observe);
  assert.equal(s.received.length, 4);
});

test("ensure is ready before dispatch, singleton across concurrent starts and supervised after crash", async (t) => {
  const s = await setupSandbox(t);
  const results = await Promise.all([
    s.runCli(["ensure"]),
    s.runCli(["observe", "--background"]),
    s.runCli(["ensure"]),
  ]);
  for (const r of results) assert.equal(JSON.parse(r.stdout).ready, true);
  const db = new DatabaseSync(s.dbPath);
  db.exec("PRAGMA busy_timeout=2000");
  const row = () => db.prepare("SELECT * FROM coord_observers").get();
  const original = row();
  assert.equal(original.ready, 1);
  await s.runCli(["ensure"]);
  assert.equal(row().owner, original.owner);
  for (let i = 0; i < 60 && !s.orca.calls().length; i++) await delay(50);
  await delay(200);
  assert.equal(s.orca.calls().length, 1);
  assert.equal(s.orca.calls()[0][1], "run-current");
  process.kill(original.pid, "SIGKILL");
  for (
    let i = 0;
    i < 100 && (row().owner === original.owner || !row().ready);
    i++
  )
    await delay(50);
  assert.notEqual(row().owner, original.owner);
  assert.equal(row().ready, 1);
  assert.equal(row().enabled_at, original.enabled_at);
  db.exec("UPDATE coord_observers SET expires=0");
  const expired = row();
  await s.runCli(["ensure"]);
  assert.notEqual(row().owner, expired.owner);
  assert.equal(row().enabled_at, original.enabled_at);
  writeFileSync(s.configPath, JSON.stringify({ enabled: false }));
  for (let i = 0; i < 100 && row().ready; i++) await delay(50);
  assert.equal(row().ready, 0);
  db.close();
});

test("foreign evidence is cached by caller and projection without starving newest tasks", async (t) => {
  const s = await activatedSandbox(t);
  const data = nativeReceipts();
  const tasks = data["task-list"].body.result.tasks;
  const original = tasks[0];
  const projected = data["dispatch-show"].body.result.dispatch;
  projected.creator_orca_session_id = "PRIVATE-other";
  s.orca.setResponses(data);
  await s.runCli(observe);
  await s.runCli(observe);
  assert.equal(
    s.orca.calls().filter((c) => c[1] === "dispatch-show").length,
    1,
  );
  assert.equal(s.received.length, 0);
  const db = new DatabaseSync(s.dbPath);
  assert.equal(
    db.prepare("SELECT count(*) n FROM coord_observations").get().n,
    0,
  );
  db.close();
  projected.creator_orca_session_id = "PRIVATE-COORD-SESSION";
  original.completed_at++;
  for (let i = 1; i <= 25; i++)
    tasks.unshift({
      ...original,
      id: "task_" + i,
      created_at: original.created_at - i,
    });
  s.orca.setResponses(data);
  const before = s.orca.calls().length;
  await s.runCli(observe);
  const queries = s.orca
    .calls()
    .slice(before)
    .filter((c) => c[1] === "dispatch-show");
  assert.equal(queries.length, 12);
  assert(queries.slice(0, 2).some((call) => call[3] === "task_PRIVATE"));
  assert.equal(s.received.length, 4);
});

test("first pass adopts a live task and resumes its completion during downtime", async (t) => {
  const s = await setupSandbox(t);
  const data = nativeReceipts();
  const task = data["task-list"].body.result.tasks[0];
  const dispatch = data["dispatch-show"].body.result.dispatch;
  const shown = data["worker-show"].body.result;
  task.completed_at = dispatch.completed_at = shown.dispatch.completedAt = null;
  task.status = dispatch.status = shown.dispatch.status = "dispatched";
  task.dispatch_id = dispatch.id;
  shown.worker.state = "running";
  s.orca.setResponses(data);
  await s.runCli(observe);
  assert.equal(s.received.length, 0);
  const status = JSON.parse((await s.runCli(["status", "--json"])).stdout);
  assert.equal(status.pendingDispatches, 1);
  task.completed_at =
    dispatch.completed_at =
    shown.dispatch.completedAt =
      Date.now();
  task.status = dispatch.status = shown.dispatch.status = "completed";
  shown.worker.state = "succeeded";
  delete task.dispatch_id;
  s.orca.setResponses(data);
  await delay(2100);
  await s.runCli(observe);
  assert.equal(s.received.length, 4);
  await s.runCli(observe);
  assert.equal(s.received.length, 4);
});

test("worker-show executor is bounded, independently verified and frozen on replay", async (t) => {
  const s = await setupSandbox(t);
  await s.runCli(["op-start", "--at", "100"]);
  for (const [index, [initial, actual, expected]] of [
    [undefined, "codex", "codex"],
    ["antigravity", "codex", "unknown"],
    [undefined, undefined, "unknown"],
    [undefined, "codex\nPRIVATE", "unknown"],
    [undefined, { agent: "PRIVATE" }, "unknown"],
    [undefined, "antigravity", "antigravity"],
  ].entries()) {
    const dispatchId = "ctx_" + index;
    const worker = effectiveWorker(dispatchId, actual);
    worker.startOptions.launch.effective.model = "PRIVATE-model";
    s.orca.setResponses({
      "worker-start": {
        body: {
          ok: true,
          result: {
            ...ids,
            dispatchId,
            worker: effectiveWorker(dispatchId, initial),
          },
        },
      },
      "worker-show": {
        body: {
          ok: true,
          result: {
            worker,
            dispatch: {
              id: dispatchId,
              taskId: ids.taskId,
              runId: ids.runId,
              status: "completed",
              completedAt: 500,
            },
          },
        },
      },
    });
    await s.runCli(["worker-start", "--json", "--dispatched-at", "200"]);
    const settle = [
      "worker-settle",
      "--dispatch",
      dispatchId,
      "--from-show",
      "--json",
    ];
    await s.runCli(settle);
    await s.runCli(settle);
    const traces = s.received.filter((r) => r.url === "/v1/traces");
    assert.equal(traces.length, index + 1);
    const span = decodeTrace(traces.at(-1).body)[0].scopeSpans[0].spans[0];
    assert.equal(span.name, "worker (" + expected + ")");
    assert.equal(attrs(span.attributes)["orca.executor"], expected);
  }
  for (const b of [readFileSync(s.dbPath), ...s.received.map((r) => r.body)])
    assert(!b.includes("PRIVATE"));
});

test("legacy pending dispatch and queued trace upgrade without executor evidence", async (t) => {
  const s = await setupSandbox(t, (_req, res, n) => {
    if (n === 1) res.statusCode = 503;
    res.end();
  });
  s.orca.setResponses(start);
  await s.runCli(["op-start", "--at", "100"]);
  await s.runCli(["worker-start", "--json", "--dispatched-at", "200"]);
  const db = new DatabaseSync(s.dbPath);
  db.exec("ALTER TABLE coord_dispatches DROP COLUMN executor");
  await s.runCli(manual);
  db.exec("UPDATE jobs SET executor=NULL,due=0");
  db.close();
  await s.runCli(["flush"]);
  const span = decodeTrace(s.received.at(-1).body)[0].scopeSpans[0].spans[0];
  assert.equal(span.name, "worker (unknown)");
  assert.equal(attrs(span.attributes)["orca.executor"], "unknown");
});
