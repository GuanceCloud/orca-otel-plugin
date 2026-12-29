#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
const [, operation, path, flag, value] = args;
const { HOME, SCENARIO } = process.env;
const pluginKey = "local.guance-gtrace";
const contentHash = "a".repeat(64);
const version = "0.1.5";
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
      contributions: [
        { kind: "hooks", name: "agent.prompt.before" },
        { kind: "events", name: "agent.status.changed" },
        { kind: "hooks", name: "agent.launch.before" },
      ],
    },
    contentIdentity: contentHash,
    approvalFingerprint,
    approveFlag: "--approve " + approvalFingerprint,
    command: "unsafe-command --x-token synthetic",
  };
  if (operation === "install")
    data.source.path = require("node:fs").realpathSync.native(path);
  if (SCENARIO === "missing") delete data.approvalFingerprint;
  if (SCENARIO === "invalid") data.approvalFingerprint = "ap1-invalid";
  if (SCENARIO === "conflict") data.approveFlag = "--approve other";
  if (SCENARIO === "identity") data.pluginKey = "local.other";
  if (SCENARIO === "other") data.source.path = HOME;
  if (SCENARIO === "relative") data.source.path = ".";
  if (SCENARIO === "network") data.source.path = "\\\\invalid.test\\share";
  if (SCENARIO === "nul") data.source.path = path + "\0";
  if (SCENARIO === "gone") {
    data.source.path = path;
    require("node:fs").renameSync(path, path + "-gone");
  }
  if (SCENARIO === "source") data.source.path += "-other";
  if (SCENARIO === "digest") data.contentIdentity = "d".repeat(64);
  if (SCENARIO === "extra-hook")
    data.grants.contributions.push({ kind: "hooks", name: "terminal.send" });
  if (SCENARIO === "missing-hook") data.grants.contributions.pop();
  if (SCENARIO === "duplicate-hook")
    data.grants.contributions[0] = data.grants.contributions[2];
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
      plugins: [
        {
          pluginKey,
          version: SCENARIO === "old-version" ? "0.1.4" : version,
          status: SCENARIO === "idle-version" ? "idle" : "running",
        },
      ],
      pluginKey,
      contentHash,
      version,
      plugin: { status: "idle" },
      removed: true,
    },
  }),
);
