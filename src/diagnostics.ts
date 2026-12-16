import type { OrcaWorkerApi } from "orca/worker";
import type { Delivery } from "./export.ts";
import { maxRetries, type Job } from "./store.ts";

export function diagnostics(orca: OrcaWorkerApi) {
  const windows = new Map<string, { until: number; suppressed: number }>();
  function write(message: string) {
    try {
      void Promise.resolve(orca.log(message)).catch(() => {});
    } catch {
      /* Diagnostics must never affect delivery. */
    }
  }
  function summary(now = Date.now()) {
    for (const [key, window] of windows) {
      if (now < window.until) continue;
      if (window.suppressed) write(`${key} additional=${window.suppressed}`);
      windows.delete(key);
    }
  }
  function report(key: string, detail = "") {
    summary();
    const window = windows.get(key);
    if (window) {
      window.suppressed++;
      return;
    }
    windows.set(key, { until: Date.now() + 60000, suppressed: 0 });
    write(key + detail);
  }
  function delivery(
    job: Job,
    result: Delivery | { kind: "legacy_limit" },
    delay: number | undefined,
  ) {
    const { signal, tries } = job;
    if (!Number.isSafeInteger(tries) || tries < 0)
      return report("Invalid queue counter");
    if (signal !== "metrics" && signal !== "traces") return;
    if (delay === undefined) return report(signal + " lease lost");
    const status = "status" in result ? " HTTP " + result.status : "";
    if (result.kind === "accepted" || result.kind === "warning") {
      report(signal + " accepted", status);
      if (result.kind === "warning")
        report(signal + " partial_success warning");
      if (tries) report(signal + " recovered", ` retry=${tries}/${maxRetries}`);
      return;
    }
    const reason =
      result.kind === "http"
        ? status.trim()
        : (result.kind === "rejected"
            ? "partial_success rejected"
            : result.kind) + status;
    if (!delay)
      return report(
        signal + " dropped " + reason,
        ` attempts=${result.kind === "legacy_limit" ? tries : tries + 1}`,
      );
    report(
      `${signal} failed ${reason} retry=${tries + 1}/${maxRetries} delay_ms=${delay}`,
    );
  }
  return { summary, delivery, report };
}
