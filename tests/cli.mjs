import { execFileSync } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  readFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  rmSync,
  symlinkSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveCLI } from "../scripts/cli.mjs";
test("Linux and macOS resolve the IDE without executing a namesake or shell arguments", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "orca cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { PATH: dir };
  const shim = join(dir, "orca");
  const ide = join(dir, "orca-ide");
  writeFileSync(shim, "#!/bin/sh\nexit 99\n", { mode: 0o700 });
  assert.throws(() => resolveCLI(env, "linux"), /unavailable/);
  assert.equal(resolveCLI(env, "darwin"), shim);
  writeFileSync(ide, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  assert.equal(resolveCLI(env, "linux"), ide);
  for (const value of [shim, "orca"])
    assert.equal(
      resolveCLI({ ...env, ORCA_CLI_COMMAND: value }, "linux"),
      shim,
    );
  for (const value of ["missing", "orca --bad", shim + ";exit 1"])
    assert.throws(
      () => resolveCLI({ ...env, ORCA_CLI_COMMAND: value }, "linux"),
      /unavailable/,
    );
  if (existsSync("/usr/bin/orca")) {
    const alias = join(dir, "reader");
    symlinkSync("/usr/bin/orca", alias);
    for (const path of [alias, "/usr/bin/orca"])
      assert.throws(
        () => resolveCLI({ ...env, ORCA_CLI_COMMAND: path }, "linux"),
        /screen reader/,
      );
  }
});

test(
  "installer uses the same command for inspection, installation, restart and removal",
  { skip: process.platform !== "linux" },
  (t) => {
    const home = mkdtempSync(join(tmpdir(), "orca-path-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    cpSync("scripts", join(home, "scripts"), { recursive: true });
    mkdirSync(join(home, "plugin"));
    cpSync("orca-plugin.json", join(home, "plugin/orca-plugin.json"));
    const env = { HOME: home, PATH: home };
    const cli = join(home, "orca");
    const ide = join(home, "orca-ide");
    const log = join(home, "calls");
    const script = `#!/bin/sh
echo "$0 $2" >>"$HOME/calls"
echo '{"ok":true,"result":{"plugins":[{"pluginKey":"local.guance-gtrace"}],"pluginKey":"local.guance-gtrace","contentHash":"${"b".repeat(64)}","version":"0.1.2","plugin":{"status":"idle"},"removed":true}}'
`;
    const invoke = (options, ...args) =>
      execFileSync(
        process.execPath,
        [join(home, "scripts/install.mjs"), "latest", ...args],
        { env: { ...env, ...options }, stdio: "pipe" },
      );
    writeFileSync(cli, script, { mode: 0o700 });
    assert.throws(() => invoke({}, "--uninstall"), /unavailable/);
    writeFileSync(ide, script, { mode: 0o700 });
    assert.throws(
      () => invoke({ ORCA_CLI_COMMAND: "missing" }, "--uninstall"),
      /unavailable/,
    );
    for (const [selected, expected] of [
      [{}, ide],
      [{ ORCA_CLI_COMMAND: cli }, cli],
    ]) {
      writeFileSync(log, "");
      invoke(selected, "--endpoint", "http://127.0.0.1");
      const hint = join(home, ".config/orca-otel-plugin/launcher-path");
      if (expected === ide) assert.equal(readFileSync(hint, "utf8"), ide);
      else assert(!existsSync(hint));
      invoke(selected, "--uninstall", "--purge");
      assert(!existsSync(hint));
      assert.deepEqual(
        readFileSync(log, "utf8").trim().split("\n"),
        [
          "list",
          "inspect",
          "inspect",
          "install",
          "restart",
          "list",
          "uninstall",
        ].map((action) => expected + " " + action),
      );
    }
  },
);
