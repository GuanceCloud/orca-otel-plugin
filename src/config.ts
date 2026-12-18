import { homedir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { hash } from "./activity.ts";

export const root = () => join(homedir(), ".config", "orca-otel-plugin");
export type Config = {
  enabled: boolean;
  workers?: unknown;
  captureContent?: string;
  queueId?: string;
  endpoint: string;
  tracePath?: string;
  metricsPath?: string;
  headers?: Record<string, string>;
  resourceAttributes?: Record<string, string>;
  timeoutMs?: number;
};
export function url(c: Config, signal: "traces" | "metrics") {
  const u = new URL(c.endpoint);
  if (
    !["https:", "http:"].includes(u.protocol) ||
    u.username ||
    u.password ||
    u.search ||
    u.hash
  )
    throw Error("Invalid endpoint");
  const path =
    signal === "traces"
      ? (c.tracePath ?? "v1/write/otel-llm")
      : (c.metricsPath ?? "v1/write/otel-metrics");
  const suffix = "/" + path.replace(/^\/+/, "");
  u.pathname = u.pathname.replace(/\/+$/, "");
  if (!u.pathname.endsWith(suffix))
    u.pathname =
      u.pathname.replace(
        /\/(?:v1\/(?:write\/otel-(?:llm|metrics)|traces|metrics))?$/,
        "",
      ) + suffix;
  return u;
}
export function readConfig(): Config | undefined {
  try {
    const c = JSON.parse(readFileSync(join(root(), "gtrace.json"), "utf8"));
    if (c.enabled !== true) return;
    if (c.headers !== undefined) {
      if (
        !c.headers ||
        typeof c.headers !== "object" ||
        Array.isArray(c.headers) ||
        Object.values(c.headers).some((v) => typeof v !== "string")
      )
        return;
      new Headers(c.headers);
    }
    url(c, "traces");
    url(c, "metrics");
    return c;
  } catch {
    return;
  }
}

export function resource(c: Pick<Config, "resourceAttributes"> = {}) {
  const tags: Record<string, string> = {};
  for (const key of [
    "env",
    "agent_id",
    "agent_name",
    "region",
    "team",
    "project",
    "service.namespace",
    "deployment.environment.name",
  ]) {
    const value = c.resourceAttributes?.[key];
    if (
      typeof value === "string" &&
      /^[\p{L}\p{N}_. -]{1,96}$/u.test(value) &&
      !/(?:bearer |sk-|ghp_|password|secret|token)/i.test(value)
    )
      tags[key] = value;
  }
  return {
    "service.name": "gtrace-orca",
    "telemetry.sdk.language": "nodejs",
    "telemetry.sdk.name": "gtrace",
    "telemetry.sdk.version": "0.1.3-rc.2",
    agent_runtime: "orca",
    agent_name: "orca",
    ...tags,
    "gen_ai.agent.name": tags.agent_name ?? "orca",
    "orca.layer": "orchestration",
  };
}

// Do not send retained jobs through a freshly provisioned configuration.
export function queueScope(c: Config) {
  return hash(
    "queue",
    c.queueId ?? "manual",
    url(c, "traces").href,
    url(c, "metrics").href,
    Object.entries(c.headers ?? {}).sort(([a], [b]) => a.localeCompare(b)),
  );
}
