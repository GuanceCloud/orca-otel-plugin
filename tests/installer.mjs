import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { once } from "node:events";
const exec = promisify(execFile);
test("release checksums, OSS and GitHub, trust gate, upgrades and purge", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "test-orca-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cli = join(home, "fake-orca");
  const env = {
    HOME: home,
    PATH: process.env.PATH,
    ORCA_CLI_COMMAND: cli,
    XDG_CONFIG_HOME: join(home, "xdg"),
    CODEX_HOME: join(home, "empty"),
  };
  writeFileSync(
    cli,
    `#!/usr/bin/env node
const args=process.argv.slice(2)
const pluginKey='local.guance-gtrace'
if(args.includes('install')&&!args.includes('approved')){
 console.log(JSON.stringify({ok:false,error:{code:'approval_required',message:'Review access for '+pluginKey+' (agent:read) --approve abc123'}}));process.exit(3)
}
console.log(JSON.stringify({ok:true,result:{plugins:[{pluginKey}],pluginKey,contentHash:"a".repeat(64),version:"0.1.0",plugin:{status:"idle"},removed:true}}))`,
    { mode: 0o700 },
  );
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
      err.stderr.includes(
        "Review access for Orca Telemetry (agent:read) --approve abc123",
      ) &&
      !err.stderr.includes("synthetic"),
  );
  assert(!existsSync(file));
  const approve = ["--approve", "approved"];
  const installed = await run("/agent_plugins/", ...flags, ...approve);
  assert.match(installed.stdout, /^Installed Orca Telemetry 0\.1\.0\./);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(config().headers["X-Token"], "synthetic");
  assert.equal(config().resourceAttributes.env, "qa");
  const before = {
    ...config(),
    enabled: false,
    custom: 9,
    tracePath: "v1/traces",
    captureContent: "none",
  };
  writeFileSync(file, JSON.stringify(before));
  await run(null, "0.1.0", "--no-config", ...approve);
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
      "/releases/download/v0.1.0/orca-otel-plugin-v0.1.0.tar.gz",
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
        ORCA_OTEL_GITHUB_RELEASE_BASE: base + "/releases/download/v0.1.0-rc1",
        OSS_ENDPOINT: base + "/stale",
      },
    },
  );
  assert(
    requests.includes("/releases/download/v0.1.0-rc1/orca-otel-plugin.tar.gz"),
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
        "v0.1.0",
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
          "/mirror/releases/download/v0.1.0/orca-otel-plugin-v0.1.0.tar.gz" +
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
  const removed = await run(null, "latest", "--uninstall");
  assert.equal(removed.stdout.trim(), "Removed Orca Telemetry");
  assert(existsSync(file));
  rmSync(file);
  await run(null, ...flags, ...approve);
  assert.notEqual(config().queueId, before.queueId);
  await run(null, "latest", "--uninstall", "--purge");
  assert(!existsSync(file));
});
