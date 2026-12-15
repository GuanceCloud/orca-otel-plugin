import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

// Match Connector's command lookup. No shell, implicit arguments or Linux "orca" fallback.
export function resolveCLI(env = process.env, platform = process.platform) {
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
