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
