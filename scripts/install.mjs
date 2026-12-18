import { cliInvocation, resolveCLI } from "./cli.mjs";
import { spawnSync } from "node:child_process";
import { isatty } from "node:tty";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  chmodSync,
  cpSync,
  readdirSync,
  mkdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  writeFileSync,
  renameSync,
  rmSync,
} from "node:fs";

const key = "local.guance-gtrace";
const displayName = "Orca Telemetry";
const root = join(homedir(), ".config", "orca-otel-plugin");
const file = join(root, "gtrace.json");
const plugin = fileURLToPath(new URL("../plugin", import.meta.url));
function fail(message) {
  console.error(message);
  process.exit(1);
}
let cli;
try {
  cli = resolveCLI();
} catch (error) {
  fail(error.message);
}
function sameSource(actual, expected) {
  if (typeof actual !== "string") return false;
  try {
    // Only probe paths derived from staging. A CLI response could name a
    // network share, a device or a local link pointing at a remote share.
    const canonical = realpathSync.native(expected);
    if (process.platform === "win32") {
      if (![expected, canonical].every((path) => /^[a-z]:\\/i.test(path)))
        return false;
      actual = actual.replaceAll("/", "\\");
    }
    if (actual !== canonical && actual !== expected) return false;
    const staged = statSync(expected, { bigint: true });
    const resolved = statSync(canonical, { bigint: true });
    return (
      staged.isDirectory() &&
      resolved.isDirectory() &&
      staged.ino !== 0n &&
      staged.dev === resolved.dev &&
      staged.ino === resolved.ino
    );
  } catch {
    return false;
  }
}

// Only render the structured request for this package. CLI messages, commands
// and next steps may contain arguments that must never reach the terminal.
function review(data, { source, contentHash, version }) {
  const grants = data?.grants;
  const fingerprint = data?.approvalFingerprint;
  if (
    data?.action !== "install" ||
    data.pluginKey !== key ||
    data.isDev !== false ||
    data.version !== version ||
    data.contentIdentity !== contentHash ||
    data.source?.kind !== "local-path" ||
    !sameSource(data.source.path, source) ||
    grants?.execution !== "trusted-worker" ||
    !Array.isArray(grants.capabilities) ||
    grants.capabilities.length !== 1 ||
    grants.capabilities[0]?.kind !== "agent:read" ||
    !Array.isArray(grants.contributions) ||
    grants.contributions.length !== 3 ||
    ![
      ["events", "agent.status.changed"],
      ["hooks", "agent.launch.before"],
      ["hooks", "agent.prompt.before"],
    ].every(([kind, name]) =>
      grants.contributions.some(
        (item) => item?.kind === kind && item.name === name,
      ),
    ) ||
    grants.replacements != null ||
    typeof fingerprint !== "string" ||
    !/^ap1-[0-9a-f]{32}$/.test(fingerprint) ||
    data.approveFlag !== "--approve " + fingerprint
  )
    return;

  console.error(`Review access for ${displayName} ${version}`);
  console.error("Source: " + JSON.stringify(source));
  console.error("Access: trusted-worker runs with your OS account privileges.");
  console.error(
    "agent:read receives agent.status.changed events and allows workspace agent snapshots.",
  );
  console.error(
    "agent.launch.before and agent.prompt.before can intercept terminal launches and prompts.",
  );
  console.error(
    "Orca supplies commands, environment variables and prompts. This plugin ignores their contents and lets requests continue.",
  );
  console.error("Fingerprint: " + fingerprint);
  return fingerprint;
}

function confirm() {
  if (![0, 1, 2].every(isatty)) return false;
  process.stderr.write("Trust this source and approve this access? [y/N] ");
  // A canonical terminal returns a complete line. Reject EOF, including
  // partial input, without opening a controlling terminal behind a pipe.
  const line = Buffer.alloc(64);
  const length = readSync(0, line);
  return /^(y|yes)\r?\n$/i.test(line.toString("utf8", 0, length));
}

function host(...args) {
  return invoke(args);
}

function invoke(args, target) {
  const [command, argv, options] = cliInvocation(cli, [
    "plugin",
    ...args,
    "--json",
  ]);
  const run = spawnSync(command, argv, {
    encoding: "utf8",
    ...options,
  });
  if (run.error) fail("Orca CLI unavailable. Set ORCA_CLI_COMMAND.");
  const response = JSON.parse(run.stdout);
  if (response.ok !== true) {
    const { code, data } = response.error;
    if (code === "approval_required" || code === "approval_stale") {
      if (code === "approval_stale")
        console.error(
          "The fingerprint no longer matches. Review the current request.",
        );
      const fingerprint = target && review(data, target);
      if (
        fingerprint &&
        code === "approval_required" &&
        response.ok === false &&
        run.status === 3 &&
        !args.includes("--approve") &&
        confirm()
      ) {
        return invoke([...args, "--approve", fingerprint], target);
      }
      console.error(
        fingerprint
          ? "Access not approved. After review, use --approve with the current fingerprint."
          : "Cannot verify this approval request. Review the plugin in Orca.",
      );
      process.exit(3);
    }
    fail(
      "Orca plugin command failed. Check the desktop runtime and Settings > Plugins.",
    );
  }
  if (run.status !== 0) fail("Orca plugin command failed.");
  return response.result;
}

function install() {
  const [version, ...args] = process.argv.slice(2);
  const string = { type: "string" },
    flag = { type: "boolean" };
  const { values: v } = parseArgs({
    args,
    options: {
      endpoint: string,
      "x-token": string,
      type: string,
      tag: { ...string, multiple: true },
      "no-config": flag,
      approve: string,
      enable: flag,
      disable: flag,
      uninstall: flag,
      purge: flag,
    },
  });
  if (
    (v.type && v.type !== "gtrace") ||
    (v.enable && v.disable) ||
    (v.purge && !v.uninstall) ||
    (v["no-config"] && (v.enable || v.disable || v.purge))
  )
    fail("Incompatible options");
  const { plugins } = host("list");
  if (!Array.isArray(plugins)) fail("Invalid Orca plugin list");
  const matches = plugins.filter((p) => p.pluginKey === key);
  if (matches.length > 1 || matches[0]?.isDev)
    fail("Refusing to manage a development or ambiguous plugin");
  if (v.uninstall) {
    if (matches.length) {
      const result = host("uninstall", key);
      if (result.pluginKey !== key || !result.removed)
        fail("Uninstall was not confirmed");
    }
    if (v.purge)
      for (const name of [
        "gtrace.json",
        "launcher-path",
        "activity.sqlite",
        "activity.sqlite-shm",
        "activity.sqlite-wal",
        "activity.sqlite-journal",
      ])
        rmSync(join(root, name), { force: true });
    if (existsSync(root))
      for (const dir of readdirSync(root)) {
        if (/^source-[a-f0-9]{64}$/.test(dir) || dir === "bin")
          rmSync(join(root, dir), { recursive: true, force: true });
      }
    console.log("Removed " + displayName);
    return;
  }
  const manifest = JSON.parse(
    readFileSync(join(plugin, "orca-plugin.json"), "utf8"),
  );
  if (
    (version !== "latest" && version !== "v" + manifest.version) ||
    "local." + manifest.id !== key
  )
    fail("Package mismatch");
  let c;
  if (!v["no-config"]) {
    c = existsSync(file)
      ? JSON.parse(readFileSync(file, "utf8"))
      : {
          enabled: true,
          queueId: randomUUID(),
          headers: { "To-Headless": "true" },
          captureContent: "none",
        };
    if (v.endpoint !== undefined) {
      if (c.endpoint !== v.endpoint) c.queueId = randomUUID();
      c.endpoint = v.endpoint;
    }
    if (v["x-token"] !== undefined) {
      c.headers ??= {};
      if (c.headers["X-Token"] !== v["x-token"]) c.queueId = randomUUID();
      for (const k of Object.keys(c.headers))
        if (k.toLowerCase() === "x-token") delete c.headers[k];
      c.headers["X-Token"] = v["x-token"];
    }
    for (const tag of v.tag ?? []) {
      const i = tag.indexOf("=");
      if (i < 1 || !/^\w[\w.-]*$/.test(tag.slice(0, i)))
        fail("Expected --tag KEY=VALUE");
      c.resourceAttributes = {
        ...c.resourceAttributes,
        [tag.slice(0, i)]: tag.slice(i + 1),
      };
    }
    if (v.enable || v.disable) c.enabled = !!v.enable;
    const u = new URL(c.endpoint);
    if (
      !["http:", "https:"].includes(u.protocol) ||
      u.username ||
      u.password ||
      u.search ||
      u.hash
    )
      fail("Invalid endpoint");
  }
  // A different temp path looks like a source change to Orca on every update.
  const { contentHash } = host("inspect", plugin);
  if (!/^[a-f0-9]{64}$/.test(contentHash)) fail("Invalid plugin digest");
  const source = join(root, "source-" + contentHash);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!existsSync(source))
    cpSync(plugin, source, {
      recursive: true,
      errorOnExist: true,
      force: false,
    });
  if (host("inspect", source).contentHash !== contentHash)
    fail("Staged plugin changed");
  const result = invoke(
    [
      "install",
      source,
      ...(v.approve !== undefined ? ["--approve", v.approve] : []),
    ],
    { source, contentHash, version: manifest.version },
  );
  if (
    result.pluginKey !== key ||
    result.version !== manifest.version ||
    (result.contentHash !== undefined && result.contentHash !== contentHash) ||
    result.plugin?.needsReconsent ||
    !["idle", "running", "active", "enabled"].includes(result.plugin?.status)
  )
    fail("Orca did not confirm an enabled installation");
  if (c) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const tmp = join(root, randomUUID());
    try {
      writeFileSync(tmp, JSON.stringify(c, null, 2) + "\n", {
        flag: "wx",
        mode: 0o600,
      });
      renameSync(tmp, file);
    } finally {
      rmSync(tmp, { force: true });
    }
    host("restart", key);
  }
  const scriptsDir = fileURLToPath(new URL(".", import.meta.url));
  const cliScript = join(scriptsDir, "orca-otel.mjs");
  const cliHelper = join(scriptsDir, "cli.mjs");
  const pluginSrc = join(plugin, "src");
  let entrypoint;
  if (existsSync(cliScript) && existsSync(cliHelper) && existsSync(pluginSrc)) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const binDir = join(root, "bin");
    const staging = join(root, "bin-" + randomUUID());
    const backup = join(root, "bin-old-" + randomUUID());
    try {
      mkdirSync(staging, { recursive: true, mode: 0o700 });
      cpSync(cliScript, join(staging, "orca-otel.mjs"));
      chmodSync(join(staging, "orca-otel.mjs"), 0o600);
      cpSync(cliHelper, join(staging, "cli.mjs"));
      chmodSync(join(staging, "cli.mjs"), 0o600);
      cpSync(pluginSrc, join(staging, "src"), { recursive: true });
      if (process.platform === "win32") {
        entrypoint = join(binDir, "orca-otel.cmd");
        writeFileSync(
          join(staging, "orca-otel.cmd"),
          '@echo off\r\nnode "%~dp0orca-otel.mjs" %*\r\nexit /b %ERRORLEVEL%\r\n',
          { mode: 0o600 },
        );
      } else {
        entrypoint = join(binDir, "orca-otel");
        const wrapper = join(staging, "orca-otel");
        writeFileSync(
          wrapper,
          '#!/usr/bin/env node\nimport "./orca-otel.mjs";\n',
          { mode: 0o700 },
        );
        chmodSync(wrapper, 0o700);
      }
      if (existsSync(binDir)) renameSync(binDir, backup);
      renameSync(staging, binDir);
      rmSync(backup, { recursive: true, force: true });
    } finally {
      rmSync(staging, { recursive: true, force: true });
      if (existsSync(backup) && !existsSync(binDir)) renameSync(backup, binDir);
    }
  }
  console.log(
    "Installed " +
      displayName +
      " " +
      result.version +
      ". Verify with the selected Orca IDE CLI using plugin list --json" +
      (entrypoint ? "\nCoordinator entrypoint: " + entrypoint : ""),
  );
}
try {
  install();
} catch {
  fail(
    "Installation failed. Check arguments, configuration, file permissions and Orca CLI.",
  );
}
