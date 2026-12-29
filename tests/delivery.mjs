import { hash } from "../src/activity.ts";
import { resolver } from "../src/source.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import activate, { deactivate } from "../src/main.ts";
import { diagnostics } from "../src/diagnostics.ts";
import { Store } from "../src/store.ts";

async function setup(t, reply) {
  const old = process.env.HOME;
  const home = (process.env.HOME = mkdtempSync(join(tmpdir(), "delivery-")));
  const requests = [0, 0],
    logs = [];
  const server = createServer((req, res) => {
    req.resume();
    const i = req.url.endsWith("llm") ? 0 : 1;
    reply(res, i, ++requests[i]);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const dir = join(home, ".config/orca-otel-plugin");
  mkdirSync(dir, { recursive: true });
  const endpoint = "http://127.0.0.1:" + server.address().port + "/PRIVATE";
  const config = {
    enabled: true,
    endpoint,
    headers: { "X-Token": "PRIVATE" },
    resourceAttributes: { team: "PRIVATE" },
  };
  const save = () =>
    writeFileSync(join(dir, "gtrace.json"), JSON.stringify(config));
  save();
  let emit;
  const host = {
    ...publicApi(async () => ({
      agents: [
        {
          terminalId: "synthetic",
          state: "working",
          stateStartedAt: 1,
          agent: "codex",
        },
      ],
    })),
    log: (m) => logs.push(m),
    events: {
      on(_, fn) {
        emit = fn;
        return { dispose() {} };
      },
    },
  };
  const db = new DatabaseSync(join(dir, "activity.sqlite"));
  t.after(async () => {
    await deactivate();
    db.close();
    server.close();
    process.env.HOME = old;
    rmSync(home, { recursive: true, force: true });
    assert.doesNotMatch(
      logs.join(" "),
      /PRIVATE|127\.0|X-Token|team|\/tmp|http:/i,
    );
  });
  const rows = () =>
    db.prepare("SELECT tries,owner,due FROM jobs ORDER BY signal DESC").all();
  async function cycle(expected, id) {
    activate(host);
    await delay(1);
    if (id)
      for (const state of ["working", "done"]) {
        const at = state === "working" ? 1 : 2;
        emit({
          state,
          workspaceId: "internal",
          workspaceListId: "workspace",
          terminalId: "synthetic",
          paneKey: "PRIVATE" + id,
          receivedAt: at,
          mainAgent: { state, stateStartedAt: at, outcome: "success" },
        });
        if (state === "working") await delay(0);
      }
    for (let n = 0; n < 200; n++) {
      const jobs = rows();
      if (
        jobs.length === expected &&
        jobs.every((j) => (!j.owner || j.owner === "other") && j.due > 0)
      )
        break;
      await delay(10);
    }
    await deactivate();
    const jobs = rows();
    assert.equal(jobs.length, expected);
    assert(jobs.every((j) => (!j.owner || j.owner === "other") && j.due > 0));
    db.exec("UPDATE jobs SET due=0");
    return jobs.map((j) => j.tries);
  }
  return {
    event: () => emit({}),
    emit: (e) => emit(e),
    cycle,
    logs,
    requests,
    server,
    host,
    config,
    save,
    db,
  };
}

for (const [name, limits, counts] of [
  ["both accepted", [0, 0], [1, 1]],
  ["traces 503", [4, 0], [4, 1]],
  ["metrics 401", [0, 4], [1, 4]],
  ["both fail", [4, 4], [4, 4]],
  ["recovery including last retry", [1, 3], [2, 4]],
]) {
  test(name + " across restarts", async (t) => {
    const { cycle, logs, requests } = await setup(t, (res, i, n) => {
      if (n <= limits[i]) res.statusCode = i ? 401 : 503;
      res.end(res.statusCode === 200 ? "" : "PRIVATE");
    });
    for (let n = 1; n <= 4; n++) {
      const waiting = limits.filter((l) => l >= n && n < 4);
      assert.deepEqual(
        await cycle(waiting.length, "same"),
        waiting.map(() => n),
      );
    }
    await cycle(0, "same");
    assert.deepEqual(requests, counts);
    for (const [i, limit] of limits.entries()) {
      const signal = i ? "metrics" : "traces";
      const lines = logs
        .filter((m) => m.includes(" " + signal + " "))
        .join("\n");
      if (limit)
        assert.match(
          lines,
          new RegExp("HTTP " + (i ? 401 : 503) + " retry=1/3 delay_ms=1000"),
        );
      if (limit === 4) assert.match(lines, /dropped HTTP \d+ attempts=4/);
      else {
        assert.match(lines, /accepted HTTP 200/);
        if (limit) assert(lines.includes("recovered retry=" + limit + "/3"));
      }
    }
    await cycle(0, "new");
    assert.deepEqual(
      requests,
      counts.map((n) => n + 1),
    );
  });
}

test("connection refused exhausts both signals", async (t) => {
  const { cycle, server, logs } = await setup(t, () => assert.fail());
  await new Promise((r) => server.close(r));
  for (let i = 1; i <= 4; i++)
    await cycle(i === 4 ? 0 : 2, i === 1 ? "one" : null);
  await cycle(0);
  assert.equal(logs.filter((m) => m.includes("failed network")).length, 6);
  assert.equal(logs.filter((m) => m.includes("dropped network")).length, 2);
});

test("HTML, truncated and oversized acknowledgements retry; partial responses are terminal", async (t) => {
  const { cycle, requests, logs } = await setup(t, (res, i, n) => {
    if (n === 1 && !i) {
      res.setHeader("Content-Type", "text/html");
      return res.end("<html>PRIVATE</html>");
    }
    res.setHeader("Content-Type", "application/x-protobuf");
    if (n === 1) return res.end(Buffer.from([10, 0, 1]));
    if (n === 2 && !i) return res.end(Buffer.alloc(65537));
    if (i) return res.end(Buffer.from([10, 2, 8, 1]));
    res.end(Buffer.from([10, 9, 18, 7, ...Buffer.from("PRIVATE")]));
  });
  await cycle(2, "one");
  await cycle(1);
  await cycle(0);
  await cycle(0);
  assert.deepEqual(requests, [3, 2]);
  assert.equal(logs.filter((m) => m.includes("invalid_response")).length, 3);
  assert(
    logs.some((m) => m.includes("metrics dropped partial_success rejected")),
  );
  assert(logs.some((m) => m.includes("traces partial_success warning")));
});

test("legacy failures respect scope and leases", async (t) => {
  const { cycle, requests, db, logs } = await setup(t, (res, i, n) => {
    res.statusCode = n === 1 ? 503 : 200;
    res.end();
  });
  await cycle(2, "one");
  db.exec(
    "UPDATE jobs SET tries=3; UPDATE jobs SET tries=9,owner='other',due=9999999999999 WHERE signal='metrics'",
  );
  const other = new Store(
    join(process.env.HOME, ".config/orca-otel-plugin/activity.sqlite"),
    "another",
  );
  assert.equal(other.claim(), undefined);
  other.db.close();
  await cycle(1, "one");
  await cycle(0, "one");
  await cycle(0, "one");
  assert.deepEqual(requests, [2, 1]);
  assert(logs.some((m) => m.includes("metrics dropped legacy_limit")));
});

test("bounded diagnostics and throwing logger", async (t) => {
  const logs = [];
  const log = diagnostics({ log: (m) => logs.push(m) });
  for (let i = 0; i < 100; i++)
    for (const kind of ["accepted", "network"])
      log.delivery(
        { signal: "metrics", tries: 0 },
        { kind, status: 200 },
        kind === "network" ? 1000 : 0,
      );
  assert.equal(logs.length, 2);
  log.summary(Infinity);
  assert.equal(logs.filter((m) => m.includes("additional=198")).length, 1);
  const { cycle, host, requests } = await setup(t, (res) => res.end());
  host.log = () => {
    throw Error("PRIVATE");
  };
  await cycle(0, "one");
  assert.deepEqual(requests, [1, 1]);
});

test("configuration changes pause and resume; storage failures stay private", async (t) => {
  const { host, event, config, save, logs, db } = await setup(t, () =>
    assert.fail(),
  );
  activate(host);
  config.queueId = "PRIVATE";
  save();
  event();
  config.enabled = false;
  save();
  event();
  delete config.queueId;
  config.enabled = true;
  save();
  event();
  await deactivate();
  db.exec("DROP TABLE jobs; CREATE VIEW jobs AS SELECT 1 AS due");
  activate(host);
  await deactivate();
  for (const message of [
    "Configuration changed",
    "configuration unavailable",
    "Configuration restored",
    "storage unavailable",
  ])
    assert(
      logs.some((m) => m.includes(message)),
      message,
    );
});

test("empty, protobuf and JSON export acknowledgements", async () => {
  const { receipt } = await import("../src/response.ts");
  for (const [body, expected] of [
    [[], "accepted"],
    [[10, 0], "accepted"],
    [[10, 2, 8, 0], "accepted"],
    [[10, 1, 8], "invalid_response"],
    ["{}", "accepted"],
    ['{"partialSuccess":{"rejectedDataPoints":"1"}}', "rejected"],
    ['{"partialSuccess":{"errorMessage":"PRIVATE"}}', "warning"],
    ['{"error":"PRIVATE"}', "invalid_response"],
  ]) {
    const json = typeof body === "string";
    assert.equal(
      await receipt(
        new Response(json ? body : Buffer.from(body), {
          headers: {
            "content-type": json
              ? "application/json"
              : "application/x-protobuf",
          },
        }),
        false,
      ),
      expected,
    );
  }
});

test("live polling respects backoff and stops after the fourth failure", async (t) => {
  const times = [];
  const { host, requests, logs, db, emit } = await setup(t, (res, i) => {
    if (i === 0) {
      times.push(Date.now());
      res.statusCode = 503;
    }
    res.end();
  });
  activate(host);
  await delay(1);
  for (const state of ["working", "done"]) {
    const at = state === "working" ? 1 : 2;
    emit({
      state,
      workspaceId: "internal",
      workspaceListId: "workspace",
      terminalId: "synthetic",
      paneKey: "PRIVATE",
      receivedAt: at,
      mainAgent: { state, stateStartedAt: at, outcome: "success" },
    });
    if (state === "working") await delay(0);
  }
  for (let n = 0; n < 180 && !logs.some((m) => m.includes("dropped")); n++)
    await delay(100);
  await delay(2200);
  assert.deepEqual(requests, [4, 1]);
  assert.equal(db.prepare("SELECT count(*) n FROM jobs").get().n, 0);
  for (const [i, ms] of [1000, 2000, 4000].entries()) {
    assert(times[i + 1] - times[i] >= ms - 10);
    assert(logs.some((m) => m.includes(`retry=${i + 1}/3 delay_ms=${ms}`)));
  }
  assert(logs.some((m) => m.includes("traces dropped HTTP 503 attempts=4")));
});

const status = (terminalId, state = "done") => ({
  workspaceId: "PRIVATE-internal",
  workspaceListId: "PRIVATE-workspace",
  terminalId,
  paneKey: terminalId,
  state,
  receivedAt: 3,
  mainAgent: {
    state,
    stateStartedAt: state === "done" ? 2 : 1,
    outcome: "success",
  },
  get title() {
    throw Error("PRIVATE");
  },
});
const publicApi = (call) => ({
  api: { major: 1, minor: 10 },
  grantedCapabilities: ["agent:read"],
  host: { call },
});
const row = {
  terminalId: "PRIVATE-one",
  agent: "codex",
  state: "done",
  stateStartedAt: 2,
  get title() {
    throw Error("PRIVATE");
  },
  get task() {
    throw Error("PRIVATE");
  },
};

test("concurrent identical failures retain individual sources across restart", async (t) => {
  const { host, config, save, logs, db, emit, cycle, requests } = await setup(
    t,
    (res, i, n) => {
      res.statusCode = i && n <= 2 ? 503 : 200;
      res.end();
    },
  );
  config.resourceAttributes.agent_name = "orca_lr";
  save();
  const calls = [];
  Object.assign(
    host,
    publicApi(async (...args) => {
      calls.push(args);
      return {
        agents: [
          row,
          {
            terminalId: "PRIVATE-two",
            agent: "antigravity",
            state: "working",
            stateStartedAt: 2,
          },
        ],
      };
    }),
  );
  activate(host);
  await delay(5);
  const terminals = ["PRIVATE-one", "PRIVATE-two"];
  for (const state of ["working", "done", "done"])
    for (const id of terminals) emit(status(id, state));
  for (
    let n = 0;
    n < 150 && logs.filter((m) => m.includes("failed HTTP")).length < 2;
    n++
  )
    await delay(10);
  await deactivate();
  assert.deepEqual(requests, [1, 2]);
  db.exec("UPDATE jobs SET due=0");
  await cycle(0);
  assert.deepEqual(
    calls,
    [...terminals, ...terminals].map(() => [
      "agents.list",
      { workspaceId: "PRIVATE-workspace" },
    ]),
  );
  assert.deepEqual(requests, [1, 4]);
  assert(
    logs.every((m) =>
      /^\[orca-otel-plugin\] (INFO|WARN|ERROR) agent=orca_lr /.test(m),
    ),
  );
  assert(
    logs.includes(
      "[orca-otel-plugin] INFO agent=orca_lr Startup: ready version=0.1.5",
    ),
  );
  for (const [i, id] of terminals.entries()) {
    const prefix = hash("orca.activity.v1", hash("pane", id), 1).slice(0, 12);
    const lines = logs.filter((m) =>
      m.includes(
        "activity=" + prefix + " executor=" + (i ? "unknown" : "codex"),
      ),
    );
    assert.equal(lines.length, i ? 3 : 4);
    assert.equal(
      lines.filter((m) => m.includes("traces accepted")).length,
      i ? 0 : 1,
    );
    assert.match(lines[0], /metrics failed HTTP 503/);
    assert.match(lines.at(-1), /metrics recovered/);
  }
});

test("scoped executor requires unique current evidence and bounded RPCs", async () => {
  const event = status(row.terminalId);
  delete event.title;
  const valid = {
    terminalId: row.terminalId,
    state: "done",
    stateStartedAt: 2,
    agent: "antigravity",
  };
  const lookup = (agents) =>
    resolver(publicApi(async () => ({ agents })))({
      ...event,
      sessionId: "PRIVATE-resume",
    })();
  assert.equal(await lookup([valid]), "antigravity");
  for (const agents of [
    [],
    [row, row],
    [row, valid],
    [{ ...valid, terminalId: "other" }],
    [{ ...valid, stateStartedAt: 1 }],
    [{ ...valid, sessionId: "other" }],
    [{ ...valid, agent: "PRIVATE" }],
    null,
  ])
    assert.equal(await lookup(agents), "unknown");
  const api = publicApi(() => {
    throw Error("PRIVATE");
  });
  assert.equal(await resolver(api)(event)(), "unknown");
  for (const patch of [
    { workspaceListId: null },
    { workspaceId: null },
    { terminalId: " " },
    { state: "working" },
  ])
    assert.equal(resolver(api)({ ...event, ...patch }), undefined);
  for (const patch of [
    { api: { major: 1, minor: 9 } },
    { grantedCapabilities: [] },
    { api: undefined },
  ])
    assert.equal(resolver({ ...api, ...patch })(event), undefined);
  const resolve = resolver(publicApi(() => new Promise(() => {})));
  assert.deepEqual(
    await Promise.all(Array.from({ length: 8 }, () => resolve(event)())),
    Array(8).fill("unknown"),
  );
  assert.equal(resolve(event), undefined);
});

test("bounded summaries have no activity and unsafe labels never reach the logger", async () => {
  const logs = [];
  for (const agent_name of [
    "PRIVATE\nWARN",
    "PRIVATE\x1b",
    "PRIVATE user",
    "sk-PRIVATE",
    "ghp_PRIVATE",
    "PRIVATE",
    "a".repeat(33),
    {},
    "tokenPRIVATE",
  ]) {
    diagnostics(
      { log: (m) => logs.push(m) },
      {
        resourceAttributes: { agent_name },
        headers: { Authorization: "Bearer PRIVATE" },
      },
    ).report("ready");
    assert.equal(logs.pop(), "[orca-otel-plugin] WARN agent=unknown ready");
  }
  const log = diagnostics({ log: (m) => logs.push(m) });
  for (let i = 0; i < 300; i++)
    log.delivery(
      {
        pane: "PRIVATE",
        start: i,
        executor: "PRIVATE",
        signal: "metrics",
        tries: 3,
      },
      { kind: "http", status: 503 },
      0,
    );
  assert.equal(logs.length, 256);
  assert(
    logs.every(
      (m) =>
        m.includes("ERROR agent=unknown activity=") &&
        m.includes("executor=unknown metrics dropped") &&
        !m.includes("PRIVATE"),
    ),
  );
  log.summary(Infinity);
  assert.equal(
    logs.at(-1),
    "[orca-otel-plugin] WARN agent=unknown Log limit additional=44",
  );
  diagnostics({
    log: async () => {
      throw Error("PRIVATE");
    },
  }).report("ready");
  await delay(1);
});
