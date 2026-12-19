import { resolver } from "../src/source.ts";
import { mountWorker, test } from "orca/testing";
import * as plugin from "../src/main.ts";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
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

test("the installed contribution set passes through launch and prompt hooks and observes working tasks", async () => {
  const old = process.env.HOME;
  const home = mkdtempSync(join(tmpdir(), "native-snapshot-"));
  process.env.HOME = home;
  try {
    const dir = join(home, ".config", "orca-otel-plugin");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "gtrace.json"),
      JSON.stringify({ enabled: true, endpoint: "http://127.0.0.1:1" }),
    );
    const worker = await mountWorker(plugin);
    try {
      const terminalId = "synthetic";
      const launch = {
        terminalId,
        agent: "codex",
        workspaceId: null,
        workspaceKind: null,
        command: "PRIVATE",
        env: { test: "PRIVATE" },
      };
      assert.deepEqual(await worker.hooks.fire("agent.launch.before", launch), {
        kind: "continue",
        event: launch,
      });
      const prompt = {
        terminalId,
        agent: "codex",
        prompt: "PRIVATE",
        inputKind: "orchestration" as const,
      };
      assert.deepEqual(await worker.hooks.fire("agent.prompt.before", prompt), {
        kind: "continue",
        event: prompt,
      });
      const at = Date.now();
      worker.host.respond("agents.list", {
        agents: [
          {
            terminalId,
            title: null,
            agent: "codex",
            task: { title: "PRIVATE" },
            state: "working",
            stateStartedAt: at,
          },
        ],
      });
      await worker.emit("agent.status.changed", {
        workspaceId: "raw",
        workspaceListId: "workspace",
        terminalId,
        paneKey: "synthetic",
        receivedAt: at,
        state: "working",
        mainAgent: { state: "working", stateStartedAt: at },
      });
      assert.deepEqual(worker.host.callsOf("agents.list"), [
        { workspaceId: "workspace" },
      ]);
      assert.deepEqual(worker.refusals, []);
      assert.doesNotMatch(worker.logs.join(" "), /PRIVATE|failed/i);
    } finally {
      await worker.deactivate();
    }
  } finally {
    process.env.HOME = old;
    rmSync(home, { recursive: true, force: true });
  }
});
