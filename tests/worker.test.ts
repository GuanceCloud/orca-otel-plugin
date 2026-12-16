import { resolver } from "../src/source.ts";
import { mountWorker, test } from "orca/testing";
import * as plugin from "../src/main.ts";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
test("native event schema and worker loading with configuration absent", async () => {
  const old = process.env.HOME;
  const home = mkdtempSync(join(tmpdir(), "orca-native-"));
  process.env.HOME = home;
  try {
    const worker = await mountWorker(plugin);
    await worker.emit("agent.status.changed", {
      workspaceId: null,
      paneKey: "example",
      receivedAt: 100,
      state: "working",
      mainAgent: { state: "working", stateStartedAt: 99 },
    });
    assert.match(worker.logs.join(" "), /configuration unavailable/);
    assert.deepEqual(worker.refusals, []);
    await worker.deactivate();
  } finally {
    process.env.HOME = old;
    rmSync(home, { recursive: true, force: true });
  }
});

test("native worker accepts workspace-scoped agent lookup under manifest grants", async () => {
  let type;
  const worker = await mountWorker({
    default(orca) {
      const resolve = resolver(orca);
      orca.events.on("agent.status.changed", async (event) => {
        type = await resolve(event)?.();
      });
    },
  });
  try {
    const terminalId = "synthetic-terminal";
    worker.host.respond("agents.list", {
      agents: [
        {
          terminalId,
          title: null,
          state: "done",
          stateStartedAt: 99,
          agent: "codex",
        },
      ],
    });
    await worker.emit("agent.status.changed", {
      workspaceId: "internal",
      workspaceListId: "synthetic-workspace",
      terminalId,
      paneKey: "example",
      receivedAt: 100,
      state: "done",
      mainAgent: { state: "done", stateStartedAt: 99, outcome: "success" },
    });
    assert.deepEqual(worker.refusals, []);
    assert.deepEqual(worker.host.callsOf("agents.list"), [
      { workspaceId: "synthetic-workspace" },
    ]);
    assert.equal(type, "codex");
  } finally {
    await worker.deactivate();
  }
});
