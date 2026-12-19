import type { OrcaWorkerApi } from "orca/worker";
import { parseMeta, type Delivery } from "./export.ts";
import { maxRetries, type Job } from "./store.ts";
import { activityId } from "./activity.ts";
import { executor } from "./source.ts";
import { resource, type Config } from "./config.ts";

type Level = "INFO" | "WARN" | "ERROR";
function instance(config?: Config) {
  if (!config) return "unknown";
  const name = config.resourceAttributes?.agent_name ?? "orca";
  if (
    typeof name !== "string" ||
    !/^[a-zA-Z][a-zA-Z0-9_.-]{0,31}$/.test(name) ||
    /bearer|sk[-_]|gh[pousr]_|github_pat|glpat|password|secret|token|cookie|auth|api[-_]?key|credential|akia|asia[A-Z0-9]{16}|xox[baprs]-|[a-f0-9]{20}|[a-z0-9]{24}/i.test(
      name,
    ) ||
    Object.values(config.headers ?? {}).some(
      (value) =>
        typeof value === "string" &&
        (value === name || value.endsWith(" " + name)),
    )
  )
    return "unknown";
  return name;
}

export function diagnostics(orca: OrcaWorkerApi, config?: Config) {
  const agent = instance(config);
  const version = resource()["telemetry.sdk.version"];
  const seen = new Set<string>();
  let until = Date.now() + 60000;
  let suppressed = 0;
  function write(level: Level, message: string) {
    try {
      void Promise.resolve(
        orca.log(`[orca-otel-plugin] ${level} agent=${agent} ${message}`),
      ).catch(() => {});
    } catch {
      /* Diagnostics must never affect delivery. */
    }
  }
  function summary(now = Date.now()) {
    if (now < until) return;
    if (suppressed) write("WARN", `Log limit additional=${suppressed}`);
    suppressed = 0;
    seen.clear();
    until = Date.now() + 60000;
  }
  function report(message: string, level: Level = "WARN", source = "") {
    summary();
    const line = source + message;
    if (seen.size >= 256 || seen.has(line)) {
      suppressed++;
      return;
    }
    seen.add(line);
    write(
      level,
      line + (message.startsWith("Startup:") ? " version=" + version : ""),
    );
  }
  function delivery(
    job: Job,
    result: Delivery | { kind: "legacy_limit" },
    delay: number | undefined,
  ) {
    const { signal, tries } = job;
    const source = `activity=${activityId(job).slice(0, 12)} executor=${executor(job.executor)} `;
    let kind;
    try {
      kind = parseMeta(job.meta)?.kind ?? "pane_activity";
    } catch {
      kind = "unknown";
    }
    const emit = (message: string, level: Level = "WARN") =>
      report(message + " source=" + kind, level, source);

    if (!Number.isSafeInteger(tries) || tries < 0)
      return emit("Invalid queue counter");
    if (signal !== "metrics" && signal !== "traces") return;
    if (delay === undefined) return emit(signal + " lease lost");
    const status = "status" in result ? " HTTP " + result.status : "";
    if (result.kind === "accepted" || result.kind === "warning") {
      emit(signal + " accepted" + status, "INFO");
      if (result.kind === "warning") emit(signal + " partial_success warning");
      if (tries)
        emit(signal + " recovered retry=" + tries + "/" + maxRetries, "INFO");
      return;
    }
    const reason =
      result.kind === "http"
        ? status.trim()
        : (result.kind === "rejected"
            ? "partial_success rejected"
            : result.kind) + status;
    if (!delay)
      return emit(
        signal +
          " dropped " +
          reason +
          ` attempts=${result.kind === "legacy_limit" ? tries : tries + 1}`,
        "ERROR",
      );
    emit(
      `${signal} failed ${reason} retry=${tries + 1}/${maxRetries} delay_ms=${delay}`,
    );
  }
  return { summary, delivery, report };
}
