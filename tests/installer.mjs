import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  copyFileSync,
  chmodSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
  statSync,
  symlinkSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { once } from "node:events";
const execute = promisify(execFile);
const exec = (file, args, options) =>
  execute(file, args, { timeout: 15000, ...options });
test("release checksums, OSS and GitHub, trust gate, upgrades and purge", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "test-orca-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, "linked home");
  mkdirSync(join(dir, "profile"));
  symlinkSync(join(dir, "profile"), home);
  mkdirSync(join(home, "real config"));
  symlinkSync(join(home, "real config"), join(home, ".config"));
  const cli = join(home, "fake-orca");
  const env = {
    HOME: home,
    PATH: process.env.PATH,
    ORCA_CLI_COMMAND: cli,
    XDG_CONFIG_HOME: join(home, "xdg"),
    CODEX_HOME: join(home, "empty"),
  };
  copyFileSync("tests/installer-cli.cjs", cli);
  chmodSync(cli, 0o700);
  const fingerprint = "ap1-" + "b".repeat(32);
  await exec("bash", ["scripts/package.sh"], { env });
  await exec("sha256sum", ["-c", "SHA256SUMS"], { cwd: "dist", env });
  const requests = [];
  let corrupt = true;
  const server = createServer((req, res) => {
    requests.push(req.url);
    const file = basename(req.url);
    res.end(
      corrupt && file.endsWith(".sha256")
        ? "wrong"
        : readFileSync(join("dist", file)),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const base = "http://127.0.0.1:" + server.address().port;
  const file = join(home, ".config/orca-otel-plugin/gtrace.json");
  const config = () => JSON.parse(readFileSync(file));
  const run = (oss, ...args) =>
    exec(
      "bash",
      ["dist/" + (oss ? "install.sh" : "install-release.sh"), ...args],
      {
        env: {
          ...env,
          ...(oss
            ? { OSS_ENDPOINT: base + oss }
            : {
                ORCA_OTEL_GITHUB_RELEASE_BASE:
                  base + "/releases/latest/download",
              }),
        },
      },
    );
  const flags = [
    "latest",
    "--type",
    "gtrace",
    "--endpoint",
    base,
    "--x-token",
    "synthetic",
    "--tag",
    "env=qa",
    "--tag",
    "agent_name=orca",
  ];
  await assert.rejects(run("/", ...flags), /Checksum/);
  corrupt = false;
  await assert.rejects(
    run("/", ...flags),
    (err) =>
      err.code === 3 &&
      err.stderr.includes("Fingerprint: " + fingerprint) &&
      err.stderr.includes("agent:read") &&
      !err.stderr.includes("[y/N]") &&
      !err.stderr.includes("synthetic"),
  );
  assert(!existsSync(file));
  const approve = ["--approve", fingerprint];
  const calls = join(home, "calls");
  const source = join(
    home,
    ".config/orca-otel-plugin/source-" + "a".repeat(64),
  );
  const first = ["plugin", "install", source, "--json"];
  const retry = ["plugin", "install", source, ...approve, "--json"];
  async function terminal(
    answer,
    scenario,
    expected,
    installs,
    entry = "local",
    extra = [],
  ) {
    writeFileSync(calls, "");
    const start = requests.length;
    const local = entry === "local";
    const args = [...flags, ...extra];
    if (local) args[0] = "dist/orca-otel-plugin.tar.gz";
    const result = await exec(
      "python3",
      [
        "tests/installer-pty.py",
        answer,
        "bash",
        entry === "oss" ? "dist/install.sh" : "dist/install-release.sh",
        ...args,
      ],
      {
        timeout: 12000,
        env: {
          ...env,
          SCENARIO: scenario,
          ...(entry === "oss"
            ? { OSS_ENDPOINT: base }
            : {
                ORCA_OTEL_GITHUB_RELEASE_BASE:
                  base + "/releases/latest/download",
              }),
        },
      },
    ).catch((error) => error);
    assert.equal(result.code ?? 0, expected, scenario + " " + result.stderr);
    assert.doesNotMatch(
      result.stdout + result.stderr,
      /unsafe-command|synthetic|guance-gtrace/,
    );
    assert.equal(requests.length - start, local ? 0 : 2);
    const log = readFileSync(calls, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      log.filter((call) => call[1] === "install"),
      installs,
    );
    if (expected) assert(!log.some((call) => call[1] === "restart"));
    return result.stdout;
  }
  for (const [answer, status] of [
    ["n\n", 3],
    ["\n", 3],
    ["yes!\n", 3],
    ["\x04", 3],
    ["y\x04", 3],
    ["\x03", 130],
  ]) {
    const output = await terminal(answer, "", status, [first]);
    assert.match(
      output,
      /agent:read[\s\S]*Fingerprint: ap1-[b]{32}[\s\S]*\[y\/N\]/,
    );
    assert.match(output, /agent\.launch\.before and agent\.prompt\.before/);
    assert(output.includes(source));
    assert(!existsSync(file));
  }
  for (const scenario of [
    "missing",
    "invalid",
    "conflict",
    "stale",
    "identity",
    "source",
    "other",
    "relative",
    "network",
    "nul",
    "gone",
    "digest",
    "access",
    "missing-hook",
    "duplicate-hook",
    "extra-hook",
    "list",
    "error",
    "pipe",
    "explicit",
  ]) {
    const explicit = scenario === "explicit";
    const output = await terminal(
      scenario === "pipe" ? "pipe" : "yes\n",
      scenario,
      scenario === "error" ? 1 : 3,
      scenario === "list"
        ? []
        : explicit
          ? [["plugin", "install", source, "--approve", "old", "--json"]]
          : [first],
      "local",
      explicit ? ["--approve", "old"] : [],
    );
    assert(!output.includes("[y/N]"));
    assert(!existsSync(file));
  }
  const changed = await terminal("y\n", "changed", 3, [first, retry]);
  assert.equal(changed.split("[y/N]").length, 2);
  assert(changed.includes("ap1-" + "c".repeat(32)));
  assert(!existsSync(file));
  for (const entry of ["local", "oss", "github"]) {
    await terminal(
      entry === "oss" ? "y\n" : "YES\n",
      "",
      0,
      [first, retry],
      entry,
    );
    assert.equal(config().headers["X-Token"], "synthetic");
    assert.deepEqual(config().resourceAttributes, {
      env: "qa",
      agent_name: "orca",
    });
    rmSync(file);
  }
  for (const scenario of ["old-version", "idle-version"]) {
    await terminal("y\n", scenario, 1, [first, retry]);
    assert(!existsSync(file));
  }
  const installed = await run("/agent_plugins/", ...flags, ...approve);
  assert.match(installed.stdout, /^Installed Orca Telemetry 0\.1\.5\./);
  const coordBin = join(home, ".config/orca-otel-plugin/bin/orca-otel");
  assert(existsSync(coordBin));
  assert.match((await exec(coordBin, ["--help"], { env })).stdout, /ensure/);
  const coordStatus = JSON.parse(
    (await exec(coordBin, ["status", "--json"], { env })).stdout,
  );
  assert.equal(coordStatus.enabled, true);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(config().headers["X-Token"], "synthetic");
  assert.equal(config().resourceAttributes.env, "qa");
  const before = {
    ...config(),
    enabled: false,
    custom: 9,
    workers: { runId: "run_aaaaaaaaaaaa", cli: "/opt/bin/orca-ide" },
    tracePath: "v1/traces",
    captureContent: "none",
  };
  writeFileSync(file, JSON.stringify(before));
  await terminal("n\n", "", 3, [first]);
  assert.equal(readFileSync(file, "utf8"), JSON.stringify(before));
  await terminal("y\n", "", 0, [first, retry], "local", ["--no-config"]);
  assert.equal(readFileSync(file, "utf8"), JSON.stringify(before));
  await run(null, "0.1.5", "--no-config", ...approve);
  assert.equal(readFileSync(file, "utf8"), JSON.stringify(before));
  await run(null, "latest", ...approve);
  assert.deepEqual(config(), before);
  await run(null, "latest", "--enable", "--tag", "env=prod", ...approve);
  assert.deepEqual(config(), {
    ...before,
    enabled: true,
    resourceAttributes: { env: "prod", agent_name: "orca" },
  });
  assert(
    requests.includes(
      "/agent_plugins/orca-otel-plugin/orca-otel-plugin.tar.gz",
    ),
  );
  assert(
    requests.includes(
      "/releases/download/v0.1.5/orca-otel-plugin-v0.1.5.tar.gz",
    ),
  );
  assert(
    requests.includes("/releases/latest/download/orca-otel-plugin.tar.gz"),
  );
  await exec(
    "bash",
    ["dist/install-release.sh", "latest", "--no-config", ...approve],
    {
      env: {
        ...env,
        ORCA_OTEL_GITHUB_RELEASE_BASE: base + "/releases/download/v0.1.2-rc1",
        OSS_ENDPOINT: base + "/stale",
      },
    },
  );
  assert(
    requests.includes("/releases/download/v0.1.2-rc1/orca-otel-plugin.tar.gz"),
  );
  for (const entry of ["install.sh", "install-release.sh"]) {
    const script = "dist/" + entry;
    const help = await exec("bash", [script, "--help"], { env });
    assert.match(help.stdout, /--oss-endpoint/);
    const options = {
      env: {
        ...env,
        OSS_ENDPOINT: base + "/stale",
        ORCA_OTEL_GITHUB_RELEASE_BASE: base + "/ignored",
      },
    };
    await exec(
      "bash",
      [
        script,
        "v0.1.5",
        "--no-config",
        "--oss-endpoint",
        base + "/mirror/releases/",
        ...approve,
      ],
      options,
    );
    assert.deepEqual(
      requests.slice(-2),
      ["", ".sha256"].map(
        (suffix) =>
          "/mirror/releases/download/v0.1.5/orca-otel-plugin-v0.1.5.tar.gz" +
          suffix,
      ),
    );
    await exec(
      "bash",
      [
        script,
        "latest",
        "--oss-endpoint=" + base + "/agent_plugins/orca-otel-plugin/",
        "--no-config",
        ...approve,
      ],
      options,
    );
    assert.equal(
      requests.at(-1),
      "/agent_plugins/orca-otel-plugin/orca-otel-plugin.tar.gz.sha256",
    );
    await exec(
      "bash",
      [script, "./dist/orca-otel-plugin.tar.gz", "--no-config", ...approve],
      options,
    );
  }
  assert(config().queueId);
  const binDir = join(home, ".config/orca-otel-plugin/bin");
  const customBin = join(binDir, "keep-custom");
  writeFileSync(customBin, "#!/bin/sh\necho custom\n", { mode: 0o700 });
  const manifest = JSON.parse(
    readFileSync(join(binDir, ".orca-otel-managed.json"), "utf8"),
  );
  assert.equal(manifest.managedBy, "local.guance-gtrace");

  // Upgrade preserves unrelated files inside bin/.
  await run(null, "latest", "--no-config", ...approve);
  assert.equal(readFileSync(customBin, "utf8"), "#!/bin/sh\necho custom\n");

  // Uninstall removes only owned bin entries and preserves unrelated files inside bin/.
  const removed = await run(null, "latest", "--uninstall");
  assert.equal(removed.stdout.trim(), "Removed Orca Telemetry");
  assert(!existsSync(coordBin));
  assert(!existsSync(join(binDir, ".orca-otel-managed.json")));
  assert(!existsSync(join(binDir, "src")));
  assert.equal(readFileSync(customBin, "utf8"), "#!/bin/sh\necho custom\n");
  assert(existsSync(file));

  // Unmanaged conflict at owned path refuses install and stays intact on uninstall.
  writeFileSync(coordBin, "#!/bin/sh\necho user-owned\n", { mode: 0o700 });
  await assert.rejects(run(null, ...flags, ...approve));
  await run(null, "latest", "--uninstall");
  assert.equal(readFileSync(coordBin, "utf8"), "#!/bin/sh\necho user-owned\n");
  rmSync(coordBin);

  // Symlink at owned path refuses install without removing unrelated files.
  symlinkSync(customBin, coordBin);
  await assert.rejects(run(null, ...flags, ...approve));
  assert.equal(readFileSync(customBin, "utf8"), "#!/bin/sh\necho custom\n");
  rmSync(coordBin);

  rmSync(file);
  await run(null, ...flags, ...approve);
  assert(existsSync(coordBin));
  assert.notEqual(config().queueId, before.queueId);
  await run(null, "latest", "--uninstall", "--purge");
  assert(!existsSync(coordBin));
  assert(!existsSync(file));
  assert.equal(readFileSync(customBin, "utf8"), "#!/bin/sh\necho custom\n");
  rmSync(customBin);
  // Empty bin directory is removed when purge/uninstall removes the last owned files.
  await run(null, ...flags, ...approve);
  assert(existsSync(coordBin));
  await run(null, "latest", "--uninstall", "--purge");
  assert(!existsSync(binDir));
});
