import { root } from "./config.ts";
import {
  lstatSync,
  readFileSync,
  accessSync,
  constants,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { Row, Workers } from "./dispatch.ts";

export class Unavailable extends Error {}
export function reason(error: unknown) {
  return error instanceof Unavailable
    ? error.message
    : "local lookup or storage failed";
}

// Only use host or standard installation locations. Never search the workspace,
// PATH or a terminal's environment for an executable.
function trusted(path: string, bundle?: string) {
  if (!isAbsolute(path)) throw Error();
  const file = realpathSync(path);
  if (!statSync(file).isFile()) throw Error();
  if (process.platform !== "win32") {
    accessSync(file, constants.X_OK);
    for (let p = file; ; p = dirname(p)) {
      const s = statSync(p);
      if (
        (s.uid !== 0 && s.uid !== process.getuid?.()) ||
        (s.mode & 0o022 && !(s.isDirectory() && s.uid === 0 && s.mode & 0o1000))
      )
        throw Error();
      if (p === dirname(p) || p === bundle) break;
    }
  }
  return file;
}

function installedLauncher() {
  try {
    const hint = join(root(), "launcher-path");
    const stat = lstatSync(hint);
    if (
      stat.isFile() &&
      stat.uid === process.getuid?.() &&
      !(stat.mode & 0o077) &&
      stat.size <= 4096
    )
      return readFileSync(hint, "utf8");
  } catch {}
}

export function launcher(override?: string) {
  const dir = dirname(process.execPath);
  const home = homedir();
  if (process.platform === "win32") {
    // Use only the native launcher shipped next to this desktop. Never invoke cmd.exe.
    if (/^orca(?:-ide)?\.exe$/i.test(basename(process.execPath))) {
      try {
        const native = join(
          dirname(realpathSync(process.execPath)),
          "resources",
          "bin",
          "orca.exe",
        );
        const file = trusted(native);
        if (file.toLowerCase() === native.toLowerCase()) return file;
      } catch {}
    }
  } else {
    const mac = process.platform === "darwin";
    const name = mac ? "orca" : "orca-ide";
    const dirs = mac
      ? [
          join(dir, "..", "Resources", "bin"),
          "/Applications/Orca.app/Contents/Resources/bin",
          join(home, "Applications/Orca.app/Contents/Resources/bin"),
          "/usr/local/bin",
        ]
      : [
          join(dir, "resources", "bin"),
          join(home, ".local/opt/orca/app/resources/bin"),
          join(home, ".local/bin"),
          "/opt/Orca/resources/bin",
          "/opt/orca/resources/bin",
          "/usr/local/bin",
          "/usr/bin",
        ];
    const [bundled, ...defaults] = dirs.map((d) => join(d, name));
    for (const candidate of [
      override,
      bundled,
      installedLauncher(),
      ...defaults,
    ]) {
      if (!candidate) continue;
      try {
        // The running desktop already loaded code from this exact bundle.
        const bundle = realpathSync(mac ? dirname(dir) : dir);
        const file = trusted(candidate, bundle);
        if (basename(file) !== name) continue;
        if (!mac) {
          const reader = statSync("/usr/bin/orca", { throwIfNoEntry: false });
          const stat = statSync(file);
          if (reader && reader.dev === stat.dev && reader.ino === stat.ino)
            continue;
        }
        return file;
      } catch {}
    }
  }
  throw new Unavailable("trusted local IDE CLI not found");
}

export async function query(w: Workers, signal: AbortSignal, args: string[]) {
  const file = launcher(w.cli);
  const { execFile } = await import("node:child_process");
  const env: NodeJS.ProcessEnv = { HOME: homedir(), PATH: "/usr/bin:/bin" };
  if (process.platform === "win32") {
    env.USERPROFILE = homedir();
    env.PATH = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
  }
  for (const k of [
    "ORCA_USER_DATA_PATH",
    "XDG_CONFIG_HOME",
    "XDG_RUNTIME_DIR",
    "XDG_DATA_HOME",
    "TMPDIR",
    "SystemRoot",
    "APPDATA",
    "LOCALAPPDATA",
    "TEMP",
    "TMP",
  ])
    if (process.env[k]) env[k] = process.env[k];
  const output = await new Promise<string>((resolve, reject) => {
    execFile(
      file,
      ["orchestration", ...args, "--environment", "local", "--full", "--json"],
      {
        cwd: homedir(),
        env,
        timeout: 4000,
        maxBuffer: 4 * 1024 * 1024,
        signal,
        killSignal: "SIGKILL",
        shell: false,
        windowsHide: true,
      },
      (err, stdout) =>
        err
          ? reject(
              new Unavailable(
                "local CLI failed: check runtime and permissions",
              ),
            )
          : resolve(stdout),
    );
  });
  const data = JSON.parse(output);
  if (data?.ok !== true || !data.result)
    throw new Unavailable("local CLI request refused");
  return data.result as Row;
}
