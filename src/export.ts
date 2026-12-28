import { executor, observation } from "./source.ts";
import { inputKind } from "./hooks.ts";
import { receipt } from "./response.ts";
import { activityId, hash, type Interval } from "./activity.ts";
import { resource, url, type Config } from "./config.ts";
import { maxRetries, type Job, type JobMeta, type Store } from "./store.ts";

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
      field(
        5,
        span.fields["orca.scope"] === "worker_dispatch"
          ? `invoke_agent Worker (${executor(span.fields["orca.executor"])})`
          : "invoke_agent",
      ),
      scalar(6, 1),
      fixed(7, span.start),
      fixed(8, span.end),
      ...attrs(9, span.fields),
      field(15, scalar(3, span.statusCode)),
    ]),
  );
}

function nonZeroHex(hex: string) {
  return /^0+$/.test(hex) ? hex.slice(0, -1) + "1" : hex;
}

function childSpanId(
  opHash: string,
  dispatchHash: string,
  parentSpanId: string,
) {
  let candidate = nonZeroHex(
    hash("orca.dispatch.span.v1", opHash, dispatchHash).slice(32, 48),
  );
  if (candidate === parentSpanId) {
    candidate = nonZeroHex(
      hash("orca.dispatch.span.v1.alt", opHash, dispatchHash).slice(32, 48),
    );
  }
  return candidate;
}

export function parseMeta(
  raw: string | JobMeta | null | undefined,
): JobMeta | undefined {
  if (raw == null) return;
  const meta =
    typeof raw === "string" ? (JSON.parse(raw) as unknown) : (raw as unknown);
  if (!meta || typeof meta !== "object" || Array.isArray(meta))
    throw Error("Invalid job metadata");
  const record = meta as Record<string, unknown>;
  if (record.kind === "coordinator_operation") {
    if (
      typeof record.opHash !== "string" ||
      !/^[a-f0-9]{64}$/.test(record.opHash)
    )
      throw Error("Invalid coordinator operation metadata");
    if (record.taskHash != null || record.runHash != null)
      for (const key of ["taskHash", "runHash"])
        if (
          typeof record[key] !== "string" ||
          !/^[a-f0-9]{64}$/.test(record[key])
        )
          throw Error("Invalid task metadata");
    return record as JobMeta;
  }
  if (record.kind === "worker_dispatch") {
    for (const key of ["opHash", "runHash", "taskHash", "dispatchHash"]) {
      const value = record[key];
      if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value))
        throw Error("Invalid worker dispatch metadata");
    }
    if (
      typeof record.settlementSource !== "string" ||
      ![
        "worker_done",
        "worker_stop",
        "worker_abandon",
        "escalation",
        "termination",
      ].includes(record.settlementSource)
    )
      throw Error("Invalid settlement source");
    return record as JobMeta;
  }
  throw Error("Unknown job metadata kind");
}

export function encode(
  activity: Interval & {
    executor?: string;
    task?: string;
    inputKind?: string;
    launched?: number;
    meta?: string | JobMeta | null;
  },
  c: Config,
) {
  const { start, end, outcome } = activity;
  const id = activityId(activity);
  const meta = parseMeta(activity.meta);
  const ok = outcome === "success";
  const final_status = ok || outcome === "failure" ? "completed" : "cancelled";
  const status = ok ? "ok" : "error";
  const startNs = BigInt(start) * 1000000n;
  const endNs = BigInt(end) * 1000000n;

  let traceId: string;
  let spanId: string;
  let parentSpanId: string | undefined;
  let scopeTag: string;
  let fields: Record<string, string>;

  if (meta?.kind === "coordinator_operation") {
    traceId = nonZeroHex(meta.opHash.slice(0, 32));
    spanId = nonZeroHex(meta.opHash.slice(32, 48));
    scopeTag = "coordinator_operation";
    fields = {
      "gen_ai.operation.name": "invoke_agent",
      "orca.scope": scopeTag,
      "orca.operation.id": meta.opHash,
      ...(meta.taskHash && meta.runHash
        ? {
            "orca.task.id": meta.taskHash,
            "orca.run.id": meta.runHash,
            "orca.timing.basis": "task_creation_to_completion",
          }
        : {}),
      "orca.outcome": outcome,
      status,
      final_status,
      ...(!ok ? { "error.type": "orca." + (meta.errorKind ?? outcome) } : {}),
    };
  } else if (meta?.kind === "worker_dispatch") {
    const rootSpanId = nonZeroHex(meta.opHash.slice(32, 48));
    traceId = nonZeroHex(meta.opHash.slice(0, 32));
    spanId = childSpanId(meta.opHash, meta.dispatchHash, rootSpanId);
    parentSpanId = rootSpanId;
    scopeTag = "worker_dispatch";
    fields = {
      "gen_ai.operation.name": "invoke_agent",
      "orca.scope": scopeTag,
      "orca.operation.id": meta.opHash,
      "orca.run.id": meta.runHash,
      "orca.task.id": meta.taskHash,
      "orca.dispatch.id": meta.dispatchHash,
      "orca.executor": executor(activity.executor),
      "orca.timing.basis": "dispatch_to_settlement",
      "orca.settlement.source": meta.settlementSource,
      "orca.outcome": outcome,
      status,
      final_status,
      ...(!ok ? { "error.type": "orca." + (meta.errorKind ?? outcome) } : {}),
    };
  } else {
    traceId = id.slice(0, 32);
    spanId = id.slice(32, 48);
    scopeTag = "pane_activity";
    fields = {
      "gen_ai.operation.name": "invoke_agent",
      "orca.activity.id": id,
      "orca.scope": scopeTag,
      "orca.executor": executor(activity.executor),
      "orca.task.observation": observation(activity.task),
      ...(inputKind(activity.inputKind)
        ? { "orca.input.kind": inputKind(activity.inputKind)! }
        : {}),
      ...(activity.launched === 1 ? { "orca.launch.observed": "true" } : {}),
      "orca.outcome": outcome,
      status,
      final_status,
      ...(!ok ? { "error.type": "orca." + outcome } : {}),
    };
  }

  const traces = encodeTrace(
    {
      traceId,
      spanId,
      parentSpanId,
      start: startNs,
      end: endNs,
      fields,
      statusCode: ok ? 1 : 2,
    },
    c,
  );
  const duration = Number(endNs - startNs) / 1e9;
  const bounds = [1, 5, 10, 30, 60, 120, 300, 600, 1800, 3600, 7200];
  const index = bounds.filter((b) => duration > b).length;
  const point = field(
    1,
    ...attrs(9, {
      "orca.scope": scopeTag,
      final_status,
      status: ok ? "completed" : "error",
    }),
    fixed(2, startNs),
    fixed(3, endNs),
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
export async function send(signal: Signal, body: Buffer, c: Config) {
  try {
    const headers = new Headers(c.headers);
    headers.set("content-type", "application/x-protobuf");
    const res = await fetch(url(c, signal), {
      method: "POST",
      redirect: "error",
      headers,
      body: new Uint8Array(body),
      signal: AbortSignal.timeout(
        Math.min(5000, Math.max(100, Math.floor(c.timeoutMs ?? 2500))),
      ),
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

export async function drainQueue(
  store: Store,
  current: () => Config | undefined,
  options: {
    limit?: number;
    shouldStop?: () => boolean;
    onPrune?: () => void;
    onDelivery?: (
      job: Job,
      result: Delivery | { kind: "legacy_limit" },
      delay: number | undefined,
    ) => void;
  } = {},
) {
  const limit = options.limit ?? 32;
  const stats = { attempted: 0, accepted: 0, retried: 0, dropped: 0 };
  for (let i = 0; i < limit && !options.shouldStop?.(); i++) {
    const c = current();
    if (!c) return stats;
    options.onPrune?.();
    const job = store.claim();
    if (!job) return stats;
    // Older workers could retry indefinitely. Retire only the leased row.
    if (job.tries > maxRetries) {
      const delay = store.finish(job, false);
      options.onDelivery?.(job, { kind: "legacy_limit" }, delay);
      stats.dropped++;
      continue;
    }
    stats.attempted++;
    let result: Delivery;
    try {
      result = await send(job.signal, encode(job, c)[job.signal], c);
    } catch {
      result = { kind: "encoding" } as const;
    }
    const terminal =
      result.kind === "accepted" ||
      result.kind === "warning" ||
      result.kind === "rejected";
    const delay = store.finish(job, terminal);
    options.onDelivery?.(job, result, delay);
    if (result.kind === "accepted" || result.kind === "warning")
      stats.accepted++;
    else if (delay === 0) stats.dropped++;
    else if (delay && delay > 0) stats.retried++;
  }
  return stats;
}
