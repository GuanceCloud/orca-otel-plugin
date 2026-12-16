import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

const event = {
  v: 1,
  agent: "codex",
  invocationId: "inv-1",
  sessionKey: "sess-1",
  sentAt: 1000,
  acceptedAt: 1010,
  endedAt: 1600,
  status: "completed",
  inputs: [
    { requestId: "req-1", method: "start", sentAt: 1000, text: "hello" },
    { requestId: "req-2", method: "steer", sentAt: 1200, text: "more" },
  ],
  output: { itemId: "item-1", receivedAt: 1500, text: "done" },
  parent: {
    id: "op-1",
    startedAt: 900,
    endedAt: 3000,
    input: "user request",
    output: "orca reply",
  },
};
function run(events, enabled = "1", preview = "1", extra = {}) {
  const result = spawnSync(
    process.execPath,
    ["experiments/orca-plugin/consume.mjs"],
    {
      input:
        "broken canary\n" + events.map((e) => JSON.stringify(e)).join("\n"),
      encoding: "utf8",
      env: {
        ...process.env,
        ORCA_INVOCATION_EXPERIMENT: enabled,
        ORCA_INVOCATION_PREVIEW: preview,
        OTEL_EXPORTER_OTLP_ENDPOINT: "https://invalid.invalid",
        ...extra,
      },
    },
  );
  assert.equal(result.stderr, "");
  assert.equal(result.status, 0);
  assert.doesNotMatch(
    result.stdout,
    /sess-1|inv-1|op-1|req-1|item-1|canary|token|tool/i,
  );
  return result.stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((s) => JSON.parse(s));
}
test("opt-in is independent of preview and the installed subscription", () => {
  assert.deepEqual(run([event], ""), []);
  assert.deepEqual(run([event], "0"), []);
  const spans = run([event], "1", "");
  assert.equal(spans.length, 2);
  assert.doesNotMatch(
    JSON.stringify(spans),
    /input|output|hello|done|request|reply/,
  );
});
test("loopback protobuf preserves explicit parent, ordered requests and distinct final responses", () => {
  const spans = run([
    event,
    event,
    {
      ...event,
      invocationId: "inv-2",
      sentAt: 2000,
      endedAt: 2600,
      acceptedAt: undefined,
      inputs: [{ ...event.inputs[0], sentAt: 2000 }],
      output: undefined,
    },
  ]);
  assert.equal(spans.length, 3);
  const [root, call, next] = spans;
  assert.equal(root.parentSpanId, undefined);
  assert.equal(root.statusCode, 0);
  assert.equal(new Set(spans.map((s) => s.spanId)).size, 3);
  assert.deepEqual(
    spans.map((s) => s.attributes["gen_ai.agent.name"]),
    ["Orca", "Codex", "Codex"],
  );
  for (const s of spans) {
    assert.equal(s.name, "invoke_agent");
    assert.equal(s.traceId, root.traceId);
    assert.equal(
      s.attributes.session_id,
      root.attributes["gen_ai.conversation.id"],
    );
    if (s !== root) assert.equal(s.parentSpanId, root.spanId);
  }
  assert.deepEqual(
    spans.map((s) => [s.startTimeUnixNano, s.endTimeUnixNano]),
    [
      ["900000000", "3000000000"],
      ["1000000000", "1600000000"],
      ["2000000000", "2600000000"],
    ],
  );
  for (const [s, input, output] of [
    [root, "user request", "orca reply"],
    [call, "hello\nmore", "done"],
  ]) {
    for (const [direction, value] of [
      ["input", input],
      ["output", output],
    ]) {
      assert.equal(s.attributes[direction + "_preview"], value);
      assert.equal(s.attributes["gtrace.observation." + direction], value);
      assert.deepEqual(
        JSON.parse(s.attributes["gen_ai." + direction + ".messages"]).map(
          (m) => m.parts[0].content,
        ),
        value.split("\n"),
      );
    }
  }
  assert.doesNotMatch(JSON.stringify(next), /output/);
});
test("overlap never establishes ancestry and terminal errors stay distinct", () => {
  const spans = run([
    null,
    { ...event, status: "working" },
    { ...event, endedAt: 999 },
    { ...event, parent: undefined, status: "failed", output: undefined },
    {
      ...event,
      sessionKey: "sess-2",
      parent: { ...event.parent, startedAt: 1001 },
      status: "interrupted",
      output: undefined,
    },
    {
      ...event,
      invocationId: "another",
      parent: { ...event.parent, id: "op-2" },
    },
  ]);
  assert.equal(spans.length, 4);
  assert.equal(new Set(spans.map((s) => s.traceId)).size, 3);
  assert.notEqual(
    spans[0].attributes.session_id,
    spans[1].attributes.session_id,
  );
  for (const [i, status] of ["failed", "interrupted"].entries()) {
    assert.equal(spans[i].parentSpanId, undefined);
    assert.equal(spans[i].statusCode, 2);
    assert.equal(spans[i].attributes["error.type"], "codex." + status);
    assert.doesNotMatch(JSON.stringify(spans[i]), /output/);
  }
});
test("content is bounded, suspicious fields are suppressed and endpoint overrides ignored", () => {
  const [root, call] = run([
    {
      ...event,
      endpoint: "https://invalid.invalid",
      prependedContext: "canary",
      parent: {
        ...event.parent,
        input: "Bearer canary",
        output: "/tmp/canary",
      },
      inputs: [{ ...event.inputs[0], text: "x ".repeat(150), image: "canary" }],
      output: { ...event.output, text: "password=canary" },
    },
  ]);
  assert.equal(root.attributes.input_preview, "[redacted]");
  assert.equal(root.attributes.output_preview, "[redacted]");
  assert.equal(call.attributes.input_preview.length, 128);
  assert.equal(call.attributes.output_preview, "[redacted]");
});

test("conflicting parent bounds cannot attach a call to a previously emitted operation", () => {
  const [root, first, second] = run([
    event,
    {
      ...event,
      invocationId: "new",
      parent: { ...event.parent, endedAt: 4000 },
    },
  ]);
  assert.equal(first.traceId, root.traceId);
  assert.notEqual(second.traceId, root.traceId);
  assert.equal(second.parentSpanId, undefined);
});
