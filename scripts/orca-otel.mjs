#!/usr/bin/env node
import { setTimeout as delay } from "node:timers/promises";
import { once } from "node:events";
import { fork, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { cliInvocation, resolveCLI } from "./cli.mjs";

const dir = dirname(fileURLToPath(import.meta.url));
const srcDir = ["./src", "../src", "../plugin/src"]
  .map((rel) => resolve(dir, rel))
  .find((candidate) => existsSync(join(candidate, "store.ts")));
if (!srcDir) {
  console.error("Orca Telemetry runtime modules are unavailable.");
  process.exit(1);
}

const [
  { hash },
  { queueScope, readConfig, root },
  { drainQueue },
  { identifier, executor },
  { Store },
] = await Promise.all([
  import(pathToFileURL(join(srcDir, "activity.ts")).href),
  import(pathToFileURL(join(srcDir, "config.ts")).href),
  import(pathToFileURL(join(srcDir, "export.ts")).href),
  import(pathToFileURL(join(srcDir, "source.ts")).href),
  import(pathToFileURL(join(srcDir, "store.ts")).href),
]);

const hashOp = (id) => hash("orca.coord.op.v1", id);
const hashRun = (id) => hash("orca.run.v1", id);
const hashTask = (id) => hash("orca.task.v1", id);
const hashDispatch = (id) => hash("orca.dispatch.v1", id);
const session = process.env.ORCA_AGENT_SESSION_ID?.trim();
const terminal = process.env.ORCA_TERMINAL_HANDLE?.trim();
const callerHash = () =>
  hash("orca.caller.v1", session || terminal || "anonymous");

function consistentId(...values) {
  const present = values.filter((value) => value != null);
  if (present.every((value) => identifier(value) && value === present[0]))
    return present[0];
  throw Error("Conflicting correlation IDs");
}

function correlation(r) {
  const d = r.dispatch;
  return {
    runId: consistentId(
      r.runId,
      r.run_id,
      r.run?.id,
      d?.runId,
      d?.run_id,
      r.task?.runId,
      r.task?.run_id,
    ),
    taskId: consistentId(
      r.taskId,
      r.task_id,
      r.task?.id,
      d?.taskId,
      d?.task_id,
    ),
    dispatchId: consistentId(
      r.dispatchId,
      r.dispatch_id,
      d?.id,
      d?.dispatchId,
      r.worker?.dispatchId,
    ),
  };
}

// Only a matched worker's effective launch identifies its executor.
// Missing evidence leaves earlier observations intact.
function workerExecutor(r, dispatchId) {
  const worker = r.worker;
  if (!identifier(dispatchId) || worker?.dispatchId !== dispatchId) return;
  const { runId, taskId } = correlation(r);
  if (!runId || !taskId) return;
  if (
    (worker.runId != null && worker.runId !== runId) ||
    (worker.taskId != null && worker.taskId !== taskId)
  )
    return "unknown";
  const agent = worker.startOptions?.launch?.effective?.agent;
  return agent == null ? undefined : executor(agent);
}

function parseTimestamp(raw, label) {
  if (raw === undefined) return undefined;
  if (!/^\d{1,14}$/.test(raw)) throw Error(`Invalid ${label} timestamp`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0 || n > 18446744073709)
    throw Error(`Invalid ${label} timestamp`);
  return n;
}

function tryJson(text) {
  if (typeof text !== "string" || !text.trim()) return;
  try {
    return JSON.parse(text);
  } catch {
    return;
  }
}

function parseInstant(value) {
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

function normalizeOutcome(raw, sourceOverride) {
  if (raw === "succeeded" || raw === "success")
    return {
      outcome: "success",
      settlementSource: sourceOverride ?? "worker_done",
    };
  if (raw === "failed" || raw === "failure")
    return {
      outcome: "failure",
      settlementSource: sourceOverride ?? "worker_done",
      errorKind: "failure",
    };
  if (raw === "cancelled" || raw === "canceled" || raw === "cancellation")
    return {
      outcome: "cancellation",
      settlementSource: sourceOverride ?? "termination",
      errorKind: "cancelled",
    };
  if (raw === "stopped")
    return {
      outcome: "cancellation",
      settlementSource: sourceOverride ?? "worker_stop",
      errorKind: "stopped",
    };
  if (raw === "abandoned")
    return {
      outcome: "cancellation",
      settlementSource: sourceOverride ?? "worker_abandon",
      errorKind: "abandoned",
    };
  if (raw === "exited")
    return {
      outcome: "failure",
      settlementSource: sourceOverride ?? "escalation",
      errorKind: raw,
    };
}

function classifyShowRecord(r) {
  const d =
    r?.dispatch && typeof r.dispatch === "object" ? r.dispatch : undefined;
  const conciseState = consistentId(r?.state, r?.worker?.state);
  if (
    conciseState === "unknown" ||
    conciseState === "outcome_unknown" ||
    conciseState === "unverifiable" ||
    conciseState === "active" ||
    conciseState === "running" ||
    conciseState === "pending" ||
    conciseState === "dispatched" ||
    conciseState === "queued"
  )
    return undefined;
  if (!d || typeof d.status !== "string") return undefined;

  const stopReason = consistentId(
    d.terminationReason,
    d.stopReason,
    d.stop_reason,
    r?.stopReason,
    r?.stop_reason,
    r?.worker?.stopReason,
  );
  if (stopReason === "lost" || conciseState === "lost") return;
  if (
    stopReason &&
    !["stopped", "abandoned", "exited", "cancelled", "canceled"].includes(
      stopReason,
    )
  )
    return;
  if (stopReason && ["succeeded", "completed"].includes(conciseState)) return;
  const taskResultRaw = r?.task?.result ?? d.result;
  const taskResult =
    typeof taskResultRaw === "string"
      ? tryJson(taskResultRaw)
      : taskResultRaw && typeof taskResultRaw === "object"
        ? taskResultRaw
        : undefined;

  if (d.status === "completed") {
    if (stopReason) return undefined;
    if (
      conciseState !== undefined &&
      conciseState !== "completed" &&
      conciseState !== "succeeded"
    )
      return undefined;
    if (
      taskResult?.provenance != null &&
      (taskResult.provenance !== "worker_report" ||
        taskResult.outcome !== "succeeded")
    )
      return undefined;
    return { outcome: "success", settlementSource: "worker_done" };
  }

  if (d.status === "failed") {
    if (stopReason === "exited" || conciseState === "exited") {
      return {
        outcome: "failure",
        settlementSource: "escalation",
        errorKind: "exited",
      };
    }
    if (stopReason === "stopped" || conciseState === "stopped") {
      return {
        outcome: "cancellation",
        settlementSource: "worker_stop",
        errorKind: "stopped",
      };
    }
    if (stopReason === "abandoned" || conciseState === "abandoned") {
      return {
        outcome: "cancellation",
        settlementSource: "worker_abandon",
        errorKind: "abandoned",
      };
    }
    if (conciseState !== undefined && conciseState !== "failed")
      return undefined;
    if (taskResult) {
      if (
        taskResult.provenance === "worker_report" &&
        taskResult.outcome === "failed"
      ) {
        return {
          outcome: "failure",
          settlementSource: "worker_done",
          errorKind: "failure",
        };
      }
      return {
        outcome: "failure",
        settlementSource: "escalation",
        errorKind: "failure",
      };
    }
    return {
      outcome: "failure",
      settlementSource: "worker_done",
      errorKind: "failure",
    };
  }

  if (d.status === "cancelled" || d.status === "canceled") {
    if (stopReason === "abandoned" || conciseState === "abandoned") {
      return {
        outcome: "cancellation",
        settlementSource: "worker_abandon",
        errorKind: "abandoned",
      };
    }
    if (stopReason === "stopped" || conciseState === "stopped") {
      return {
        outcome: "cancellation",
        settlementSource: "worker_stop",
        errorKind: "stopped",
      };
    }
    if (
      conciseState !== undefined &&
      conciseState !== "cancelled" &&
      conciseState !== "canceled"
    )
      return undefined;
    return {
      outcome: "cancellation",
      settlementSource: "termination",
      errorKind: "cancelled",
    };
  }

  return undefined;
}

function openStore() {
  const config = readConfig();
  if (!config) return;
  mkdirSync(root(), { recursive: true, mode: 0o700 });
  const store = new Store(join(root(), "activity.sqlite"), queueScope(config));
  return { config, store };
}

async function flushStore(store) {
  try {
    const stats = await drainQueue(
      store,
      () => {
        const current = readConfig();
        return current && store.matchesScope(queueScope(current))
          ? current
          : undefined;
      },
      { limit: 64 },
    );
    if (stats.retried > 0 || stats.dropped > 0) {
      console.error(
        `[orca-otel] WARN telemetry queued for retry (retried=${stats.retried} dropped=${stats.dropped})`,
      );
    }
    return stats;
  } catch {
    console.error("[orca-otel] WARN telemetry delivery failed");
    return { attempted: 0, accepted: 0, retried: 0, dropped: 0 };
  }
}

function runOrca(args, { lookup = false, capture = true } = {}) {
  const cli = resolveCLI();
  const [command, argv, options] = cliInvocation(cli, [
    "orchestration",
    ...args,
  ]);
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, argv, {
      ...options,
      stdio: [
        lookup ? "ignore" : "inherit",
        capture ? "pipe" : "inherit",
        lookup ? "ignore" : "inherit",
      ],
      detached: lookup && process.platform !== "win32",
    });
    let bytes = 0,
      expired = false;
    const abort = () => {
      expired = true;
      child.stdout?.destroy();
      try {
        if (process.platform !== "win32" && child.pid)
          process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        /* Already exited. */
      }
    };
    const timer = lookup ? setTimeout(abort, 10000) : undefined;
    const chunks = [];
    child.stdout?.on("data", (chunk) => {
      if (!lookup) process.stdout.write(chunk);
      if (lookup && (bytes += chunk.length) > 4 * 1024 * 1024) return abort();
      chunks.push(chunk);
    });
    child.on("error", rejectRun);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolveRun({
        code: expired ? 1 : (code ?? (signal ? 1 : 0)),
        stdout: Buffer.concat(chunks).toString("utf8"),
      });
    });
  });
}

const orcaValueFlags = new Set([
  "--pairing-code",
  "--environment",
  "--task",
  "--spec",
  "--spec-file",
  "--task-title",
  "--deps",
  "--parent",
  "--on",
  "--worktree",
  "--name",
  "--repo",
  "--base-branch",
  "--display-name",
  "--comment",
  "--setup",
  "--agent",
  "--model",
  "--effort",
  "--terminal",
  "--retry-of",
  "--timeout-ms",
  "--run",
  "--from",
  "--item",
  "--for",
  "--ack",
  "--types",
  "--dispatch",
]);

function splitWrapperArgs(args, allowed) {
  const wrapper = {};
  const forwarded = [];
  const scopeFlags = [];
  let dispatchArg;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      forwarded.push(...args.slice(i));
      break;
    }
    let matched = false;
    for (const key of allowed) {
      if (arg === key) {
        if (i + 1 >= args.length) throw Error(`Missing value for ${key}`);
        wrapper[key] = args[++i];
        matched = true;
        break;
      }
      if (arg.startsWith(key + "=")) {
        wrapper[key] = arg.slice(key.length + 1);
        matched = true;
        break;
      }
    }
    if (matched) continue;
    if (arg === "--json") json = true;
    forwarded.push(arg);
    if (
      orcaValueFlags.has(arg) &&
      i + 1 < args.length &&
      args[i + 1] !== "--"
    ) {
      const value = args[++i];
      forwarded.push(value);
      if (arg === "--environment" || arg === "--pairing-code")
        scopeFlags.push(arg, value);
      if (arg === "--dispatch") dispatchArg = value;
    } else if (
      arg.startsWith("--environment=") ||
      arg.startsWith("--pairing-code=")
    ) {
      scopeFlags.push(arg);
    } else if (arg.startsWith("--dispatch=")) {
      dispatchArg = arg.slice("--dispatch=".length);
    }
  }

  return { wrapper, forwarded, scopeFlags, dispatchArg, json };
}

function outputJsonOrText(wantJson, payload, text) {
  if (wantJson) console.log(JSON.stringify(payload));
  else console.log(text);
}

async function handleOpStart(args) {
  const { values } = parseArgs({
    args,
    options: {
      at: { type: "string" },
      json: { type: "boolean" },
    },
  });
  const startedAt = parseTimestamp(values.at, "--at") ?? Date.now();
  const opened = openStore();
  if (!opened) {
    return outputJsonOrText(
      values.json,
      { ok: true, telemetry: "disabled" },
      "Telemetry disabled",
    );
  }
  const { store } = opened;
  try {
    const opId = "op_" + randomBytes(16).toString("hex");
    const res = store.startOperation({
      opHash: hashOp(opId),
      callerHash: callerHash(),
      startedAt,
      implicit: Boolean(session || terminal),
    });
    if (!res.ok) {
      console.error(`Failed to start coordinator operation: ${res.reason}`);
      process.exitCode = 1;
      return;
    }
    await flushStore(store);
    outputJsonOrText(
      values.json,
      { ok: true, opId, startedAt },
      `Started coordinator operation ${opId}`,
    );
  } finally {
    store.db.close();
  }
}

async function handleWorkerStart(args) {
  const { wrapper, forwarded, json } = splitWrapperArgs(args, [
    "--op",
    "--dispatched-at",
  ]);
  const dispatchedAt =
    parseTimestamp(wrapper["--dispatched-at"], "--dispatched-at") ?? Date.now();
  const opId = wrapper["--op"];
  if (opId !== undefined && !identifier(opId)) {
    console.error("Invalid --op identifier");
    process.exitCode = 1;
    return;
  }
  const opHash = opId ? hashOp(opId) : undefined;
  const caller = callerHash();

  let store, reservation;
  try {
    if (json) store = openStore()?.store;
    if (store) {
      const selected = store.reserveStart(caller, opHash, dispatchedAt);
      if (!selected.ok) {
        store.db.close();
        console.error(
          selected.reason + ". Pass --op for an explicit operation.",
        );
        process.exitCode = 1;
        return;
      }
      reservation = selected;
    }
  } catch {
    console.error("[orca-otel] WARN telemetry storage unavailable");
  }

  try {
    const run = await runOrca(["worker-start", ...forwarded], {
      capture: json,
    });
    process.exitCode = run.code;
    if (run.code !== 0 || !reservation) return;
    try {
      const parsed = tryJson(run.stdout);
      const r = parsed?.result;
      if (
        parsed?.ok !== true ||
        !r ||
        parsed.failedStage != null ||
        r.failedStage != null ||
        r.ok === false
      )
        return;
      const states = [
        r.status,
        r.startStatus,
        r.outcome,
        r.readiness,
        r.state,
        r.dispatch?.status,
      ];
      if (
        states.some((x) =>
          [
            "failed",
            "failure",
            "cancelled",
            "canceled",
            "lost",
            "abandoned",
            "stopped",
          ].includes(x),
        )
      )
        return;
      if (
        states.includes("outcome_unknown") &&
        r.stage !== "turn_start_unobserved"
      )
        return;
      const { runId, taskId, dispatchId } = correlation(r);
      if (!runId || !taskId || !dispatchId) return;
      const bound = store.bindDispatch({
        ...reservation,
        executor: workerExecutor(r, dispatchId),
        runHash: hashRun(runId),
        taskHash: hashTask(taskId),
        dispatchHash: hashDispatch(dispatchId),
        dispatchedAt,
      });
      if (!bound.ok)
        console.error(
          "[orca-otel] WARN failed to bind worker dispatch: " + bound.reason,
        );
      else reservation = undefined;
    } catch {
      console.error("[orca-otel] WARN failed to record telemetry");
    }
  } finally {
    try {
      if (reservation) store.releaseStart(reservation.token);
    } catch {
      console.error("[orca-otel] WARN failed to release dispatch reservation");
    }
    store?.db.close();
  }
}

function parseCheckMessage(message, fallbackRunId) {
  if (!message || typeof message !== "object") return;
  const payload =
    typeof message.payload === "string"
      ? tryJson(message.payload)
      : message.payload && typeof message.payload === "object"
        ? message.payload
        : undefined;
  if (!["worker_done", "escalation"].includes(message.type)) return;
  const runId = consistentId(
    message.runId,
    message.run_id,
    payload?.runId,
    payload?.run_id,
    fallbackRunId,
  );
  const taskId = consistentId(
    message.taskId,
    message.task_id,
    payload?.taskId,
    payload?.task_id,
  );
  const dispatchId = consistentId(
    message.dispatchId,
    message.dispatch_id,
    payload?.dispatchId,
    payload?.dispatch_id,
  );
  if (!dispatchId) return;
  const outcome = consistentId(message.outcome, payload?.outcome);
  const reason = consistentId(
    message.stopReason,
    message.stop_reason,
    payload?.stopReason,
    payload?.stop_reason,
  );
  if (reason === "lost") return;
  const resolved =
    message.type === "worker_done" && ["succeeded", "failed"].includes(outcome)
      ? normalizeOutcome(outcome, "worker_done")
      : undefined;
  return { runId, taskId, dispatchId, ...resolved };
}

async function handleCheck(args) {
  const { wrapper, forwarded, scopeFlags, json } = splitWrapperArgs(args, [
    "--op",
    "--at",
  ]);
  const explicitAt = parseTimestamp(wrapper["--at"], "--at");
  const opId = wrapper["--op"];
  if (opId !== undefined && !identifier(opId)) {
    console.error("Invalid --op identifier");
    process.exitCode = 1;
    return;
  }
  const opHash = opId ? hashOp(opId) : undefined;
  const run = await runOrca(["check", ...forwarded], { capture: json });

  if (run.code !== 0) {
    process.exitCode = run.code;
    return;
  }
  try {
    const parsed = tryJson(run.stdout);
    const r = parsed?.result;
    if (parsed?.ok !== true || !r || typeof r !== "object") return;
    const messages = Array.isArray(r.messages)
      ? r.messages
      : Array.isArray(r.delivery?.messages)
        ? r.delivery.messages
        : Array.isArray(r.rows)
          ? r.rows
          : [];
    const fallbackRunId = consistentId(
      r.runId,
      r.run_id,
      r.run?.id,
      r.delivery?.runId,
      r.delivery?.run_id,
    );
    if (!messages.length) return;
    const opened = openStore();
    if (!opened) return;
    try {
      let anyNew = false;
      const seen = new Set();
      for (const message of messages) {
        try {
          const item = parseCheckMessage(message, fallbackRunId);
          if (!item || seen.has(item.dispatchId)) continue;
          const dispatchHash = hashDispatch(item.dispatchId);
          const bound = opened.store.hasBoundDispatch(dispatchHash, opHash);
          if (!bound.ok || bound.status !== "pending") continue;

          // Only the read-only lookup may be retried. A check consumes its delivery.
          let shown;
          for (let attempt = 0; attempt < 2; attempt++) {
            if (attempt) await delay(250);
            shown = await fetchShowRecord(item.dispatchId, scopeFlags).catch(
              () => undefined,
            );
            if (shown?.classified && shown.completedAt) break;
          }
          seen.add(item.dispatchId);
          if (
            !shown?.classified ||
            !shown.completedAt ||
            (item.runId && item.runId !== shown.runId) ||
            (item.taskId && item.taskId !== shown.taskId) ||
            (item.outcome && item.outcome !== shown.classified.outcome) ||
            (explicitAt !== undefined && explicitAt !== shown.completedAt)
          ) {
            console.error(
              "[orca-otel] WARN dispatch still pending; retry worker-settle --dispatch <id> --from-show",
            );
            continue;
          }
          const res = opened.store.settleDispatch({
            opHash,
            dispatchHash,
            runHash: hashRun(shown.runId),
            taskHash: hashTask(shown.taskId),
            ...shown.classified,
            executor: shown.executor,
            settledAt: shown.completedAt,
          });
          if (res.ok && !res.idempotent) anyNew = true;
          if (!res.ok)
            console.error("[orca-otel] WARN skipped settlement: " + res.reason);
        } catch {
          console.error("[orca-otel] WARN skipped unverifiable notification");
        }
      }
      if (anyNew) await flushStore(opened.store);
    } finally {
      opened.store.db.close();
    }
  } catch {
    console.error("[orca-otel] WARN failed to record telemetry");
  }
}

async function fetchShowRecord(dispatchId, scopeFlags) {
  const show = await runOrca(
    [
      "worker-show",
      "--dispatch",
      dispatchId,
      ...scopeFlags,
      "--full",
      "--json",
    ],
    { lookup: true },
  );
  if (show.code !== 0) return;
  const parsed = tryJson(show.stdout);
  const r = parsed?.result;
  if (parsed?.ok !== true || !r || typeof r !== "object") return;
  const d =
    r.dispatch && typeof r.dispatch === "object" ? r.dispatch : undefined;
  const ids = correlation(r);
  if (!d || d.id !== dispatchId || ids.dispatchId !== dispatchId) return;
  const { runId, taskId } = ids;
  if (!runId || !taskId) return;

  return {
    runId,
    taskId,
    dispatchId,
    hasFull: !!d,
    executor: workerExecutor(r, dispatchId),
    status: d.status,
    dispatchedAt: parseInstant(d.dispatchedAt),
    foreign:
      !!r.server ||
      !!r.coordinatedFrom ||
      d.hostScope?.kind === "ssh" ||
      r.worker?.state === "unsupervised",
    local:
      !r.server &&
      !r.coordinatedFrom &&
      d.hostScope?.kind === "local" &&
      d.hostScope.hostId === "local" &&
      d.creatorDispatchId == null &&
      r.worker?.dispatchId === dispatchId &&
      identifier(r.worker.state) &&
      r.worker.state !== "unsupervised",
    completedAt: parseInstant(d?.completedAt ?? d?.completed_at),
    classified: classifyShowRecord(r),
  };
}

async function handleTerminate(command, args) {
  const { wrapper, forwarded, scopeFlags, dispatchArg, json } =
    splitWrapperArgs(args, ["--op", "--at"]);
  const explicitAt = parseTimestamp(wrapper["--at"], "--at");
  const opId = wrapper["--op"];
  if (opId !== undefined && !identifier(opId)) {
    console.error("Invalid --op identifier");
    process.exitCode = 1;
    return;
  }
  const opHash = opId ? hashOp(opId) : undefined;
  const run = await runOrca([command, ...forwarded], { capture: json });

  if (run.code !== 0) {
    process.exitCode = run.code;
    return;
  }
  try {
    const parsed = tryJson(run.stdout);
    const r = parsed?.result;
    if (parsed?.ok !== true || !r || typeof r !== "object") return;
    if (
      command === "worker-stop" &&
      (r.processAction === "stop_unknown" || r.status === "stop_unknown")
    )
      return;

    const ids = correlation(r);
    const dispatchId = consistentId(ids.dispatchId, dispatchArg);
    if (!dispatchId) return;
    const opened = openStore();
    if (!opened) return;
    try {
      const bound = opened.store.hasBoundDispatch(
        hashDispatch(dispatchId),
        opHash,
      );
      if (!bound.ok) {
        console.error(
          `[orca-otel] WARN dispatch settlement rejected: ${bound.reason}`,
        );
        return;
      }
      let { runId, taskId } = ids;
      let agent = workerExecutor(r, dispatchId);
      let completedAt = parseInstant(
        r.completedAt ?? r.dispatch?.completedAt ?? r.dispatch?.completed_at,
      );
      if (!runId || !taskId || (explicitAt === undefined && !completedAt)) {
        const shown = await fetchShowRecord(dispatchId, scopeFlags);
        if (shown) {
          if (shown.classified?.outcome !== "cancellation") return;
          if (runId && shown.runId !== runId) {
            console.error(
              "[orca-otel] WARN dispatch settlement rejected: ownership_mismatch",
            );
            return;
          }
          if (taskId && shown.taskId !== taskId) {
            console.error(
              "[orca-otel] WARN dispatch settlement rejected: ownership_mismatch",
            );
            return;
          }
          runId ??= shown.runId;
          taskId ??= shown.taskId;
          completedAt ??= shown.completedAt;
          if (shown.executor != null)
            agent =
              agent && agent !== shown.executor ? "unknown" : shown.executor;
        }
      }
      if (!runId || !taskId) {
        console.error(
          "[orca-otel] WARN could not verify dispatch ownership after termination",
        );
        return;
      }
      if (completedAt && explicitAt && completedAt !== explicitAt) return;
      const settledAt = completedAt ?? explicitAt;
      if (!settledAt) return;
      const res = opened.store.settleDispatch({
        opHash,
        runHash: hashRun(runId),
        taskHash: hashTask(taskId),
        dispatchHash: hashDispatch(dispatchId),
        executor: agent,
        outcome: "cancellation",
        settlementSource:
          command === "worker-stop" ? "worker_stop" : "worker_abandon",
        errorKind: command === "worker-stop" ? "stopped" : "abandoned",
        settledAt,
      });
      if (!res.ok) {
        console.error(
          `[orca-otel] WARN dispatch settlement rejected: ${res.reason}`,
        );
        return;
      }
      await flushStore(opened.store);
    } finally {
      opened.store.db.close();
    }
  } catch {
    console.error("[orca-otel] WARN failed to record telemetry");
  }
}

function parseReceiptInput(rawText) {
  const data = tryJson(rawText);
  if (!data || typeof data !== "object" || Array.isArray(data))
    throw Error("Invalid receipt JSON");
  if (data.ok === false) throw Error("Unsuccessful receipt");
  const rootObj = data.ok === true && data.result ? data.result : data;
  const list = Array.isArray(rootObj.messages)
    ? rootObj.messages
    : Array.isArray(rootObj.delivery?.messages)
      ? rootObj.delivery.messages
      : Array.isArray(rootObj.rows)
        ? rootObj.rows
        : undefined;
  if (list) {
    const fallbackRunId = consistentId(
      rootObj.runId,
      rootObj.run_id,
      rootObj.run?.id,
      rootObj.delivery?.runId,
      rootObj.delivery?.run_id,
    );
    const items = list
      .map((m) => parseCheckMessage(m, fallbackRunId))
      .filter((item) => item?.outcome);
    if (!items.length)
      throw Error("Receipt contains no terminal worker settlement");
    return items;
  }
  if (rootObj.dispatch && typeof rootObj.dispatch === "object") {
    const d = rootObj.dispatch;
    const classified = classifyShowRecord(rootObj);
    const at = parseInstant(d.completedAt ?? d.completed_at);
    if (!classified || !at)
      throw Error("Missing confirmed settlement or completedAt");
    return [
      {
        ...correlation(rootObj),
        executor: workerExecutor(rootObj, d.id),
        ...classified,
        at,
      },
    ];
  }
  if (rootObj.type === "worker_done" || rootObj.type === "escalation") {
    const msg = parseCheckMessage(rootObj);
    if (!msg?.outcome)
      throw Error("Message in receipt is not a terminal settlement");
    return [msg];
  }
  const mapped = normalizeOutcome(
    rootObj.outcome,
    rootObj.settlementSource ?? rootObj.source,
  );
  if (!mapped) throw Error("Unsupported outcome in receipt");
  const at =
    typeof rootObj.at === "number" && Number.isSafeInteger(rootObj.at)
      ? rootObj.at
      : typeof rootObj.endedAt === "number" &&
          Number.isSafeInteger(rootObj.endedAt)
        ? rootObj.endedAt
        : undefined;
  return [
    {
      ...correlation(rootObj),
      ...mapped,
      at,
    },
  ];
}

async function handleWorkerSettle(args) {
  const { values } = parseArgs({
    args,
    options: {
      run: { type: "string" },
      "run-id": { type: "string" },
      task: { type: "string" },
      "task-id": { type: "string" },
      dispatch: { type: "string" },
      "dispatch-id": { type: "string" },
      outcome: { type: "string" },
      source: { type: "string" },
      at: { type: "string" },
      op: { type: "string" },
      receipt: { type: "string" },
      "from-show": { type: "boolean" },
      environment: { type: "string" },
      "pairing-code": { type: "string" },
      json: { type: "boolean" },
    },
  });
  const explicitAt = parseTimestamp(values.at, "--at");
  const opId = values.op;
  if (opId !== undefined && !identifier(opId)) {
    console.error("Invalid --op identifier");
    process.exitCode = 1;
    return;
  }
  const opHash = opId ? hashOp(opId) : undefined;
  const opened = openStore();
  if (!opened) {
    return outputJsonOrText(
      values.json,
      { ok: true, telemetry: "disabled" },
      "Telemetry disabled",
    );
  }
  const { store } = opened;
  try {
    const runId = consistentId(values.run, values["run-id"]);
    const taskId = consistentId(values.task, values["task-id"]);
    const dispatchId = consistentId(values.dispatch, values["dispatch-id"]);
    const mapped = values.outcome
      ? normalizeOutcome(values.outcome, values.source)
      : undefined;
    if (values.outcome && !mapped) {
      console.error("Invalid --outcome value");
      process.exitCode = 1;
      return;
    }
    let items;
    if (values.receipt !== undefined) {
      const rawText =
        values.receipt === "-"
          ? readFileSync(0, "utf8")
          : readFileSync(values.receipt, "utf8");
      items = parseReceiptInput(rawText).map((item) => {
        if (
          (explicitAt && item.at != null && explicitAt !== item.at) ||
          (mapped && mapped.outcome !== item.outcome) ||
          (values.source && values.source !== item.settlementSource)
        )
          throw Error("Conflicting receipt fields");
        return {
          ...item,
          runId: consistentId(runId, item.runId),
          taskId: consistentId(taskId, item.taskId),
          dispatchId: consistentId(dispatchId, item.dispatchId),
          at: item.at ?? explicitAt,
        };
      });
    } else if (values["from-show"]) {
      if (!dispatchId) {
        console.error("--from-show requires --dispatch <id>");
        process.exitCode = 1;
        return;
      }
      const bound = store.hasBoundDispatch(hashDispatch(dispatchId), opHash);
      if (!bound.ok) {
        console.error(`Dispatch settlement rejected: ${bound.reason}`);
        process.exitCode = 1;
        return;
      }
      const scopeFlags = [];
      if (values.environment)
        scopeFlags.push("--environment", values.environment);
      if (values["pairing-code"])
        scopeFlags.push("--pairing-code", values["pairing-code"]);
      let shown = await fetchShowRecord(dispatchId, scopeFlags);
      if (!shown) {
        await delay(250);
        shown = await fetchShowRecord(dispatchId, scopeFlags);
      }
      if (!shown || !shown.hasFull || !shown.classified || !shown.completedAt) {
        console.error(
          "Authoritative worker-show terminal state or completedAt unavailable",
        );
        process.exitCode = 1;
        return;
      }
      if (explicitAt !== undefined && explicitAt !== shown.completedAt) {
        console.error("Explicit --at conflicts with authoritative completedAt");
        process.exitCode = 1;
        return;
      }
      if (
        mapped &&
        (mapped.outcome !== shown.classified.outcome ||
          (values.source &&
            mapped.settlementSource !== shown.classified.settlementSource))
      ) {
        console.error("Dispatch outcome conflicts with Orca dispatch state");
        process.exitCode = 1;
        return;
      }
      items = [
        {
          runId: consistentId(runId, shown.runId),
          taskId: consistentId(taskId, shown.taskId),
          dispatchId,
          ...shown.classified,
          executor: shown.executor,
          at: shown.completedAt,
        },
      ];
    } else {
      items = [
        {
          runId,
          taskId,
          dispatchId,
          ...(mapped ?? {}),
          at: explicitAt,
        },
      ];
    }

    let anyNew = false;
    let allIdempotent = true;
    let lastDuration = 0;
    for (const item of items) {
      if (
        !item.runId ||
        !item.taskId ||
        !item.dispatchId ||
        !item.outcome ||
        !item.settlementSource
      ) {
        console.error(
          "Missing required correlation IDs (--run, --task, --dispatch) or --outcome",
        );
        process.exitCode = 1;
        return;
      }
      const res = store.settleDispatch({
        opHash,
        runHash: hashRun(item.runId),
        taskHash: hashTask(item.taskId),
        dispatchHash: hashDispatch(item.dispatchId),
        outcome: item.outcome,
        settlementSource: item.settlementSource,
        errorKind: item.errorKind,
        executor: item.executor,
        settledAt: item.at,
      });
      if (!res.ok) {
        console.error(`Dispatch settlement rejected: ${res.reason}`);
        process.exitCode = 1;
        return;
      }
      if (!res.idempotent) {
        anyNew = true;
        allIdempotent = false;
      }
      lastDuration = res.durationMs;
    }
    const stats = anyNew
      ? await flushStore(store)
      : { attempted: 0, accepted: 0, retried: 0, dropped: 0 };
    outputJsonOrText(
      values.json,
      {
        ok: true,
        settled: items.length,
        idempotent: allIdempotent,
        durationMs: lastDuration,
        ...stats,
      },
      `Settled ${items.length} dispatch(es) (${lastDuration} ms)`,
    );
  } finally {
    store.db.close();
  }
}

async function handleOpEnd(args) {
  const { values } = parseArgs({
    args,
    options: {
      op: { type: "string" },
      outcome: { type: "string" },
      at: { type: "string" },
      "allow-pending": { type: "boolean" },
      json: { type: "boolean" },
    },
  });
  const endedAt = parseTimestamp(values.at, "--at");
  if (values.op !== undefined && !identifier(values.op)) {
    console.error("Invalid --op identifier");
    process.exitCode = 1;
    return;
  }
  const outcomeMapped = values.outcome
    ? normalizeOutcome(values.outcome)
    : { outcome: "success" };
  if (!outcomeMapped) {
    console.error("Invalid --outcome value");
    process.exitCode = 1;
    return;
  }
  const opened = openStore();
  if (!opened) {
    return outputJsonOrText(
      values.json,
      { ok: true, telemetry: "disabled" },
      "Telemetry disabled",
    );
  }
  const { store } = opened;
  try {
    const res = store.endOperation({
      opHash: values.op ? hashOp(values.op) : undefined,
      callerHash: callerHash(),
      outcome: outcomeMapped.outcome,
      endedAt,
      allowPending: !!values["allow-pending"],
    });
    if (!res.ok) {
      console.error(`Operation end rejected: ${res.reason}`);
      process.exitCode = 1;
      return;
    }
    const stats = res.idempotent
      ? { attempted: 0, accepted: 0, retried: 0, dropped: 0 }
      : await flushStore(store);
    outputJsonOrText(
      values.json,
      {
        ok: true,
        idempotent: res.idempotent,
        durationMs: res.durationMs,
        pendingCount: res.pendingCount,
        ...stats,
      },
      `Closed coordinator operation (${res.durationMs} ms)`,
    );
  } finally {
    store.db.close();
  }
}

async function handleFlush(args) {
  const { values } = parseArgs({
    args,
    options: { json: { type: "boolean" } },
  });
  const opened = openStore();
  if (!opened) {
    return outputJsonOrText(
      values.json,
      { ok: true, telemetry: "disabled" },
      "Telemetry disabled",
    );
  }
  const { store } = opened;
  try {
    const stats = await flushStore(store);
    outputJsonOrText(
      values.json,
      { ok: true, ...stats },
      `Flushed queue (attempted=${stats.attempted} accepted=${stats.accepted} retried=${stats.retried} dropped=${stats.dropped})`,
    );
  } finally {
    store.db.close();
  }
}

async function handleStatus(args) {
  const { values } = parseArgs({
    args,
    options: { json: { type: "boolean" } },
  });
  const opened = openStore();
  if (!opened) {
    return outputJsonOrText(
      values.json,
      { ok: true, enabled: false },
      "Telemetry disabled",
    );
  }
  const { store } = opened;
  try {
    const summary = store.coordinatorStatus(callerHash());
    outputJsonOrText(
      values.json,
      { ok: true, enabled: true, ...summary },
      `Telemetry enabled (active=${summary.hasActiveOperation} openOps=${summary.openOps} pendingDispatches=${summary.pendingDispatches} queuedJobs=${summary.queuedJobs})`,
    );
  } finally {
    store.db.close();
  }
}

const localFlags = ["--environment", "local"];
const validKey = (id) =>
  typeof id === "string" && /^[\w.-]{1,200}$/.test(id) && !id.startsWith("-");

async function localRead(...args) {
  const response = await runOrca([...args, ...localFlags, "--full", "--json"], {
    lookup: true,
  });
  if (response.code !== 0) return;
  const data = tryJson(response.stdout);
  if (data?.ok === true) return data.result;
}

function createdHere(d) {
  if (!d || d.creator_dispatch_id != null || d.depth !== 1) return false;
  if (session) return d.creator_orca_session_id === session;
  if (terminal?.startsWith("orca_session_id:"))
    return (
      d.creator_orca_session_id === terminal.slice("orca_session_id:".length)
    );
  return terminal && d.creator_handle === terminal;
}

// Recover the raw lookup keys only inside an authenticated coordinator call.
// Neither the plugin worker nor a process guessing the caller from cwd may scan.
async function observeTask(store, runId, task, startedAt, boundOnly) {
  const taskId = task.id;
  const d = (await localRead("dispatch-show", "--task", taskId))?.dispatch;
  if (
    !validKey(d?.id) ||
    d.task_id !== taskId ||
    d.run_id !== runId ||
    (task.dispatch_id != null && task.dispatch_id !== d.id)
  )
    return false;
  if (!createdHere(d)) {
    const creator =
      session || terminal?.startsWith("orca_session_id:")
        ? d.creator_orca_session_id
        : d.creator_handle;
    if (
      identifier(d.creator_dispatch_id) ||
      d.depth > 1 ||
      (d.depth === 1 && identifier(creator))
    )
      return "foreign";
    return false;
  }
  if (boundOnly && !store.hasBoundDispatch(hashDispatch(d.id)).ok) return false;
  const dispatchedAt = parseInstant(d.dispatched_at);
  if (!dispatchedAt || dispatchedAt < startedAt) return false;
  const shown = await fetchShowRecord(d.id, localFlags);
  if (
    !shown ||
    shown.runId !== runId ||
    shown.taskId !== taskId ||
    shown.dispatchedAt !== dispatchedAt ||
    shown.status !== d.status
  )
    return false;
  if (shown.foreign) return "foreign";
  if (!shown.local) return false;
  const runHash = hashRun(runId),
    taskHash = hashTask(taskId),
    dispatchHash = hashDispatch(d.id);
  const caller = callerHash();
  const binding = store.bindTask({
    opHash: hash("orca.native.task.v1", runHash, taskHash),
    executor: shown.executor,
    callerHash: caller,
    runHash,
    taskHash,
    dispatchHash,
    startedAt,
    dispatchedAt,
  });
  if (!binding) return false;
  const { opHash, native } = binding;
  const { classified, completedAt } = shown;
  if (
    !classified ||
    !completedAt ||
    completedAt <= dispatchedAt ||
    completedAt > Date.now() ||
    parseInstant(d.completed_at) !== completedAt
  )
    return false;
  if (native) {
    const end = parseInstant(task.completed_at);
    if (
      !end ||
      end <= startedAt ||
      end > Date.now() ||
      task.status !==
        (classified.outcome === "success" ? "completed" : "failed")
    )
      return false;
    const closed = store.endOperation({
      opHash,
      callerHash: caller,
      outcome: classified.outcome,
      endedAt: end,
      allowPending: true,
      task: { runHash, taskHash },
    });
    if (!closed.ok) return false;
  }
  return store.settleDispatch({
    opHash,
    runHash,
    taskHash,
    dispatchHash,
    ...classified,
    settledAt: completedAt,
  }).ok;
}

// Orca's SQLite-style UTC timestamps may only identify a whole second.
// Keep the overlapping second, without relaxing precise millisecond receipts.
function beforeActivation(raw, enabledAt) {
  const end = parseInstant(raw);
  if (!end) return false;
  const wholeSecond = typeof raw === "string" && !raw.includes(".");
  return end + (wholeSecond ? 999 : 0) < enabledAt;
}

async function observePass(store, enabledAt) {
  const run = (await localRead("run-current"))?.run;
  if (!validKey(run?.id) || run.legacy) return { bound: false, verified: 0 };
  const list = await localRead("task-list", "--run", run.id, "--brief");
  if (
    list?.runId !== run.id ||
    list.legacyReadOnly ||
    !Array.isArray(list.tasks)
  )
    return { bound: true, verified: 0 };
  const caller = callerHash(),
    runHash = hashRun(run.id),
    now = Date.now();
  const candidates = [];
  for (const task of list.tasks) {
    const start = parseInstant(task?.created_at);
    if (
      !validKey(task?.id) ||
      task.run_id !== run.id ||
      !["dispatched", "completed", "failed"].includes(task.status) ||
      !start ||
      start > now ||
      (task.status !== "dispatched" &&
        (parseInstant(task.completed_at) ?? start) < now - 7 * 86400000)
    )
      continue;
    const key = hash("orca.observation.v1", run.id, task.id);
    const rejection = hash(
      "orca.rejected.v1",
      caller,
      key,
      task.status,
      task.dispatch_id,
      task.completed_at,
    );
    const touched = store.observationPriority(key, rejection, now);
    if (touched == null) continue;
    const boundOnly =
      task.status !== "dispatched" &&
      beforeActivation(task.completed_at, enabledAt);
    if (boundOnly && !store.pendingTask(caller, runHash, hashTask(task.id)))
      continue;
    candidates.push({ task, start, key, rejection, touched, boundOnly });
  }
  // Alternate newest and least recently checked. This also works across
  // restarts and when Orca changes the order or appends tasks between passes.
  const newest = [...candidates].sort((a, b) => b.start - a.start);
  const oldest = candidates.sort(
    (a, b) => a.touched - b.touched || a.start - b.start,
  );
  const queue = new Set();
  for (let i = 0; i < newest.length; i++) {
    queue.add(newest[i]);
    queue.add(oldest[i]);
  }
  let verified = 0,
    budget = 12;
  const next = queue.values();
  async function consume() {
    while (budget > 0) {
      const item = next.next().value;
      if (!item) return;
      const finish = store.claimObservation(item.key);
      if (!finish) continue;
      budget--;
      let result = false;
      try {
        result = await observeTask(
          store,
          run.id,
          item.task,
          item.start,
          item.boundOnly,
        );
        if (result === true) verified++;
      } catch {
        // Inconsistent or unavailable projections need another read.
      } finally {
        finish(
          result === true,
          result === "foreign" ? item.rejection : undefined,
        );
      }
    }
  }
  await Promise.all([consume(), consume()]);
  return { bound: true, verified };
}

function sameTarget(scope) {
  const config = readConfig();
  return config && queueScope(config) === scope;
}

async function ensureObserver(store, scope) {
  const caller = callerHash();
  if (store.observerState(caller) === "inactive") {
    // Only the winner of the database lease can enter the read loop.
    const child = fork(fileURLToPath(import.meta.url), ["supervise"], {
      detached: true,
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      windowsHide: true,
    });
    child.on("error", () => {});
    child.send(scope, () => {
      if (child.connected) child.disconnect();
    });
    child.unref();
  }
  const deadline = Date.now() + 5000;
  do {
    if (!sameTarget(scope)) break;
    if (store.observerState(caller) === "ready") {
      console.log(JSON.stringify({ ready: true }));
      return;
    }
    await delay(50);
  } while (Date.now() < deadline);
  throw Error("Observer startup not confirmed");
}

// The supervisor only follows its own child. No session credentials, caller
// handles or Run IDs are stored for a system service to replay.
async function supervise() {
  if (!process.channel) throw Error("Internal command");
  const [scope] = await once(process, "message");
  let wait = 500;
  while (sameTarget(scope)) {
    const started = Date.now();
    const child = fork(fileURLToPath(import.meta.url), ["monitor"], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      windowsHide: true,
    });
    child.send(scope);
    const [code] = await once(child, "exit");
    if (code === 0) return;
    await delay(wait);
    wait = Date.now() - started > 60000 ? 500 : Math.min(wait * 2, 30000);
  }
}

async function handleObserve(args, expected) {
  const { values } = parseArgs({
    args,
    options: {
      once: { type: "boolean" },
      background: { type: "boolean" },
      stop: { type: "boolean" },
    },
  });
  if (Object.values(values).filter(Boolean).length > 1)
    throw Error("Choose one observation mode");
  if (!session && !terminal)
    throw Error("An injected local coordinator identity is required");
  if (
    process.env.ORCA_PAIRING_CODE ||
    process.env.ORCA_REMOTE_PAIRING ||
    (process.env.ORCA_ENVIRONMENT && process.env.ORCA_ENVIRONMENT !== "local")
  )
    throw Error("Observation requires a local coordinator");
  const opened = openStore();
  if (!opened) return;
  const { store, config } = opened;
  const scope = queueScope(config);
  let lease, heartbeat;
  try {
    const caller = callerHash();
    if (expected && expected !== scope) return;
    if (values.stop) return store.stopObserver(caller);
    const enabledAt = store.activateObserver(caller);
    if (values.background) return await ensureObserver(store, scope);
    if (!values.once) {
      lease = store.acquireObserver(caller);
      if (!lease) return;
      // Renew independently of potentially slow CLI and network reads.
      function renew() {
        try {
          if (sameTarget(scope)) {
            if (lease.renew()) return;
            // An expired lease can recover automatically. A stopped or
            // replaced observer must retire without reclaiming ownership.
            if (lease.release().changes) process.exit(1);
            process.exit(0);
          }
        } catch {
          process.exit(1);
        }
        lease.release();
        process.exit(0);
      }
      renew();
      heartbeat = setInterval(renew, 3000);
    }
    let misses = 0;
    while (sameTarget(scope)) {
      const stats = await observePass(store, enabledAt).catch(() => ({
        bound: false,
        verified: 0,
      }));
      await flushStore(store);
      if (values.once) {
        console.log(JSON.stringify(stats));
        return;
      }
      misses = stats.bound ? 0 : Math.min(4, misses + 1);
      await delay(Math.min(30000, 5000 * 2 ** misses));
    }
  } finally {
    clearInterval(heartbeat);
    lease?.release();
    store.db.close();
  }
}

function help() {
  console.log(`Usage: orca-otel <command> [options]

Coordinator telemetry commands:
  ensure         Start or reuse this local coordinator's background observer
  observe        Follow the local coordinator's bound Run [--background | --once | --stop]
  op-start       Start an explicit coordinator operation root [--at <ms>] [--json]
  Wrapped commands preserve native output. Pass --json for telemetry.
  worker-start   Run 'orca orchestration worker-start' and bind its receipt [--op <id>]
  check          Run 'orca orchestration check' and settle returned worker_done/escalation items
  worker-stop    Run 'orca orchestration worker-stop' and settle confirmed cancellation
  worker-abandon Run 'orca orchestration worker-abandon' and settle abandoned dispatch
  worker-settle  Settle a bound dispatch explicitly (--run --task --dispatch --outcome | --receipt | --dispatch --from-show)
  op-end         Close the coordinator operation root and flush OTLP [--op <id>] [--outcome <...>] [--at <ms>] [--allow-pending] [--json]
  flush          Deliver due queued OTLP jobs immediately [--json]
  status         Show local anonymous telemetry counts [--json]`);
}

const [command, ...rest] = process.argv.slice(2);
try {
  switch (command) {
    case undefined:
    case "-h":
    case "--help":
      help();
      break;
    case "monitor": {
      if (!process.channel) throw Error("Internal command");
      const [expected] = await once(process, "message");
      process.on("disconnect", () => process.exit(0));
      try {
        await handleObserve([], expected);
      } finally {
        if (process.connected) process.disconnect();
      }
      break;
    }
    case "supervise":
      await supervise();
      break;
    case "ensure":
      await handleObserve(["--background", ...rest]);
      break;
    case "observe":
      await handleObserve(rest);
      break;
    case "op-start":
      await handleOpStart(rest);
      break;
    case "worker-start":
      await handleWorkerStart(rest);
      break;
    case "check":
      await handleCheck(rest);
      break;
    case "worker-stop":
    case "worker-abandon":
      await handleTerminate(command, rest);
      break;
    case "worker-settle":
      await handleWorkerSettle(rest);
      break;
    case "op-end":
      await handleOpEnd(rest);
      break;
    case "flush":
      await handleFlush(rest);
      break;
    case "status":
      await handleStatus(rest);
      break;
    default:
      console.error(`Unknown command: ${command}`);
      process.exitCode = 1;
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "Command failed");
  process.exitCode = 1;
}
