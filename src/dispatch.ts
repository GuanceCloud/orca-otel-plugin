import { hash, type Outcome, type Interval } from "./activity.ts";

export type Workers = {
  runId?: string;
  cli?: string;
  // Supplied out of band by a trusted initiator, never from CLI text.
  contexts?: {
    runId: string;
    taskId: string;
    dispatchId: string;
    traceparent: string;
  }[];
};
export type Row = Record<string, any>;
export type Dispatch = Interval & {
  worker: {
    traceId: string;
    spanId: string;
    parentSpanId?: string;
    fields: Record<string, string>;
    input?: string;
    output?: string;
  };
};
export const validDispatch = (id: unknown): id is string =>
  typeof id === "string" && /^ctx_[a-f0-9]{12}$/.test(id);
export const key = (id: string) => hash("orca.dispatch.v1", id);
export const validRun = (id: unknown): id is string =>
  typeof id === "string" && /^run_[a-f0-9]{12}$/.test(id);
export function validWorkers(w: Workers) {
  return (
    !!w &&
    typeof w === "object" &&
    !Array.isArray(w) &&
    (w.runId === undefined || validRun(w.runId)) &&
    (w.cli === undefined ||
      (typeof w.cli === "string" &&
        w.cli.length <= 4096 &&
        !/[\x00-\x1f]/.test(w.cli) &&
        /^\/(?:[^/\0\r\n]+\/)*(orca-ide|orca)$/.test(w.cli) &&
        !w.cli.split("/").some((v) => v === ".." || v === "."))) &&
    Object.keys(w).every((k) => ["runId", "cli", "contexts"].includes(k))
  );
}

export function identity(d: Row, w: Workers) {
  const spanId = key(d.id).slice(32, 48);
  const root = { traceId: key(d.id).slice(0, 32), spanId };
  if (!Array.isArray(w.contexts)) return root;
  const candidates = w.contexts.filter((x) => x?.dispatchId === d.id);
  const c = candidates[0];
  if (
    candidates.length !== 1 ||
    c.runId !== d.runId ||
    c.taskId !== d.taskId ||
    typeof c.traceparent !== "string"
  )
    return root;
  const m = /^00-([0-9a-f]{32})-([0-9a-f]{16})-0[01]$/.exec(c.traceparent);
  if (!m || /^0+$/.test(m[1]) || /^0+$/.test(m[2]) || m[2] === spanId)
    return root;
  return { traceId: m[1], spanId, parentSpanId: m[2] };
}

function parse(value: unknown): Row | undefined {
  if (typeof value !== "string") return;
  try {
    const x = JSON.parse(value);
    if (x && typeof x === "object" && !Array.isArray(x)) return x;
  } catch {}
}

function redact(text: unknown, secrets: string[]) {
  if (typeof text !== "string" || !text.trim()) return;
  if (text.length > 262144) return;
  if (/-----BEGIN [^-]*PRIVATE KEY-----/i.test(text)) return "[redacted]";
  const clean = text
    .trim()
    .replace(
      /(?:authorization|cookie|password|passwd|api[ _-]?key|secret|token|credential|signature)["']?\s*[:=][^\r\n]*/gi,
      "[redacted]",
    )
    .replace(
      /--(?:password|api[-_]?key|[\w-]{0,64}token|secret)\s+[^\r\n]*/gi,
      "[redacted]",
    )
    .replace(
      /(?:bearer|basic)\s+\S+|(?:sk[-_]|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|AKIA)[\w-]+|\b[\w-]{24,512}\.[\w-]{1,2048}\.[\w-]+|https?:\/\/\S+|[\w.+-]{1,128}@[\w.-]{1,256}\.[a-z]+/gi,
      "[redacted]",
    )
    .replace(
      /\b(?:ctx|run|task|msg)_[\da-f]+|orca_session_id:[\w-]+/gi,
      "[redacted]",
    );
  // Match literals in one pass so short values cannot alter a secret pattern
  // or expand the replacement markers produced for other header values.
  const literals = [...new Set(secrets)]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  const masked = literals.length
    ? clean.replace(
        new RegExp(
          literals
            .map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
            .join("|"),
          "g",
        ),
        "[redacted]",
      )
    : clean;
  return Array.from(masked).slice(0, 4096).join("");
}

// Orca compares exact pane keys or the stable UUID leaf after a tab move.
// Legacy assignments without a pane require an exact handle.
function senderMatches(d: Row, m: Row) {
  if (typeof m.from_handle !== "string" || !m.from_handle.trim()) return false;
  const assigned = d.assigneePaneKey,
    sender = m.sender_pane_key;
  if (assigned == null) return m.from_handle === d.assigneeHandle;
  if (
    typeof assigned !== "string" ||
    !assigned.trim() ||
    typeof sender !== "string"
  )
    return false;
  const leaf =
    /^[^:]+:([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/;
  const stable = leaf.exec(assigned)?.[1];
  return assigned === sender || (!!stable && stable === leaf.exec(sender)?.[1]);
}

export function content(
  d: Row,
  tasks: Row[],
  messages: Row[],
  secrets: string[],
) {
  const matches = tasks.filter((t) => t?.id === d.taskId);
  const task = matches[0];
  if (matches.length !== 1 || task.run_id !== d.runId) return {};
  const input = redact(task.spec, secrets);
  const r = parse(task.result);
  if (
    (d.status !== "completed" && d.status !== "failed") ||
    r?.provenance !== "worker_report" ||
    typeof r.messageId !== "string" ||
    !r.messageId ||
    task.status !== d.status ||
    r.outcome !== (d.status === "completed" ? "succeeded" : "failed")
  )
    return { input };
  const rows = messages.filter(
    (m) =>
      m?.id === r.messageId ||
      (m?.type === "worker_done" && parse(m.payload)?.dispatchId === d.id),
  );
  const m = rows[0],
    p = parse(m?.payload);
  if (
    rows.length !== 1 ||
    m.id !== r.messageId ||
    m.run_id !== d.runId ||
    m.type !== "worker_done" ||
    typeof d.assigneeHandle !== "string" ||
    !d.assigneeHandle.trim() ||
    !senderMatches(d, m) ||
    r.reportedBy !== m.from_handle ||
    p?.dispatchId !== d.id ||
    p?.taskId !== task.id ||
    p?.outcome !== r.outcome ||
    r.body !== m.body
  )
    return { input };
  return { input, output: redact(r.body, secrets) };
}

export function terminal(status: unknown): Outcome | undefined {
  if (status === "completed") return "success";
  if (status === "failed") return "failure";
  if (status === "cancelled" || status === "canceled") return "cancellation";
}
// worker-show can settle a transition or contact a federated server. A
// projection without a resource can default to "local" even for a remote
// assignment, so require matching local custody before querying any details.
export function localSettlement(row: Row) {
  const p = row?.projection;
  if (
    !validRun(row?.runId) ||
    !validDispatch(row.dispatchId) ||
    typeof row.taskId !== "string" ||
    !/^task_[a-f0-9]{12}$/.test(row.taskId) ||
    !terminal(row.dispatchStatus) ||
    !["succeeded", "failed", "stopped", "abandoned"].includes(
      row.workerState,
    ) ||
    row.coordinatedFrom !== null ||
    row.server != null ||
    (row.hostScope != null && row.hostScope.kind !== "local") ||
    !["released", "retained", "reclaimable"].includes(row.terminalState) ||
    row.resource?.ownerDispatchId !== row.dispatchId ||
    p?.role !== "worker" ||
    p.id !== row.dispatchId ||
    p.dispatchId !== row.dispatchId ||
    p.runId !== row.runId ||
    p.taskId !== row.taskId ||
    p.host?.kind !== "local" ||
    p.host.id !== "local" ||
    !["owned", "released", "user_owned"].includes(p.resource?.state) ||
    p.stage?.worker !== row.workerState ||
    p.stage.dispatch !== row.dispatchStatus ||
    !["done", "unknown"].includes(p.stage.activity) ||
    !["succeeded", "failed", "stopped"].includes(p.outcome) ||
    (row.dispatchStatus === "completed") !==
      (row.workerState === "succeeded") ||
    (row.dispatchStatus === "completed") !== (p.outcome === "succeeded")
  )
    return;
  return {
    runId: row.runId,
    taskId: row.taskId,
    dispatchId: row.dispatchId,
    dispatchStatus: row.dispatchStatus,
    workerState: row.workerState,
  };
}

export function verified(show: Row, id: string, run: string) {
  const d = show?.dispatch;
  if (
    !validDispatch(id) ||
    show.server != null ||
    show.coordinatedFrom !== null ||
    show.worker?.startOptions?.on != null ||
    d?.id !== id ||
    d.runId !== run ||
    d.hostScope?.kind !== "local" ||
    typeof d.taskId !== "string" ||
    !/^task_[a-f0-9]{12}$/.test(d.taskId) ||
    (d.task_id != null && d.task_id !== d.taskId) ||
    show.worker?.dispatchId !== id
  )
    return;
  return d as Row;
}

// Orca mixes SQLite CURRENT_TIMESTAMP (UTC) and ISO timestamps.
function instant(value: unknown) {
  if (typeof value !== "string") return NaN;
  if (/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value))
    return Date.parse(value.replace(" ", "T") + "Z");
  return /(?:Z|[+-]\d\d:\d\d)$/.test(value) ? Date.parse(value) : NaN;
}

export function normalize(
  show: Row,
  row: Row,
  w: Workers,
): Dispatch | undefined {
  if (!validRun(row.runId)) return;
  const d = verified(show, row.dispatchId, row.runId);
  if (
    !d ||
    row.runId !== d.runId ||
    row.taskId !== d.taskId ||
    row.workerState !== show.worker.state ||
    row.dispatchStatus !== d.status
  )
    return;
  const outcome = terminal(d.status);
  const start = instant(d.dispatchedAt),
    end = instant(d.completedAt);
  if (
    !outcome ||
    end > Date.now() + 60000 ||
    typeof d.dispatchedAt !== "string" ||
    typeof d.completedAt !== "string" ||
    !(start > 0 && end > start && end <= 18446744073709)
  )
    return;
  const agent = show.worker.startOptions?.launch?.effective?.agent;
  const fields: Record<string, string> = {
    "orca.scope": "worker_dispatch",
    "orca.dispatch.id": key(d.id),
    "orca.task.id": hash("orca.task.v1", d.taskId),
    "orca.run.id": hash("orca.run.v1", d.runId),
    "orca.worker.agent":
      typeof agent === "string" && /^[a-z][a-z0-9_-]{0,31}$/.test(agent)
        ? agent
        : "unknown",
  };
  if (validDispatch(d.followUpOf) && d.followUpOf !== d.id)
    fields["orca.follow_up_of"] = key(d.followUpOf);
  if (validDispatch(d.retryOfDispatchId) && d.retryOfDispatchId !== d.id)
    fields["orca.retry_of_dispatch_id"] = key(d.retryOfDispatchId);
  return {
    pane: key(d.id),
    start,
    end,
    outcome,
    worker: { ...identity(d, w), fields },
  };
}
