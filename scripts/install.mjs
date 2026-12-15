import { resolveCLI } from "./cli.mjs";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  cpSync,
  readdirSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  rmSync,
} from "node:fs";

const key = "local.guance-gtrace";
const displayName = "Orca Telemetry";
const root = join(homedir(), ".config", "orca-otel-plugin");
const file = join(root, "gtrace.json");
const plugin = fileURLToPath(new URL("../plugin/", import.meta.url));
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
function host(...args) {
  const run = spawnSync(cli, ["plugin", ...args, "--json"], {
    encoding: "utf8",
    env: { ...process.env, ORCA_CLI_COMMAND: cli },
  });
  if (run.error) fail("Orca CLI unavailable. Set ORCA_CLI_COMMAND.");
  const response = JSON.parse(run.stdout);
  if (!response.ok) {
    const { code, message } = response.error;
    if (["approval_required", "approval_stale"].includes(code)) {
      console.error(
        message
          .replaceAll(key, displayName)
          .replaceAll(key.slice("local.".length), displayName),
      );
      console.error(
        "Review access, then rerun the installer with --approve and the displayed fingerprint.",
      );
      process.exit(3);
    }
    fail(
      "Orca plugin command failed: " +
        code +
        ". Check the desktop runtime and Settings > Plugins.",
    );
  }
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
        "activity.sqlite",
        "activity.sqlite-shm",
        "activity.sqlite-wal",
        "activity.sqlite-journal",
      ])
        rmSync(join(root, name), { force: true });
    if (existsSync(root))
      for (const dir of readdirSync(root)) {
        if (/^source-[a-f0-9]{64}$/.test(dir))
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
  const result = host(
    "install",
    source,
    ...(v.approve ? ["--approve", v.approve] : []),
  );
  if (
    result.pluginKey !== key ||
    result.version !== manifest.version ||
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
  console.log(
    "Installed " +
      displayName +
      " " +
      result.version +
      ". Verify with the selected Orca IDE CLI using plugin list --json",
  );
}
try {
  install();
} catch {
  fail(
    "Installation failed. Check arguments, configuration, file permissions and Orca CLI.",
  );
}
