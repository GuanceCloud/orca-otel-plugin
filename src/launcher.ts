import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join, win32, posix } from "node:path";
import { realpathSync } from "node:fs";

// Resolve only the CLI shipped with this desktop, never a workspace, PATH,
// shell shim, legacy override or agent-supplied executable.
export function bundledCLI(exe: string, platform = process.platform) {
  const p = platform === "win32" ? win32 : posix;
  const dir = p.dirname(exe);
  if (platform === "darwin") {
    const bundle = dir.split("/Contents/")[0];
    if (!bundle.endsWith(".app")) throw Error();
    return join(bundle, "Contents/Resources/bin/orca");
  }
  if (platform === "win32") return p.join(dir, "resources", "bin", "orca.exe");
  if (platform === "linux") return join(dir, "resources/bin/orca-ide");
  throw Error();
}
export type Row = Record<string, any>;
export async function query(signal: AbortSignal, args: string[]): Promise<Row> {
  const file = bundledCLI(realpathSync(process.execPath));
  const env: NodeJS.ProcessEnv = { HOME: homedir(), PATH: "/usr/bin:/bin" };
  if (process.platform === "win32") {
    env.USERPROFILE = homedir();
    env.PATH = win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32");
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
      [
        "orchestration",
        ...args,
        "--environment",
        "local",
        ...(args[0] === "run-list" ? [] : ["--full"]),
        "--json",
      ],
      {
        cwd: homedir(),
        env,
        timeout: 10000,
        maxBuffer: 4194304,
        signal,
        killSignal: "SIGKILL",
        shell: false,
        windowsHide: true,
      },
      (err, stdout) => (err ? reject(Error()) : resolve(stdout)),
    );
  });
  const data = JSON.parse(output);
  if (data?.ok !== true || !data.result) throw Error();
  return data.result;
}
