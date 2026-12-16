#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
const [, operation, path, flag, value] = args;
const { HOME, SCENARIO } = process.env;
const pluginKey = "local.guance-gtrace";
const contentHash = "a".repeat(64);
const version = "0.1.0";
const fingerprint = "ap1-" + "b".repeat(32);
appendFileSync(HOME + "/calls", JSON.stringify(args) + "\n");

if (
  (operation === "install" &&
    (value !== fingerprint || SCENARIO === "changed")) ||
  (operation === "list" && SCENARIO === "list")
) {
  const stale = flag === "--approve" || SCENARIO === "stale";
  const approvalFingerprint = stale ? "ap1-" + "c".repeat(32) : fingerprint;
  const data = {
    action: "install",
    pluginKey,
    version,
    isDev: false,
    source: { kind: "local-path", path },
    grants: {
      execution: "trusted-worker",
      capabilities: [{ kind: "agent:read" }],
      contributions: [{ kind: "events", name: "agent.status.changed" }],
    },
    contentIdentity: contentHash,
    approvalFingerprint,
    approveFlag: "--approve " + approvalFingerprint,
    command: "unsafe-command --x-token synthetic",
  };
  if (SCENARIO === "missing") delete data.approvalFingerprint;
  if (SCENARIO === "invalid") data.approvalFingerprint = "ap1-invalid";
  if (SCENARIO === "conflict") data.approveFlag = "--approve other";
  if (SCENARIO === "identity") data.pluginKey = "local.other";
  if (SCENARIO === "source") data.source.path += "-other";
  if (SCENARIO === "digest") data.contentIdentity = "d".repeat(64);
  if (SCENARIO === "access") data.grants.capabilities.push({ kind: "other" });
  let code = stale ? "approval_stale" : "approval_required";
  if (SCENARIO === "error") code = "plugin_install_failed";
  console.log(
    JSON.stringify({
      ok: false,
      error: {
        code,
        message: data.command + " --approve " + fingerprint,
        data,
      },
    }),
  );
  process.exit(code === "plugin_install_failed" ? 1 : 3);
}
console.log(
  JSON.stringify({
    ok: true,
    result: {
      plugins: [{ pluginKey }],
      pluginKey,
      contentHash,
      version,
      plugin: { status: "idle" },
      removed: true,
    },
  }),
);
