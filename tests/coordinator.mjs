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
const next = state[sub];
if (!next) {
  console.log(JSON.stringify({ ok: true, result: {} }));
  process.exit(0);
}
if (next.stderr) process.stderr.write(next.stderr);
console.log(JSON.stringify(next.body));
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
          status: "ready",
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
              run_id: runId,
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

  const chk = await s.runCli(["check", "--at", "1600"]);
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
  assert.equal(childSpan.name, "invoke_agent");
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
  await s.runCli(["worker-stop", "--dispatch", "ctx_a", "--at", "1200"]);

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
  await s.runCli(["worker-abandon", "--dispatch", "ctx_b", "--at", "1300"]);

  // 3. escalation stopReason=exited via check
  s.orca.setResponses({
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
  await s.runCli(["check", "--at", "1400"]);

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
    for (let i = 0; i < 60 && s.received.length < 5; i++) await delay(20);
    await deactivate();
  } finally {
    process.env.HOME = oldHome;
  }
  await s.runCli(["op-end", "--at", "1500", "--json"]);
  assert.equal(s.received.length, 7);

  const scopes = s.received
    .filter((r) => r.url === "/v1/traces")
    .map(
      (r) =>
        attrs(decodeTrace(r.body)[0].scopeSpans[0].spans[0].attributes)[
          "orca.scope"
        ],
    );
  assert.deepEqual(scopes, [
    "worker_dispatch",
    "pane_activity",
    "coordinator_operation",
  ]);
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
    "--item",
    "42",
    "--spec",
    "PRIVATE",
    "--agent",
    "codex",
    "--json",
  ]);
});
