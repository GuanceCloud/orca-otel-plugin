# Standalone bootstrap for Windows PowerShell 5.1 and PowerShell 7.
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$bootstrap = @'
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { basename, join, dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";

const name = "orca-otel-plugin";
const ossOnly = false;
const limit = 16 * 1024 * 1024;
const args = JSON.parse(process.env.ORCA_INSTALL_ARGS);
delete process.env.ORCA_INSTALL_ARGS;

async function download(url, max) {
  const response = await fetch(url, { signal: AbortSignal.timeout(90000) });
  if (!response.ok) throw Error();
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > max) throw Error();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// Read only the release's small, flat set of regular files. No system tar,
// link targets, extended headers, drive names or user-controlled directories.
function extract(archive) {
  const tar = gunzipSync(archive, { maxOutputLength: limit });
  const root = join(import.meta.dirname, name);
  const seen = new Set();
  let offset = 0;
  while (tar[offset]) {
    const h = tar.subarray(offset, offset + 512);
    const entry = h.toString("latin1", 0, 100).split("\0")[0];
    const size = h.toString("latin1", 124, 136).replace(/\0+$/, "").trim();
    if (!/^[0-7]+$/.test(size) || h[345] || !entry.startsWith(name + "/"))
      throw Error();
    const length = parseInt(size, 8);
    const path = entry.slice(name.length + 1);
    offset += 512;
    if (h[156] === 53 && !length &&
        ["", "plugin/", "plugin/src/", "scripts/", "docs/"].includes(path)) continue;
    if (![0, 48].includes(h[156]) || offset + length > tar.length ||
        !/^(README\.md|docs\/product-research\.md|scripts\/(install|cli|orca-otel)\.mjs|plugin\/(orca-plugin\.json|src\/[a-z][a-z0-9-]*\.ts))$/.test(path) ||
        /\/(con|prn|aux|nul|com\d|lpt\d)\./i.test(path)) throw Error();
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, tar.subarray(offset, offset + length), { flag: "wx", mode: 0o600 });
    seen.add(path);
    offset += Math.ceil(length / 512) * 512;
  }
  if (offset + 1024 > tar.length || tar.subarray(offset).some(Boolean) ||
      !["scripts/install.mjs", "scripts/cli.mjs", "scripts/orca-otel.mjs", "plugin/orca-plugin.json", "plugin/src/main.ts"]
        .every(file => seen.has(file))) throw Error();
  return root;
}

let failure = "Invalid installer arguments";
try {
  let version = args.length && !args[0].startsWith("-") ? args.shift() : "latest";
  const options = [];
  let mirror;
  while (args.length) {
    let flag = args.shift();
    // powershell -File splits --option=http://host at the scheme colon.
    if (/^--(oss-endpoint|endpoint)=https?$/.test(flag) && args[0]?.startsWith("//"))
      flag += ":" + args.shift();
    if (flag === "--help" || flag === "-h") {
      console.log("Usage: installer.ps1 [latest|vX.Y.Z|X.Y.Z|archive.tar.gz] [--oss-endpoint URL] [--type gtrace] [--endpoint URL] [--x-token VALUE] [--tag KEY=VALUE]... [--no-config] [--approve FINGERPRINT] [--enable|--disable|--uninstall [--purge]]");
      process.exit(0);
    }
    if (flag === "--oss-endpoint" || flag.startsWith("--oss-endpoint=")) {
      mirror = flag === "--oss-endpoint" ? args.shift() : flag.slice(15);
      if (!mirror) throw Error();
    } else if (["--type", "--endpoint", "--x-token", "--tag", "--approve"].includes(flag)) {
      if (!args.length) throw Error();
      options.push(flag + "=" + args.shift());
    } else options.push(flag);
  }
  let asset, archive, checksum;
  if (/\.tar\.gz$/i.test(version)) {
    failure = "Cannot read archive or sibling .sha256";
    asset = basename(version);
    archive = readFileSync(version);
    checksum = readFileSync(version + ".sha256");
    version = "latest";
  } else {
    if (version !== "latest") {
      if (!/^v?\d+\.\d+\.\d+(-[a-zA-Z0-9.-]+)?$/.test(version)) throw Error();
      version = "v" + version.replace(/^v/, "");
    }
    const latest = version === "latest";
    asset = name + (latest ? "" : "-" + version) + ".tar.gz";
    const path = latest ? "/releases/latest/download" : "/releases/download/" + version;
    const github = !ossOnly && !mirror && process.env.ORCA_OTEL_GITHUB_RELEASE_BASE;
    let base = (mirror || github || process.env.OSS_ENDPOINT ||
      (ossOnly ? "https://static.guance.com" : "https://github.com/GuanceCloud/" + name + "/releases")).replace(/\/+$/, "");
    const url = new URL(base);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password ||
        url.search || url.hash) throw Error();
    if (/\/releases(\/latest\/download)?$/.test(base))
      base = base.replace(/\/releases(\/latest\/download)?$/, path);
    else if (!github && !/\/releases\/download\/[^/]+$/.test(base))
      base = base.replace(/\/orca-otel-plugin$/, "").replace(/\/agent_plugins$/, "") + "/agent_plugins/" + name;
    failure = "Failed to download archive or checksum";
    archive = await download(base + "/" + asset, limit);
    checksum = await download(base + "/" + asset + ".sha256", 65536);
  }
  failure = "Checksum verification failed";
  const digest = createHash("sha256").update(archive).digest("hex");
  const matches = checksum.toString().split(/\r?\n/).map(line => /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line))
    .filter(match => match && match[2] === asset);
  if (matches.length !== 1 || matches[0][1].toLowerCase() !== digest) throw Error();
  failure = "Invalid release archive";
  const root = extract(archive);
  const manifest = JSON.parse(readFileSync(join(root, "plugin/orca-plugin.json")));
  if (manifest.id !== "guance-gtrace" || manifest.main !== "src/main.ts" ||
      (version !== "latest" && version !== "v" + manifest.version)) throw Error();
  const installer = join(root, "scripts/install.mjs");
  process.argv = [process.execPath, installer, version, ...options];
  failure = "Installation failed";
  await import(pathToFileURL(installer));
} catch {
  console.error(failure);
  process.exitCode = 1;
}
'@

# Preserve the console for the trust prompt. Avoid native command-line quoting
# differences and keep option values out of temporary files and child CLI args.
$work = Join-Path ([IO.Path]::GetTempPath()) ([Guid]::NewGuid().ToString())
$previous = $env:ORCA_INSTALL_ARGS
$status = 1
$created = $false
try {
    $node = (Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    $null = New-Item -ItemType Directory -Path $work
    $created = $true
    $entry = Join-Path $work 'bootstrap.mjs'
    [IO.File]::WriteAllText($entry, $bootstrap)
    $env:ORCA_INSTALL_ARGS = ConvertTo-Json -Compress -InputObject ([string[]]$args)
    & $node $entry
    $status = $LASTEXITCODE
} catch {
    [Console]::Error.WriteLine('Cannot start installer. Check Node.js 24 and temporary directory access.')
} finally {
    $env:ORCA_INSTALL_ARGS = $previous
    if ($created) { Remove-Item -LiteralPath $work -Recurse -Force }
}
exit $status
