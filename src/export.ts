import { receipt } from "./response.ts";
import { validWorkers } from "./dispatch.ts";
import { hash, activityId, type Interval } from "./activity.ts";
import { resource, url, type Config } from "./config.ts";

// OTLP protobuf subset: length-delimited messages, enums, fixed64 timestamps and doubles.
function varint(n: number) {
  const bytes = [];
  while (n >= 128) {
    bytes.push((n % 128) + 128);
    n = Math.floor(n / 128);
  }
  return Buffer.from([...bytes, n]);
}
function field(id: number, ...parts: (Buffer | string)[]) {
  const b = Buffer.concat(
    parts.map((p) => (typeof p === "string" ? Buffer.from(p) : p)),
  );
  return Buffer.concat([varint(id * 8 + 2), varint(b.length), b]);
}
const scalar = (id: number, n: number) =>
  Buffer.concat([varint(id * 8), varint(n)]);
function fixed(id: number, value: bigint | number) {
  const b = Buffer.alloc(8);
  if (typeof value === "bigint") b.writeBigUInt64LE(value);
  else b.writeDoubleLE(value);
  return Buffer.concat([varint(id * 8 + 1), b]);
}
function attrs(id: number, map: Record<string, string>) {
  return Object.entries(map).map(([key, value]) =>
    field(id, field(1, key), field(2, field(1, value))),
  );
}

function request(c: Config, content: Buffer) {
  const resourceMessage = field(1, ...attrs(1, resource(c)));
  const scope = field(1, field(1, "orca-otel-plugin"));
  return field(1, resourceMessage, field(2, scope, field(2, content)));
}

export function encodeTrace(
  span: {
    traceId: string;
    spanId: string;
    parentSpanId?: string;
    start: bigint;
    end: bigint;
    fields: Record<string, string>;
    statusCode: 0 | 1 | 2;
  },
  c: Config,
) {
  return request(
    c,
    Buffer.concat([
      field(1, Buffer.from(span.traceId, "hex")),
      field(2, Buffer.from(span.spanId, "hex")),
      ...(span.parentSpanId
        ? [field(4, Buffer.from(span.parentSpanId, "hex"))]
        : []),
      field(5, "invoke_agent"),
      scalar(6, 1),
      fixed(7, span.start),
      fixed(8, span.end),
      ...attrs(9, span.fields),
      field(15, scalar(3, span.statusCode)),
    ]),
  );
}

function workerFields(
  worker: import("./dispatch.ts").Dispatch["worker"],
  c: Config,
) {
  const fields = { ...worker.fields };
  if (
    c.captureContent === "worker" &&
    c.workers?.runId &&
    validWorkers(c.workers) &&
    fields["orca.run.id"] === hash("orca.run.v1", c.workers.runId)
  )
    for (const k of ["input", "output"] as const) {
      const value = worker[k];
      if (!value) continue;
      fields[k] = value;
      fields["gtrace.observation." + k] = value;
      fields[k + "_preview"] = Array.from(value).slice(0, 160).join("");
      fields[k + "_length"] = String(Array.from(value).length);
      fields["orca." + k + ".source"] =
        k === "input" ? "task.spec" : "worker_report";
      fields["gen_ai." + k + ".messages"] = JSON.stringify([
        {
          role: k === "input" ? "user" : "assistant",
          parts: [{ type: "text", content: value }],
        },
      ]);
    }
  if (fields.output) fields["gen_ai.output.type"] = "text";
  return fields;
}
export function encode(
  activity: Interval & { worker?: import("./dispatch.ts").Dispatch["worker"] },
  c: Config,
) {
  const worker = activity.worker;
  const { start, end, outcome } = activity;
  const id = activityId(activity);
  const ok = outcome === "success";
  const final_status = ok || outcome === "failure" ? "completed" : "cancelled";
  const span = {
    start: BigInt(start) * 1000000n,
    end: BigInt(end) * 1000000n,
    fields: {
      "gen_ai.operation.name": "invoke_agent",
      ...(worker
        ? workerFields(worker, c)
        : { "orca.activity.id": id, "orca.scope": "pane_activity" }),
      "orca.outcome": outcome,
      status: ok ? "ok" : "error",
      final_status,
      ...(!ok ? { "error.type": "orca." + outcome } : {}),
    },
  };
  const traces = encodeTrace(
    {
      ...span,
      traceId: worker?.traceId ?? id.slice(0, 32),
      spanId: worker?.spanId ?? id.slice(32, 48),
      parentSpanId: worker?.parentSpanId,
      statusCode: ok ? 1 : 2,
    },
    c,
  );
  const duration = Number(span.end - span.start) / 1e9;
  const bounds = [1, 5, 10, 30, 60, 120, 300, 600, 1800, 3600, 7200];
  const index = bounds.filter((b) => duration > b).length;
  const point = field(
    1,
    ...attrs(9, {
      "orca.scope": worker ? "worker_dispatch" : "pane_activity",
      final_status: span.fields.final_status,
      status: span.fields.status === "ok" ? "completed" : "error",
    }),
    fixed(2, span.start),
    fixed(3, span.end),
    fixed(4, 1n),
    fixed(5, duration),
    ...[...bounds, Infinity].map((_, i) => fixed(6, i === index ? 1n : 0n)),
    ...bounds.map((b) => fixed(7, b)),
  );
  const metrics = request(
    c,
    Buffer.concat([
      field(1, "gen_ai.workflow.duration"),
      field(3, "s"),
      field(9, point, scalar(2, 1)),
    ]),
  );
  return { traces, metrics };
}
export type Signal = "traces" | "metrics";
export async function send(
  signal: Signal,
  body: Buffer,
  c: Config,
  cancel?: AbortSignal,
) {
  try {
    const headers = new Headers(c.headers);
    headers.set("content-type", "application/x-protobuf");
    const timeout = AbortSignal.timeout(
      Math.min(5000, Math.max(100, Math.floor(c.timeoutMs ?? 2500))),
    );
    const res = await fetch(url(c, signal), {
      method: "POST",
      redirect: "error",
      headers,
      body: new Uint8Array(body),
      signal: cancel ? AbortSignal.any([timeout, cancel]) : timeout,
    });
    const status = res.status;
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return { kind: "http", status } as const;
    }
    return { kind: await receipt(res, signal === "traces"), status } as const;
  } catch (error) {
    return {
      kind:
        error instanceof Error && error.name === "TimeoutError"
          ? "timeout"
          : "network",
    } as const;
  }
}
export type Delivery = Awaited<ReturnType<typeof send>> | { kind: "encoding" };
