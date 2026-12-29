import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import activate, { deactivate } from "../src/main.ts";

test("retained configuration isolates endpoint and X-Token changes and resumes only failed signals on update", async (t) => {
  const oldHome = process.env.HOME;
  const home = mkdtempSync(join(tmpdir(), "destinations-"));
  process.env.HOME = home;
  const servers = [];
  const requests = [];
  let reject = "both";
  const tokens = ["synthetic-first-private", "synthetic-second-private"];
  const dir = join(home, ".config", "orca-otel-plugin");
  const config = join(dir, "gtrace.json");
  const dbPath = join(dir, "activity.sqlite");
  t.after(async () => {
    await deactivate();
    for (const server of servers) server.close();
    process.env.HOME = oldHome;
    rmSync(home, { recursive: true, force: true });
  });
  async function receiver(name) {
    const server = createServer(async (req, res) => {
      const parts = [];
      for await (const b of req) parts.push(b);
      const body = Buffer.concat(parts);
      const signal = req.url.endsWith("llm") ? "trace" : "metric";
      requests.push([
        name,
        tokens.indexOf(req.headers["x-token"]),
        signal,
        tokens.some((secret) => body.includes(secret)),
      ]);
      if (reject === "both" || reject === signal) res.statusCode = 503;
      res.end();
    });
    servers.push(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return "http://127.0.0.1:" + server.address().port;
  }
  const a = await receiver("a"),
    b = await receiver("b");
  const cli = join(home, "stub");
  cpSync("scripts", join(home, "scripts"), { recursive: true });
  mkdirSync(join(home, "plugin"));
  cpSync("orca-plugin.json", join(home, "plugin/orca-plugin.json"));
  writeFileSync(
    cli,
    `#!/bin/sh
echo '{"ok":true,"result":{"plugins":[{"pluginKey":"local.guance-gtrace","version":"0.1.5","status":"running"}],"pluginKey":"local.guance-gtrace","version":"0.1.5","plugin":{"status":"idle"},"contentHash":"${"a".repeat(64)}"}}'
`,
    { mode: 0o700 },
  );
  function install(...args) {
    const log = execFileSync(
      process.execPath,
      [join(home, "scripts/install.mjs"), "latest", ...args],
      { env: { HOME: home, ORCA_CLI_COMMAND: cli } },
    );
    assert(!tokens.some((token) => log.includes(token)));
  }
  let emit;
  let started;
  const host = {
    api: { major: 1, minor: 10 },
    grantedCapabilities: ["agent:read"],
    host: {
      call: async () => ({
        agents: [
          {
            terminalId: "synthetic",
            state: "working",
            stateStartedAt: started,
            agent: "codex",
          },
        ],
      }),
    },
    events: {
      on(_, fn) {
        emit = fn;
        return { dispose() {} };
      },
    },
  };
  async function cycle(id, expected) {
    activate(host);
    await new Promise((r) => setImmediate(r));
    if (id) {
      for (const state of ["working", "done"]) {
        const at = Date.now() - (state === "working" ? 100 : 0);
        started = at;
        emit({
          terminalId: "synthetic",
          workspaceId: "internal",
          workspaceListId: "workspace",
          paneKey: id,
          state,
          receivedAt: at,
          mainAgent: { state, stateStartedAt: at, outcome: "success" },
        });
        await delay(0);
      }
    }
    for (let n = 0; n < 100 && requests.length < expected; n++) await delay(30);
    await deactivate();
    assert.equal(requests.length, expected);
  }
  function ready(count) {
    const db = new DatabaseSync(dbPath);
    // Make every retry eligible, including older queues.
    assert.equal(db.prepare("UPDATE jobs SET due=0").run().changes, count);
    db.close();
    assert(!tokens.some((token) => readFileSync(dbPath).includes(token)));
  }
  install("--endpoint", a, "--x-token", tokens[0]);
  await cycle("one", 2);
  ready(2);
  install("--endpoint", b);
  await cycle("two", 4);
  ready(4);
  // Edit just the header in place, without rotating the installation's queueId.
  const c = JSON.parse(readFileSync(config));
  c.headers["X-Token"] = tokens[1];
  writeFileSync(config, JSON.stringify(c));
  reject = "metric";
  await cycle("three", 6);
  ready(5);
  const before = readFileSync(config);
  install("--no-config");
  assert.deepEqual(readFileSync(config), before);
  reject = "none";
  await cycle(null, 7);
  ready(4);
  assert.deepEqual(requests, [
    ["a", 0, "trace", false],
    ["a", 0, "metric", false],
    ["b", 0, "trace", false],
    ["b", 0, "metric", false],
    ["b", 1, "trace", false],
    ["b", 1, "metric", false],
    ["b", 1, "metric", false],
  ]);
});
