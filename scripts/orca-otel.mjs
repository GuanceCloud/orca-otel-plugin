#!/usr/bin/env node
import { spawn } from "node:child_process";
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
  { identifier },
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
const callerHash = () =>
  hash(
    "orca.caller.v1",
    process.env.ORCA_TERMINAL_HANDLE?.trim() ||
      process.env.ORCA_AGENT_SESSION_ID?.trim() ||
      "default",
  );

function parseTimestamp(raw, label) {
  if (raw === undefined) return undefined;
  if (!/^\d{1,14}$/.test(raw)) throw Error(`Invalid ${label} timestamp`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0 || n > 18446744073709)
    throw Error(`Invalid ${label} timestamp`);
  return n;
}

function firstId(...values) {
  for (const value of values) {
    if (identifier(value)) return value;
  }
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
  if (raw === "exited" || raw === "lost")
    return {
      outcome: "failure",
      settlementSource: sourceOverride ?? "escalation",
      errorKind: raw,
    };
}

function classifyShowRecord(r) {
  const d =
    r?.dispatch && typeof r.dispatch === "object" ? r.dispatch : undefined;
  const conciseState = firstId(r?.state, r?.worker?.state);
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

  const stopReason = firstId(
    d.stopReason,
    d.stop_reason,
    r?.stopReason,
    r?.stop_reason,
    r?.worker?.stopReason,
  );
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
    if (
      stopReason === "exited" ||
      stopReason === "lost" ||
      conciseState === "exited" ||
      conciseState === "lost"
    ) {
      return {
        outcome: "failure",
        settlementSource: "escalation",
        errorKind: stopReason ?? conciseState,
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
        errorKind: stopReason ?? "failure",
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
    const stats = await drainQueue(store, readConfig, { limit: 64 });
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

function runOrca(args) {
  const cli = resolveCLI();
  const [command, argv, options] = cliInvocation(cli, [
    "orchestration",
    ...args,
  ]);
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, argv, {
      ...options,
      stdio: ["inherit", "pipe", "inherit"],
    });
    const chunks = [];
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.on("error", rejectRun);
    child.on("close", (code, signal) => {
      resolveRun({
        code: code ?? (signal ? 1 : 0),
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
  "--retry-request",
  "--item",
  "--for",
  "--ack",
  "--types",
  "--dispatch",
  "--subject",
  "--body",
  "--body-file",
  "--type",
  "--priority",
  "--thread-id",
  "--payload",
]);

function splitWrapperArgs(args, allowed) {
  const wrapper = {};
  const forwarded = [];
  const scopeFlags = [];
  let dispatchArg;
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
    forwarded.push(arg);
    if (orcaValueFlags.has(arg) && i + 1 < args.length) {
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
  if (!forwarded.includes("--json")) forwarded.push("--json");
  return { wrapper, forwarded, scopeFlags, dispatchArg };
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
  const { wrapper, forwarded } = splitWrapperArgs(args, [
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

  let preflight;
  try {
    preflight = openStore();
  } catch {
    console.error("[orca-otel] WARN telemetry storage unavailable");
  }
  if (preflight) {
    try {
      if (opHash) {
        const row = preflight.store.db
          .prepare("SELECT status, started_at FROM coord_ops WHERE op_key=?")
          .get(queueScope(preflight.config) + ":" + opHash);
        if (!row) {
          console.error(
            "Unknown coordinator operation. Run 'orca-otel op-start' first.",
          );
          process.exitCode = 1;
          return;
        }
        if (row.status !== "open") {
          console.error("Coordinator operation is already closed.");
          process.exitCode = 1;
          return;
        }
        if (dispatchedAt < row.started_at) {
          console.error(
            "Dispatch timestamp cannot precede the coordinator operation start.",
          );
          process.exitCode = 1;
          return;
        }
      } else if (!preflight.store.activeOperation(caller)) {
        console.error(
          "No active coordinator operation. Run 'orca-otel op-start' first or pass '--op <id>'.",
        );
        process.exitCode = 1;
        return;
      }
    } finally {
      preflight.store.db.close();
    }
  }

  const run = await runOrca(["worker-start", ...forwarded]);
  if (run.stdout) process.stdout.write(run.stdout);
  if (run.code !== 0) {
    process.exitCode = run.code;
    return;
  }
  try {
    const parsed = tryJson(run.stdout);
    const r = parsed?.result;
    if (
      parsed?.ok !== true ||
      !r ||
      typeof r !== "object" ||
      r.failedStage != null ||
      ["failed", "outcome_unknown"].includes(r.status) ||
      ["failed", "outcome_unknown"].includes(r.startStatus) ||
      ["failed", "outcome_unknown"].includes(r.outcome) ||
      ["failed", "outcome_unknown"].includes(r.readiness) ||
      ["failed", "outcome_unknown"].includes(r.state)
    ) {
      return;
    }
    const runId = firstId(
      r.runId,
      r.run?.id,
      r.dispatch?.runId,
      r.task?.runId,
      r.task?.run_id,
    );
    const taskId = firstId(
      r.taskId,
      r.task?.id,
      r.dispatch?.taskId,
      r.dispatch?.task_id,
    );
    const dispatchId = firstId(
      r.dispatchId,
      r.dispatch?.id,
      r.worker?.dispatchId,
    );
    if (!runId || !taskId || !dispatchId) return;

    const opened = openStore();
    if (!opened) return;
    try {
      const bound = opened.store.bindDispatch({
        opHash,
        callerHash: caller,
        runHash: hashRun(runId),
        taskHash: hashTask(taskId),
        dispatchHash: hashDispatch(dispatchId),
        dispatchedAt,
      });
      if (!bound.ok) {
        console.error(
          `[orca-otel] WARN failed to bind worker dispatch: ${bound.reason}`,
        );
      }
    } finally {
      opened.store.db.close();
    }
  } catch {
    console.error("[orca-otel] WARN failed to record telemetry");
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
  let resolved;
  if (message.type === "worker_done") {
    const raw = firstId(message.outcome, payload?.outcome);
    if (raw === "succeeded" || raw === "failed") {
      resolved = normalizeOutcome(raw, "worker_done");
    }
  } else if (message.type === "escalation") {
    const stopReason = firstId(
      message.stopReason,
      payload?.stopReason,
      message.stop_reason,
      payload?.stop_reason,
    );
    if (
      stopReason === "exited" ||
      stopReason === "lost" ||
      stopReason === "failed" ||
      stopReason === "stopped" ||
      stopReason === "cancelled" ||
      stopReason === "canceled"
    ) {
      resolved = normalizeOutcome(stopReason, "escalation");
    }
  }
  if (!resolved) return;
  const runId = firstId(
    message.runId,
    message.run_id,
    payload?.runId,
    payload?.run_id,
    fallbackRunId,
  );
  const taskId = firstId(
    message.taskId,
    message.task_id,
    payload?.taskId,
    payload?.task_id,
  );
  const dispatchId = firstId(
    message.dispatchId,
    message.dispatch_id,
    payload?.dispatchId,
    payload?.dispatch_id,
  );
  if (!runId || !taskId || !dispatchId) return;
  return { runId, taskId, dispatchId, ...resolved };
}

async function handleCheck(args) {
  const { wrapper, forwarded } = splitWrapperArgs(args, ["--op", "--at"]);
  const explicitAt = parseTimestamp(wrapper["--at"], "--at");
  const opId = wrapper["--op"];
  if (opId !== undefined && !identifier(opId)) {
    console.error("Invalid --op identifier");
    process.exitCode = 1;
    return;
  }
  const opHash = opId ? hashOp(opId) : undefined;
  const run = await runOrca(["check", ...forwarded]);
  const measuredAt = explicitAt ?? Date.now();
  if (run.stdout) process.stdout.write(run.stdout);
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
    const fallbackRunId = firstId(
      r.runId,
      r.run?.id,
      r.delivery?.runId,
      r.delivery?.run_id,
    );
    const settlements = messages
      .map((m) => parseCheckMessage(m, fallbackRunId))
      .filter(Boolean);
    if (!settlements.length) return;
    const opened = openStore();
    if (!opened) return;
    try {
      let anyNew = false;
      for (const item of settlements) {
        const res = opened.store.settleDispatch({
          opHash,
          runHash: hashRun(item.runId),
          taskHash: hashTask(item.taskId),
          dispatchHash: hashDispatch(item.dispatchId),
          outcome: item.outcome,
          settlementSource: item.settlementSource,
          errorKind: item.errorKind,
          settledAt: measuredAt,
          allowIdempotentReplay: true,
        });
        if (!res.ok) {
          console.error(
            `[orca-otel] WARN skipped settlement during check: ${res.reason}`,
          );
        } else if (!res.idempotent) {
          anyNew = true;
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
  const show = await runOrca([
    "worker-show",
    "--dispatch",
    dispatchId,
    ...scopeFlags,
    "--full",
    "--json",
  ]);
  if (show.code !== 0) return;
  const parsed = tryJson(show.stdout);
  const r = parsed?.result;
  if (parsed?.ok !== true || !r || typeof r !== "object") return;
  const d =
    r.dispatch && typeof r.dispatch === "object" ? r.dispatch : undefined;
  if (d) {
    if (d.id !== dispatchId) return;
    if (r.dispatchId != null && r.dispatchId !== dispatchId) return;
  } else if (r.dispatchId !== dispatchId) {
    return;
  }
  const dRun = firstId(d?.runId, d?.run_id);
  const rRun = firstId(r.runId, r.run_id);
  if (dRun && rRun && dRun !== rRun) return;
  const runId = dRun ?? rRun;

  const dTask = firstId(d?.taskId, d?.task_id);
  const rTask = firstId(r.taskId, r.task_id);
  if (dTask && rTask && dTask !== rTask) return;
  const taskId = dTask ?? rTask;
  if (!runId || !taskId) return;

  return {
    runId,
    taskId,
    dispatchId,
    hasFull: !!d,
    completedAt: parseInstant(d?.completedAt ?? d?.completed_at),
    classified: classifyShowRecord(r),
  };
}

async function handleTerminate(command, args) {
  const { wrapper, forwarded, scopeFlags, dispatchArg } = splitWrapperArgs(
    args,
    ["--op", "--at"],
  );
  const explicitAt = parseTimestamp(wrapper["--at"], "--at");
  const opId = wrapper["--op"];
  if (opId !== undefined && !identifier(opId)) {
    console.error("Invalid --op identifier");
    process.exitCode = 1;
    return;
  }
  const opHash = opId ? hashOp(opId) : undefined;
  const run = await runOrca([command, ...forwarded]);
  const measuredAt = explicitAt ?? Date.now();
  if (run.stdout) process.stdout.write(run.stdout);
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

    const dispatchId = firstId(
      r.dispatchId,
      r.dispatch?.id,
      r.worker?.dispatchId,
      dispatchArg,
    );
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
      let runId = firstId(r.runId, r.dispatch?.runId, r.run?.id);
      let taskId = firstId(r.taskId, r.dispatch?.taskId, r.task?.id);
      let completedAt = parseInstant(
        r.completedAt ?? r.dispatch?.completedAt ?? r.dispatch?.completed_at,
      );
      if (!runId || !taskId || (explicitAt === undefined && !completedAt)) {
        const shown = await fetchShowRecord(dispatchId, scopeFlags);
        if (shown) {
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
        }
      }
      if (!runId || !taskId) {
        console.error(
          "[orca-otel] WARN could not verify dispatch ownership after termination",
        );
        return;
      }
      const settledAt =
        explicitAt ??
        (completedAt && completedAt > bound.dispatchedAt
          ? completedAt
          : measuredAt);
      const res = opened.store.settleDispatch({
        opHash,
        runHash: hashRun(runId),
        taskHash: hashTask(taskId),
        dispatchHash: hashDispatch(dispatchId),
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
  const rootObj = data.ok === true && data.result ? data.result : data;
  const list = Array.isArray(rootObj.messages)
    ? rootObj.messages
    : Array.isArray(rootObj.delivery?.messages)
      ? rootObj.delivery.messages
      : Array.isArray(rootObj.rows)
        ? rootObj.rows
        : undefined;
  if (list) {
    const fallbackRunId = firstId(
      rootObj.runId,
      rootObj.run?.id,
      rootObj.delivery?.runId,
      rootObj.delivery?.run_id,
    );
    const items = list
      .map((m) => parseCheckMessage(m, fallbackRunId))
      .filter(Boolean);
    if (!items.length)
      throw Error("Receipt contains no terminal worker settlement");
    return items;
  }
  if (rootObj.dispatch && typeof rootObj.dispatch === "object") {
    const d = rootObj.dispatch;
    const classified = classifyShowRecord(rootObj);
    if (!classified) throw Error("Dispatch in receipt is not settled");
    return [
      {
        runId: firstId(d.runId, d.run_id),
        taskId: firstId(d.taskId, d.task_id),
        dispatchId: firstId(d.id, d.dispatchId),
        ...classified,
        at: parseInstant(d.completedAt ?? d.completed_at),
      },
    ];
  }
  if (rootObj.type === "worker_done" || rootObj.type === "escalation") {
    const msg = parseCheckMessage(rootObj);
    if (!msg) throw Error("Message in receipt is not a terminal settlement");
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
      runId: firstId(rootObj.runId, rootObj.run_id),
      taskId: firstId(rootObj.taskId, rootObj.task_id),
      dispatchId: firstId(rootObj.dispatchId, rootObj.dispatch_id),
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
  let explicitAt = parseTimestamp(values.at, "--at");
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
    const runId = firstId(values.run, values["run-id"]);
    const taskId = firstId(values.task, values["task-id"]);
    const dispatchId = firstId(values.dispatch, values["dispatch-id"]);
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
      items = parseReceiptInput(rawText).map((item) => ({
        runId: runId ?? item.runId,
        taskId: taskId ?? item.taskId,
        dispatchId: dispatchId ?? item.dispatchId,
        outcome: mapped?.outcome ?? item.outcome,
        settlementSource: mapped?.settlementSource ?? item.settlementSource,
        errorKind: mapped ? mapped.errorKind : item.errorKind,
        at: explicitAt ?? item.at,
      }));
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
      const shown = await fetchShowRecord(dispatchId, scopeFlags);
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
          runId: shown.runId,
          taskId: shown.taskId,
          dispatchId,
          ...shown.classified,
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

    const settledAtFallback = explicitAt ?? Date.now();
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
        settledAt: item.at ?? settledAtFallback,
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

function help() {
  console.log(`Usage: orca-otel <command> [options]

Coordinator telemetry commands:
  op-start       Start an explicit coordinator operation root [--at <ms>] [--json]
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
