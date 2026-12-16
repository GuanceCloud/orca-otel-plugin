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
          paneKey: "PRIVATE" + id,
          receivedAt: at,
          mainAgent: { state, stateStartedAt: at, outcome: "success" },
        });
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
      const lines = logs.filter((m) => m.startsWith(signal)).join("\n");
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
  assert.equal(logs.filter((m) => m.includes("additional=99")).length, 2);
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
      paneKey: "PRIVATE",
      receivedAt: at,
      mainAgent: { state, stateStartedAt: at, outcome: "success" },
    });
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
