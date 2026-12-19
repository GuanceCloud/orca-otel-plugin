// Run against dist/ on Windows with powershell.exe and pwsh.exe separately.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { execFile } = require("node:child_process");
const execute = require("node:util").promisify(execFile);
const { createHash } = require("node:crypto");
const { createServer } = require("node:http");
const { once } = require("node:events");
const { tmpdir } = require("node:os");
const { join, basename, dirname, resolve, delimiter } = require("node:path");
const { gzipSync, gunzipSync } = require("node:zlib");
const {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
  copyFileSync,
  chmodSync,
  mkdirSync,
  symlinkSync,
} = require("node:fs");

const windows = process.platform === "win32";
for (const launcher of windows ? ["exe", "cmd"] : ["orca-ide"])
  test(
    "PowerShell installers, trust, upgrades and removal via " + launcher,
    (t) => exercise(t, launcher),
  );

async function exercise(t, launcher) {
  const shell =
    process.env.TEST_POWERSHELL || (windows ? "powershell.exe" : "pwsh");
  const home = mkdtempSync(join(tmpdir(), "Orca 中文 & test "));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const target = join(home, "config 中文");
  mkdirSync(target);
  symlinkSync(target, join(home, ".config"), windows ? "junction" : "dir");
  const cli = join(home, windows ? "orca." + launcher : launcher);
  if (windows) {
    const { resolveCLI } = await import("../scripts/cli.mjs");
    const native = join(home, "orca.exe");
    writeFileSync(native, "");
    const shim = join(home, "orca.cmd");
    writeFileSync(shim, "");
    const lookup = { Path: '"' + home + '"' };
    assert.equal(resolveCLI(lookup), native);
    assert.throws(
      () => resolveCLI({ ...lookup, ORCA_CLI_COMMAND: shim }),
      /SystemRoot/,
    );
    assert.equal(
      resolveCLI({
        ...lookup,
        SystemRoot: process.env.SystemRoot,
        ORCA_CLI_COMMAND: shim,
      }),
      shim,
    );
    assert.throws(() =>
      resolveCLI({ ...lookup, ORCA_CLI_COMMAND: "orca --bad" }),
    );
    if (launcher === "cmd") rmSync(native);
    else {
      // Node runs the file named by the first CLI argument in the test cwd.
      copyFileSync(process.execPath, native);
      writeFileSync(
        join(home, "plugin"),
        'process.argv.splice(2, 0, "plugin"); require("./stub.cjs");',
      );
    }
    copyFileSync("tests/installer-cli.cjs", join(home, "stub.cjs"));
    writeFileSync(
      shim,
      '@echo off\r\nnode "%~dp0stub.cjs" %*\r\nexit /b %ERRORLEVEL%\r\n',
    );
  } else {
    copyFileSync("tests/installer-cli.cjs", cli);
    chmodSync(cli, 0o700);
  }
  const github = "install-release.ps1",
    oss = "install.ps1";
  for (const file of [github, oss])
    copyFileSync(join("dist", file), join(home, file));
  assert.equal(
    readFileSync(join(home, github), "utf8").replace(
      "ossOnly = false",
      "ossOnly = true",
    ),
    readFileSync(join(home, oss), "utf8"),
  );
  const paths = [home, dirname(process.execPath)];
  const env = {
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    XDG_CONFIG_HOME: home,
    XDG_DATA_HOME: home,
    XDG_CACHE_HOME: home,
    CODEX_HOME: home,
    ORCA_USER_DATA_PATH: home,
    TMPDIR: home,
    TMP: home,
    TEMP: home,
    POWERSHELL_TELEMETRY_OPTOUT: "1",
  };
  if (windows) {
    for (const key of ["SystemRoot", "WINDIR", "ComSpec", "PATHEXT"])
      env[key] = process.env[key];
    paths.push(
      join(env.SystemRoot, "System32"),
      join(env.SystemRoot, "System32/WindowsPowerShell/v1.0"),
    );
  } else paths.push("/usr/bin", "/bin");
  // Resolve the selected shell before dropping PATH. No real Orca CLI on the test PATH.
  const [version, ps] = (
    await execute(
      shell,
      [
        "-NoProfile",
        "-Command",
        "$PSVersionTable.PSVersion.ToString(); [Diagnostics.Process]::GetCurrentProcess().MainModule.FileName",
      ],
      { env: { ...env, PATH: process.env.PATH } },
    )
  ).stdout
    .trim()
    .split(/\r?\n/);
  t.diagnostic("PowerShell " + version + " via " + launcher);
  if (windows) assert.match(version, /pwsh/i.test(shell) ? /^7\./ : /^5\.1\./);
  if (windows) {
    // Keep module discovery inside the selected system shell, without
    // searching a runner profile or third-party module directories.
    env.PSModulePath = join(dirname(ps), "Modules");
  }
  env.Path = paths.join(delimiter);
  if (!windows) {
    env.PATH = env.Path;
    delete env.Path;
  }
  const requests = [];
  let corrupt = true;
  const server = createServer((req, res) => {
    requests.push(req.url);
    const file = basename(req.url);
    if (!existsSync(join("dist", file))) {
      res.writeHead(404).end();
      return;
    }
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
  env.OSS_ENDPOINT = base + "/static/agent_plugins/orca-otel-plugin/";
  env.ORCA_OTEL_GITHUB_RELEASE_BASE = base + "/releases/latest/download/";
  const calls = join(home, "calls");
  const root = join(home, ".config/orca-otel-plugin");
  const config = join(root, "gtrace.json");
  const read = () => JSON.parse(readFileSync(config));
  const token = "synthetic & 中文 = $secret";
  const flags = [
    "--type",
    "gtrace",
    "--endpoint",
    base,
    "--x-token",
    token,
    "--tag",
    "env=test",
    "--tag",
    "name=中文 test",
  ];
  const approve = ["--approve", "ap1-" + "b".repeat(32)];
  async function run(code, script, ...args) {
    const cmd = [
      "-NoLogo",
      "-NonInteractive",
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      join(home, script),
      ...args,
    ];
    const start = requests.length;
    const pending = execute(ps, cmd, {
      env,
      cwd: home,
      timeout: 120000,
    });
    // Windows PowerShell can wait for EOF on a redirected input stream.
    pending.child.stdin.end();
    const result = await pending.catch((error) => error);
    assert(
      !result.killed && !result.signal,
      script +
        " terminated or timed out after " +
        (requests.length - start) +
        " mirror requests",
    );
    const output = result.stdout + result.stderr;
    assert.doesNotMatch(output, /synthetic|unsafe-command/);
    assert.equal(result instanceof Error ? result.code : 0, code, output);
    return output;
  }
  assert.match(await run(1, github, "latest", ...flags), /Checksum/);
  assert.equal(
    requests[0],
    "/releases/latest/download/orca-otel-plugin.tar.gz",
  );
  corrupt = false;
  const archive = join(home, "local 中文.tar.gz");
  const original = readFileSync("dist/orca-otel-plugin.tar.gz");
  function local(bytes) {
    writeFileSync(archive, bytes);
    writeFileSync(
      archive + ".sha256",
      createHash("sha256").update(bytes).digest("hex") +
        "  " +
        basename(archive) +
        "\n",
    );
  }
  for (const bad of [
    "../outside",
    "orca-otel-plugin/plugin/src/..\\escape.ts",
    "C:/outside",
    "link",
  ]) {
    const data = gunzipSync(original);
    if (bad === "link") data[156] = 50;
    else {
      data.fill(0, 0, 100);
      data.write(bad);
    }
    data.fill(32, 148, 156);
    data.write(
      data
        .subarray(0, 512)
        .reduce((a, b) => a + b, 0)
        .toString(8)
        .padStart(6, "0") + "\0 ",
      148,
    );
    local(gzipSync(data));
    assert.match(await run(1, oss, archive, "--no-config"), /Invalid release/);
  }
  local(original);
  await run(1, github, "bad-version");
  await run(1, github, archive, "--purge");
  env.ORCA_CLI_COMMAND = join(home, "missing.cmd");
  await run(1, github, archive, "--no-config");
  delete env.ORCA_CLI_COMMAND;
  assert(!existsSync(calls));
  const denied = await run(3, oss, ...flags);
  assert.match(denied, /ap1-b{32}/);
  assert.doesNotMatch(denied, /\[y\/N\]/);
  assert(
    requests.includes(
      "/static/agent_plugins/orca-otel-plugin/orca-otel-plugin.tar.gz",
    ),
  );
  env.ORCA_CLI_COMMAND = cli;
  if (windows) {
    env.SCENARIO = "other";
    assert.match(await run(3, github, archive, "--no-config"), /Cannot verify/);
    delete env.SCENARIO;
    const short = (
      await execute(
        env.ComSpec,
        ["/d", "/u", "/c", "for %I in (.) do @echo %~sI"],
        {
          cwd: home,
          env,
          encoding: "utf16le",
          windowsVerbatimArguments: true,
        },
      )
    ).stdout.trim();
    if (short && short !== home && existsSync(short)) {
      env.USERPROFILE = short;
      assert.match(
        await run(3, github, archive, "--no-config"),
        /Fingerprint: ap1-b{32}/,
      );
      t.diagnostic("Short profile path verified");
      env.USERPROFILE = home;
    } else t.diagnostic("No alternate short profile path available");
  } else {
    for (const [answer, code] of [
      ["\n", 3],
      ["y\n", 0],
    ]) {
      writeFileSync(calls, "");
      const result = await execute(
        "python3",
        [
          resolve("tests/installer-pty.py"),
          answer,
          ps,
          "-NoProfile",
          "-File",
          join(home, github),
          archive,
          "--no-config",
        ],
        { cwd: home, env: { ...env, TERM: "dumb" }, timeout: 30000 },
      ).catch((error) => error);
      assert.equal(result.code ?? 0, code, result.stderr);
      assert.equal(result.stdout.split("[y/N]").length, 2);
      const installs = readFileSync(calls, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .filter((args) => args[1] === "install");
      const first = [
        "plugin",
        "install",
        join(root, "source-" + "a".repeat(64)),
      ];
      assert.deepEqual(installs, [
        [...first, "--json"],
        ...(code ? [] : [[...first, ...approve, "--json"]]),
      ]);
    }
  }
  env.SCENARIO = "changed";
  await run(3, github, archive, ...flags, ...approve);
  delete env.SCENARIO;
  assert(!existsSync(config));
  await run(
    0,
    github,
    "0.1.3-rc.2",
    "--oss-endpoint",
    base + "/releases",
    ...flags,
    ...approve,
  );
  assert(
    requests.includes(
      "/releases/download/v0.1.3-rc.2/orca-otel-plugin-v0.1.3-rc.2.tar.gz",
    ),
  );
  assert.equal(read().headers["X-Token"], token);
  assert.deepEqual(read().resourceAttributes, {
    env: "test",
    name: "中文 test",
  });
  const bin = join(root, "bin");
  const wrapper = windows ? "orca-otel.cmd" : "orca-otel";
  const manifest = join(bin, ".orca-otel-managed.json");
  const keep = join(bin, "keep.cmd");
  async function verifyWrapper() {
    const marker = JSON.parse(readFileSync(manifest, "utf8"));
    assert.equal(marker.managedBy, "local.guance-gtrace");
    assert.equal(marker.version, 1);
    assert.deepEqual(marker.entries, [
      "orca-otel.mjs",
      "cli.mjs",
      "src",
      wrapper,
    ]);
    for (const name of marker.entries) assert(existsSync(join(bin, name)));
    const options = { cwd: bin, env, timeout: 30000 };
    // The Unicode installer token cannot be used as an HTTP header.
    const original = readFileSync(config);
    writeFileSync(config, JSON.stringify({ ...read(), headers: {} }));
    try {
      const result = windows
        ? await execute(
            env.ComSpec,
            ["/d", "/c", wrapper, "status", "--json"],
            options,
          )
        : await execute(join(bin, wrapper), ["status", "--json"], options);
      assert.equal(JSON.parse(result.stdout).enabled, read().enabled);
    } finally {
      writeFileSync(config, original);
    }
  }
  await verifyWrapper();
  writeFileSync(keep, "unrelated");
  writeFileSync(join(bin, wrapper), "stale");
  const before = { ...read(), custom: 42, enabled: false };
  writeFileSync(config, JSON.stringify(before));
  await run(0, oss, archive, "--no-config", ...approve);
  await verifyWrapper();
  assert.equal(readFileSync(config, "utf8"), JSON.stringify(before));
  await run(0, github, "latest", ...approve);
  assert.deepEqual(read(), before);
  await run(
    0,
    oss,
    "v0.1.3-rc.2",
    "--oss-endpoint=" + base + "/mirror",
    "--enable",
    ...approve,
  );
  assert(
    requests.includes(
      "/mirror/agent_plugins/orca-otel-plugin/orca-otel-plugin-v0.1.3-rc.2.tar.gz",
    ),
  );
  assert.equal(read().enabled, true);
  await run(0, oss, archive, "--disable", ...approve);
  assert.deepEqual(read(), before);
  const db = join(root, "activity.sqlite"),
    other = join(root, "keep");
  writeFileSync(db, "state");
  writeFileSync(other, "unrelated");
  await run(0, github, archive, "--uninstall");
  assert(existsSync(db) && existsSync(config));
  assert(!existsSync(manifest) && !existsSync(join(bin, wrapper)));
  assert.equal(readFileSync(keep, "utf8"), "unrelated");
  await run(0, oss, archive, "--no-config", ...approve);
  await verifyWrapper();
  await run(0, github, archive, "--uninstall", "--purge");
  assert(!existsSync(manifest) && !existsSync(join(bin, wrapper)));
  assert.equal(readFileSync(keep, "utf8"), "unrelated");
  assert(!existsSync(db) && !existsSync(config) && existsSync(other));
  assert.doesNotMatch(readFileSync(calls, "utf8"), /synthetic/);
  t.diagnostic(
    "GitHub and OSS verified with " + (windows ? "junction" : "symlink"),
  );
}
