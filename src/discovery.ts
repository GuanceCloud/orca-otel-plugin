import { hash } from "./activity.ts";
import { identifier, executor } from "./source.ts";
import { query, type Row } from "./launcher.ts";
import type { Store, CoordinatorOutcome, SettlementSource } from "./store.ts";

export const validDispatch = (id: unknown): id is string =>
  typeof id === "string" && /^ctx_[a-f0-9]{12}$/.test(id);
export const validRun = (id: unknown): id is string =>
  typeof id === "string" && /^run_[a-f0-9]{12}$/.test(id);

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
    !["completed", "failed", "cancelled", "canceled"].includes(
      row.dispatchStatus,
    ) ||
    !["succeeded", "failed", "stopped", "abandoned"].includes(
      row.workerState,
    ) ||
    row.coordinatedFrom !== null ||
    row.server != null ||
    (row.hostScope != null &&
      (row.hostScope.kind !== "local" || row.hostScope.hostId !== "local")) ||
    !["released", "retained", "reclaimable"].includes(row.terminalState) ||
    row.resource?.ownerDispatchId !== row.dispatchId ||
    (row.resource.ownershipState != null &&
      row.resource.ownershipState !== p?.resource?.state) ||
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

function parseInstant(value: unknown) {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 && value <= 18446744073709
      ? value
      : undefined;
  }
  if (typeof value !== "string") return undefined;
  let ms = NaN;
  if (/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d{1,6})?$/.test(value)) {
    ms = Date.parse(value.replace(" ", "T") + "Z");
  } else if (/(?:Z|[+-]\d\d:\d\d)$/.test(value)) {
    ms = Date.parse(value);
  }
  return Number.isSafeInteger(ms) && ms > 0 && ms <= 18446744073709
    ? ms
    : undefined;
}

type Candidate = NonNullable<ReturnType<typeof localSettlement>>;
type Read = (...args: string[]) => Promise<Row>;
function cursor(value: unknown) {
  if (value == null) return;
  if (typeof value !== "string" || !/^[^-\s\0][^\0\r\n]{0,2047}$/.test(value))
    throw Error();
  return value;
}
const limit = 50;
async function page(read: Read, run?: string, after?: string) {
  const data = await read(
    "worker-list",
    "--limit",
    String(limit),
    ...(run ? ["--run", run] : []),
    ...(after ? ["--cursor", after] : []),
  );
  const { workers, scope, page, partialHostErrors } = data;
  if (
    !Array.isArray(workers) ||
    workers.length > limit ||
    typeof page?.hasMore !== "boolean" ||
    (partialHostErrors != null &&
      (!Array.isArray(partialHostErrors) || partialHostErrors.length)) ||
    (run
      ? scope?.source !== "flag" || scope.run !== run
      : scope?.source !== "all" && scope?.source !== "bound") ||
    (scope.source === "all" ? scope.run != null : !validRun(scope.run)) ||
    (scope.run && workers.some((row) => row?.runId !== scope.run))
  )
    throw Error();
  const next = cursor(page.nextCursor);
  if (page.hasMore !== !!next || (next && (!workers.length || next === after)))
    throw Error();
  return { workers, next, bound: scope.source === "bound" };
}

// An inferred terminal binding narrows worker-list. Never treat that page as
// complete or adopt its caller. Enumerate IDs and use explicit read scopes.
async function* history(read: Read, bound: boolean, after?: string) {
  async function* pages(run?: string, next?: string) {
    const seen = new Set<string>();
    do {
      if (next) seen.add(next);
      const result = await page(read, run, next);
      if (result.bound || (result.next && seen.has(result.next))) throw Error();
      yield result.workers;
      next = result.next;
    } while (next);
  }
  if (!bound) {
    if (after) yield* pages(undefined, after);
    return;
  }
  let next: string | undefined;
  const seen = new Set<string>();
  do {
    const data: Row = await read(
      "run-list",
      "--limit",
      String(limit),
      ...(next ? ["--cursor", next] : []),
    );
    if (!Array.isArray(data.runs) || data.runs.length > limit) throw Error();
    next = cursor(data.nextCursor);
    if (next) {
      if (!data.runs.length || seen.has(next)) throw Error();
      seen.add(next);
    }
    const ids = data.runs
      .filter((run: Row) => !run?.legacy)
      .map((run: Row) => run?.id);
    if (!ids.every(validRun)) throw Error();
    if (!ids.length) yield [];
    for (const id of ids) yield* pages(id);
  } while (next);
}

function resultFor(
  state: string,
  reason: unknown,
):
  | {
      outcome: CoordinatorOutcome;
      settlementSource: SettlementSource;
      errorKind?: string;
    }
  | undefined {
  if (state === "succeeded")
    return reason == null
      ? { outcome: "success", settlementSource: "worker_done" }
      : undefined;
  if (reason === "stopped" || (state === "stopped" && reason == null))
    return {
      outcome: "cancellation",
      settlementSource: "worker_stop",
      errorKind: "stopped",
    };
  if (reason === "abandoned" || (state === "abandoned" && reason == null))
    return {
      outcome: "cancellation",
      settlementSource: "worker_abandon",
      errorKind: "abandoned",
    };
  if (state === "failed" && reason === "exited")
    return {
      outcome: "failure",
      settlementSource: "escalation",
      errorKind: "exited",
    };
  if (state === "failed" && reason == null)
    return {
      outcome: "failure",
      settlementSource: "worker_done",
      errorKind: "failure",
    };
}

async function verify(store: Store, read: Read, row: Candidate, since: number) {
  const { runId, taskId, dispatchId, workerState, dispatchStatus } = row;
  const d = (await read("dispatch-show", "--task", taskId)).dispatch;
  if (
    d?.id !== dispatchId ||
    d.run_id !== runId ||
    d.task_id !== taskId ||
    d.status !== dispatchStatus ||
    d.depth !== 1 ||
    d.creator_dispatch_id != null
  )
    return false;
  if (d.host_scope != null) {
    const scope =
      typeof d.host_scope === "string"
        ? JSON.parse(d.host_scope)
        : d.host_scope;
    if (scope?.kind !== "local" || scope.hostId !== "local") return false;
  }
  const session = d.creator_orca_session_id,
    handle = d.creator_handle;
  if (
    session != null
      ? !identifier(session)
      : !identifier(handle) || !identifier(d.creator_pane_key)
  )
    return false;
  if (
    session &&
    handle?.startsWith("orca_session_id:") &&
    handle !== "orca_session_id:" + session
  )
    return false;
  const dispatchedAt = parseInstant(d.dispatched_at),
    settledAt = parseInstant(d.completed_at);
  if (
    !dispatchedAt ||
    !settledAt ||
    settledAt <= dispatchedAt ||
    settledAt > Date.now()
  )
    return false;
  const dispatchHash = hash("orca.dispatch.v1", dispatchId);
  const overlap =
    typeof d.completed_at === "string" && !d.completed_at.includes(".")
      ? 999
      : 0;
  if (
    settledAt < Date.now() - 7 * 86400000 ||
    (settledAt + overlap < since && !store.hasBoundDispatch(dispatchHash).ok)
  )
    return true;
  const status = dispatchStatus === "completed" ? "completed" : "failed";
  const list = await read(
    "task-list",
    "--run",
    runId,
    "--status",
    status,
    "--brief",
  );
  if (list.runId !== runId || list.legacyReadOnly || !Array.isArray(list.tasks))
    return false;
  const tasks = list.tasks.filter((t: Row) => t?.id === taskId);
  const task = tasks[0];
  if (
    tasks.length !== 1 ||
    task.run_id !== runId ||
    task.status !== status ||
    (task.dispatch_id != null && task.dispatch_id !== dispatchId)
  )
    return false;
  const startedAt = parseInstant(task.created_at),
    endedAt = parseInstant(task.completed_at);
  if (
    !startedAt ||
    !endedAt ||
    startedAt > dispatchedAt ||
    endedAt <= startedAt ||
    endedAt > Date.now()
  )
    return false;
  const shown = await read("worker-show", "--dispatch", dispatchId);
  const s = shown.dispatch,
    w = shown.worker;
  if (
    shown.server != null ||
    shown.coordinatedFrom !== null ||
    s?.id !== dispatchId ||
    s.runId !== runId ||
    s.taskId !== taskId ||
    (s.task_id != null && s.task_id !== taskId) ||
    s.depth !== 1 ||
    s.creatorDispatchId != null ||
    s.hostScope?.kind !== "local" ||
    s.hostScope.hostId !== "local" ||
    s.status !== dispatchStatus ||
    parseInstant(s.dispatchedAt) !== dispatchedAt ||
    parseInstant(s.completedAt) !== settledAt ||
    w?.dispatchId !== dispatchId ||
    w.state !== workerState ||
    w.startOptions?.on != null ||
    (w.runId != null && w.runId !== runId) ||
    (w.taskId != null && w.taskId !== taskId) ||
    shown.handedOnTo != null ||
    (shown.terminalResource != null &&
      shown.terminalResource.ownerDispatchId !== dispatchId) ||
    (shown.projection != null &&
      (shown.projection.id !== dispatchId ||
        shown.projection.taskId !== taskId ||
        shown.projection.runId !== runId ||
        shown.projection.host?.kind !== "local" ||
        shown.projection.host.id !== "local"))
  )
    return false;
  const result = resultFor(workerState, s.terminationReason);
  if (!result) return false;
  const callerHash = hash("orca.caller.v1", session ?? handle),
    runHash = hash("orca.run.v1", runId),
    taskHash = hash("orca.task.v1", taskId);
  const binding = store.bindTask({
    opHash: hash("orca.native.task.v1", runHash, taskHash),
    callerHash,
    runHash,
    taskHash,
    dispatchHash,
    startedAt,
    dispatchedAt,
    executor:
      w.startOptions?.launch?.effective?.agent == null
        ? undefined
        : executor(w.startOptions.launch.effective.agent),
  });
  if (!binding) return false;
  const { opHash, native } = binding;
  if (
    native &&
    !store.endOperation({
      opHash,
      callerHash,
      outcome: result.outcome,
      endedAt,
      allowPending: true,
      task: { runHash, taskHash },
    }).ok
  )
    return false;
  return store.settleDispatch({
    opHash,
    runHash,
    taskHash,
    dispatchHash,
    settledAt,
    ...result,
  }).ok;
}

export function discovery(
  store: Store,
  active: () => boolean,
  report: (message: string, level?: "INFO") => void,
  lookup = query,
) {
  const controller = new AbortController();
  const { signal } = controller;
  let since: number | undefined;
  const read: Read = async (...args) => {
    if (signal.aborted || !active()) throw Error();
    const data = await lookup(signal, args);
    if (signal.aborted || !active()) throw Error();
    return data;
  };
  let older: ReturnType<typeof history> | undefined, mode: boolean | undefined;
  async function scan() {
    since ??= store.activateObserver(hash("orca.desktop.v1"));
    const head = await page(read);
    if (mode !== head.bound) {
      mode = head.bound;
      older = undefined;
      report(
        mode
          ? "Worker discovery: explicit local Runs"
          : "Worker discovery: local inventory ready",
        "INFO",
      );
    }
    const rows = head.bound ? [] : [...head.workers];
    older ??= history(read, head.bound, head.next);
    try {
      const extra = await older.next();
      if (extra.done) older = undefined;
      else rows.push(...extra.value);
    } catch {
      older = undefined;
      report("Worker history unavailable");
    }
    if (signal.aborted || !active()) return;
    const candidates = new Map<string, Candidate | undefined>();
    for (const raw of rows) {
      if (!validDispatch(raw?.dispatchId)) continue;
      const row = localSettlement(raw);
      const prior = candidates.get(raw.dispatchId);
      if (
        candidates.has(raw.dispatchId) &&
        (!prior ||
          !row ||
          prior.runId !== row.runId ||
          prior.taskId !== row.taskId ||
          prior.workerState !== row.workerState ||
          prior.dispatchStatus !== row.dispatchStatus)
      )
        candidates.set(raw.dispatchId, undefined);
      else candidates.set(raw.dispatchId, row);
    }
    const queue = [];
    for (const row of candidates.values()) {
      if (!row) continue;
      const key = hash("orca.desktop.observation.v1", row.dispatchId);
      const touched = store.observationPriority(key, key, Date.now());
      if (touched != null) queue.push({ row, key, touched });
    }
    for (const { row, key } of queue
      .sort((a, b) => a.touched - b.touched)
      .slice(0, 8)) {
      if (signal.aborted || !active()) return;
      const finish = store.claimObservation(key);
      if (!finish) continue;
      let done = false;
      try {
        done = await verify(store, read, row, since);
      } catch {
        if (!signal.aborted) report("Worker verification unavailable");
      } finally {
        finish(done);
      }
    }
  }
  let pending: Promise<void> | undefined;
  function tick() {
    if (!pending && !signal.aborted && active())
      pending = scan()
        .catch(() => {
          if (!signal.aborted) report("Worker inventory unavailable");
        })
        .finally(() => {
          pending = undefined;
        });
    return pending;
  }
  return {
    tick,
    async stop() {
      controller.abort();
      await pending;
    },
  };
}
