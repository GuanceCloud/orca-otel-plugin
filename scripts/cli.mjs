import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute, join, resolve, win32 } from "node:path";

function windowsCLI(env) {
  const command = env.ORCA_CLI_COMMAND?.trim() || "orca";
  const absolute = win32.isAbsolute(command);
  if (/[\x00-\x1f"]/.test(command) || (!absolute && /[\\/:]/.test(command)))
    throw Error("Invalid ORCA_CLI_COMMAND.");
  const dirs = absolute
    ? [""]
    : (env.PATH ?? env.Path ?? "")
        .split(";")
        .map((dir) => dir.replace(/^"(.*)"$/, "$1"))
        .filter(win32.isAbsolute);
  const extensions = /\.(exe|cmd)$/i.test(command) ? [""] : [".exe", ".cmd"];
  for (const ext of extensions) {
    for (const dir of dirs) {
      const path = win32.join(dir, command + ext);
      if (!statSync(path, { throwIfNoEntry: false })?.isFile()) continue;
      if (/\.cmd$/i.test(path) && !/^[a-z]:[\\/]/i.test(env.SystemRoot ?? ""))
        throw Error("SystemRoot is required to run an Orca .cmd launcher.");
      return path;
    }
  }
  throw Error("Orca IDE CLI unavailable. Check ORCA_CLI_COMMAND.");
}

// Prefer the native launcher. For an explicitly selected batch shim, keep
// paths out of the command text and disable AutoRun and delayed expansion.
export function cliInvocation(cli, args) {
  const env = { ...process.env, ORCA_CLI_COMMAND: cli };
  if (process.platform !== "win32" || !/\.cmd$/i.test(cli))
    return [cli, args, { env }];
  const command = [cli, ...args]
    .map((value, i) => {
      if (/["\r\n\0]/.test(value)) throw Error("Invalid CLI argument");
      const key = "ORCA_BATCH_ARG_" + i;
      env[key] = value;
      return '"%' + key + '%"';
    })
    .join(" ");
  return [
    win32.join(process.env.SystemRoot, "System32", "cmd.exe"),
    ["/d", "/v:off", "/s", "/c", '"' + command + '"'],
    { env, windowsVerbatimArguments: true },
  ];
}

// Match Connector's command lookup. No shell, implicit arguments or Linux "orca" fallback.
export function resolveCLI(env = process.env, platform = process.platform) {
  if (platform === "win32") return windowsCLI(env);
  if (!["linux", "darwin"].includes(platform))
    throw Error("Unsupported platform");
  const command =
    env.ORCA_CLI_COMMAND?.trim() ||
    (platform === "linux" ? "orca-ide" : "orca");
  const candidates = command.includes("/")
    ? [resolve(command)]
    : (env.PATH || "")
        .split(":")
        .filter(isAbsolute)
        .map((dir) => join(dir, command));
  const reader =
    platform === "linux"
      ? statSync("/usr/bin/orca", { throwIfNoEntry: false })
      : undefined;
  for (const path of candidates) {
    let file;
    try {
      accessSync(path, constants.X_OK);
      file = statSync(path);
    } catch {
      continue;
    }
    if (!file.isFile()) continue;
    if (reader && reader.dev === file.dev && reader.ino === file.ino)
      throw Error(
        "Set ORCA_CLI_COMMAND to the Orca IDE CLI instead of the system screen reader.",
      );
    return path;
  }
  throw Error("Orca IDE CLI unavailable. Check ORCA_CLI_COMMAND.");
}
