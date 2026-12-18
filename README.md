# Orca Telemetry

Orca Telemetry exports traces and duration metrics for Orca Desktop pane activity and [supervised Worker dispatches](#worker-dispatches) over OTLP/HTTP.

Keep Orca Desktop 1.4.299 or later running with **Settings > Plugins** turned on.
Use Node.js 24 and the matching Orca IDE CLI on your local machine.

This checkout adds automatic local Worker discovery to the v0.1.2 baseline.
Build the [local archive](#development) and [install it](#local-archive) to try it. Released v0.1.2 requires
explicit Worker settings and does not collect both sources together.

## Install

### GTrace

In Bash, set `GTRACE_ENDPOINT` to your GTrace HTTPS base URL. Run
`read -rsp 'GTrace token: ' GTRACE_TOKEN` and paste your token at the hidden
prompt. Keep shell tracing off. Local processes may see command arguments.

Run this in an empty directory if you trust the [release source](https://github.com/GuanceCloud/orca-otel-plugin/releases).
You can also [verify the installer manually](#verify-a-release) first.

```bash
curl -fsSL https://github.com/GuanceCloud/orca-otel-plugin/releases/latest/download/install-release.sh -o install-release.sh &&
  bash install-release.sh latest --type gtrace \
    --endpoint "$GTRACE_ENDPOINT" --x-token "$GTRACE_TOKEN"
```

The installer downloads the archive and checks its SHA-256 before extraction.
Keep `install-release.sh` for upgrades and removal.

### Native Windows Desktop

Use Windows PowerShell 5.1 or PowerShell 7, Node.js 24 and the matching
Windows Orca IDE CLI. Download `install-release.ps1`, `orca-otel-plugin.tar.gz`,
its `.sha256` file and `SHA256SUMS` from the [v0.1.2 release](https://github.com/GuanceCloud/orca-otel-plugin/releases/tag/v0.1.2).
The v0.1.0 archive predates Windows CLI support.

From that folder, verify the installer against a trusted copy of
`SHA256SUMS` with `Get-FileHash .\install-release.ps1 -Algorithm SHA256`.
Keep the archive and its matching `.sha256` together. A checksum from the
same server detects corruption but cannot authenticate the publisher.
Set `$env:GTRACE_ENDPOINT` to your HTTPS base URL and run the following
in a terminal. The token prompt hides input. Keep transcripts and tracing off.

```powershell
$token = Read-Host 'GTrace token' -AsSecureString
try {
    .\install-release.ps1 .\orca-otel-plugin.tar.gz --type gtrace `
        --endpoint $env:GTRACE_ENDPOINT `
        --x-token ([System.Net.NetworkCredential]::new('', $token).Password) `
        --tag env=prod --tag agent_name=orca
} finally {
    $token.Dispose()
}
```

Each script runs independently. For a Windows-capable release, replace the
local path with `latest` or its version, with or without the leading `v`.
`install-release.ps1` follows the GitHub mirror rules below. `install.ps1`
uses `OSS_ENDPOINT` or its default static server.
Both accept `--oss-endpoint URL` to override the download root. Trust the
mirror before use. The same [approval](#approve-the-worker) and exit codes
apply. Check `$LASTEXITCODE` after invoking the script.

```powershell
# Choose one operation and keep the local archive available.
.\install-release.ps1 .\orca-otel-plugin.tar.gz --no-config
.\install-release.ps1 .\orca-otel-plugin.tar.gz --disable
.\install-release.ps1 .\orca-otel-plugin.tar.gz --enable
.\install-release.ps1 .\orca-otel-plugin.tar.gz --uninstall
# Add --purge to --uninstall only to remove private configuration and activity state.
```

The installer and worker both use `%USERPROFILE%\.config\orca-otel-plugin`.
Use the same Windows account for both and restrict access to that directory.
The private JSON file contains the token in plaintext. The installer looks for
`orca.exe` then `orca.cmd` in each PATH directory. For a custom installation
set `$env:ORCA_CLI_COMMAND` to the full trusted CLI path, such as
`'D:\Apps\Orca Desktop\resources\bin\orca.exe'`. Use the CLI in
`resources\bin`, not the desktop executable. Spaces require no extra quotes
inside the variable.

### Approve the worker

When Orca requests approval in an interactive terminal, review the version,
local source folder, access and fingerprint before answering `[y/N]`.
The trusted worker runs with your OS account's privileges. It uses
`agent:read` to receive agent status changes. Only approve a source you trust.

Enter `y` or `yes` to retry the same install once with that fingerprint.
The installer checks that the staged folder and its resolved path identify
the same directory. A linked profile or configuration folder can cause Orca
to report the resolved path. The installer reuses the verified files.
Press Enter to decline. Declining, closing input or interrupting the prompt
leaves your settings unchanged.
If the fingerprint changes, stop and review the new request.

With redirected input or output, the installer does not prompt. Exit code
**3** means approval is still required. After reviewing a verified request,
you can append `--approve FINGERPRINT` to the original installer arguments,
using the exact value shown. An explicit approval never triggers a prompt.
If the request cannot be verified, check the plugin in Orca.

The archive contains the approval logic. Older archives such as v0.1.0
require the manual `--approve` step even with a newer download script.

Run `unset GTRACE_TOKEN` when finished. Changes to files or permissions can
require a new review.

### Check status

```bash
orca-ide plugin list --json
```

On macOS, use `orca plugin list --json`. Look for **Orca Telemetry** with
status `idle` or `running`. To confirm delivery, check for both [signals](#signals)
at the receiver after a pane finishes work.

## Upgrade

From the directory containing the installer, update without changing any settings.

```bash
bash install-release.sh latest --no-config
```

If Orca requests approval, [review the new request](#approve-the-worker).
Keep `--no-config` when approving an upgrade manually.

## Uninstall

Keep Orca Desktop running. The installer downloads and verifies the package
even for removal.

```bash
bash install-release.sh --uninstall
```

This keeps settings and queued data. To delete both, use
`bash install-release.sh --uninstall --purge` instead.
[Review retained data](#retained-data) before switching tenants.

## Release options

### Pin a version

Replace `latest` in the installer arguments with a version. For example, to
install v0.1.2 with existing settings, run `bash install-release.sh v0.1.2 --no-config`.

### Verify a release

For a manual check, download `install-release.sh`,
`orca-otel-plugin-v0.1.2.tar.gz` and its `.sha256` file from
[v0.1.2](https://github.com/GuanceCloud/orca-otel-plugin/releases/tag/v0.1.2)
into an empty directory. Before running the script, compare all three hashes
with an independently trusted copy of `SHA256SUMS`. Checksums from the same
server detect corruption but cannot authenticate the source.

```bash
sha256sum install-release.sh orca-otel-plugin-v0.1.2.tar.gz{,.sha256}
```

On macOS, substitute `shasum -a 256` for `sha256sum`.

### Local archive

Keep the matching `.sha256` beside the archive. With the GTrace variables set,
run the following command to skip downloads. The same [approval procedure](#approve-the-worker) applies.

```bash
bash install-release.sh ./orca-otel-plugin-v0.1.2.tar.gz --type gtrace \
  --endpoint "$GTRACE_ENDPOINT" --x-token "$GTRACE_TOKEN"
```

### Mirrors

To update from a trusted static mirror, set `STATIC_BASE` to its root.

```bash
bash install-release.sh v0.1.2 --oss-endpoint "${STATIC_BASE:?Set the mirror root}" --no-config
```

The released `install-release.sh` uses `ORCA_OTEL_GITHUB_RELEASE_BASE`, then
`OSS_ENDPOINT`, then GitHub. The released `install.sh` uses `OSS_ENDPOINT` or its
default static server. For both, `--oss-endpoint` overrides these settings.
Static assets live under `<root>/agent_plugins/orca-otel-plugin/`. GitHub roots
ending in `/releases` or `/releases/latest/download` follow the requested version.
A URL ending in `/releases/download/TAG` stays pinned.

Leave both variables unset to use GitHub defaults.

## Configuration

The worker reads only `~/.config/orca-otel-plugin/gtrace.json` for settings.
Orca profiles sharing a home directory share this file. Keep it private.
A missing file, invalid JSON, invalid endpoint or any value other than
`enabled: true` prevents collection. Content capture is off by default.

- `--type gtrace` selects the only supported type. A fresh configuration enables
  collection and sets the `To-Headless` header to `true`.
- `--endpoint` takes an HTTP(S) base URL without credentials, query or fragment.
  Use HTTPS remotely. The default paths are `v1/write/otel-llm` and
  `v1/write/otel-metrics`. Set `tracePath` and `metricsPath` relative to the base.
- `--x-token` sets the `X-Token` header. Repeat `--tag KEY=VALUE` to merge resource
  attributes. Only `env`, `agent_id`, `agent_name`, `region`, `team`, `project`,
  `service.namespace` and `deployment.environment.name` can be exported. Use
  non-sensitive values of up to 96 letters, digits, periods, underscores,
  spaces or hyphens.
- `--enable` and `--disable` control collection in this file. Orca manages
  host enablement separately. The installer restarts this worker after writing
  settings.

For a fresh installation with a local OTLP/HTTP collector, create the private
file above with the following contents and run
`bash install-release.sh latest --no-config`.
Follow the same approval procedure.

```json
{
  "enabled": true,
  "endpoint": "http://127.0.0.1:4318",
  "tracePath": "v1/traces",
  "metricsPath": "v1/metrics",
  "headers": {},
  "resourceAttributes": { "env": "test" },
  "timeoutMs": 2500,
  "captureContent": "none"
}
```

After manual edits, run `orca-ide plugin restart local.guance-gtrace`. On macOS, use
`orca` in place of `orca-ide`. The next event starts the worker with the new settings.

### Change settings

Omit `--no-config` to merge changes while preserving other settings and unknown
keys. For example, to update and add two tags, run the following command.

```bash
bash install-release.sh latest --tag env=prod --tag agent_name=orca
```

## Retained data

Orca manages the installed copy and registry. The installer refuses ambiguous
or development entries. Uninstalling with or without `--purge` removes staged `source-<hash>` directories
under `~/.config/orca-otel-plugin/`, even if the plugin is already absent.
`--purge` also deletes `launcher-path`, `gtrace.json`, `activity.sqlite` and its `-wal`, `-shm`
and `-journal` files. Other files and downloaded assets remain.

**Purge before switching tenants.** Reinstalling with retained settings can
resume pending uploads. The queue is scoped by the local `queueId`, destination
URLs and headers. The installer rotates the ID when changing the endpoint or
token. Changing tags alone preserves the queue. Restoring old settings can
reactivate pending uploads until pruning after seven days. In-flight requests may
still complete at the original destination.

## Troubleshooting

The Unix release installer needs Bash, curl, tar and either `sha256sum` or `shasum`.
Linux x64 has been tested with Orca Desktop. Only CLI lookup has been simulated
for macOS. Desktop installation on macOS and ARM64 remains unverified.
Orca has [Windows worker support](https://github.com/stablyai/orca/blob/7ed91dcfafe5287ea6f325595ee3ee5b905fdf8a/src/main/plugins/workers/parent-process/plugin-worker-env.ts),
a [native CLI launcher](https://github.com/stablyai/orca/blob/7ed91dcfafe5287ea6f325595ee3ee5b905fdf8a/resources/win32/bin/orca.cmd)
and a shared [worker event API](https://github.com/stablyai/orca/blob/7ed91dcfafe5287ea6f325595ee3ee5b905fdf8a/docs/reference/plugin-host-api.md#events).
The Windows CI job tests both PowerShell installers with local CLI stubs.
Installation with Orca Desktop, console approval and live activity delivery
still require a separate Windows smoke test.
Remote hosts and headless servers are unsupported.

Use `orca-ide` on Linux and `orca` on macOS. On Linux, `/usr/bin/orca` is a
screen reader. The installer rejects that executable and its symlinks. If needed, export
`ORCA_CLI_COMMAND` as a single trusted executable path or command name without
arguments. An invalid override stops installation.

Check `result.plugins` for the key `local.guance-gtrace`.

| Host status                         | What to check                                                                                                       |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `idle` or `running`                 | The plugin is enabled. An idle worker can start on the next event.                                                  |
| `pending` or `needsReconsent: true` | Review the current approval request.                                                                                |
| `disabled`                          | Run `orca-ide plugin enable local.guance-gtrace` and follow the approval prompt, even if `needsReconsent` is false. |
| `errored` or `invalid`              | Check the plugin details in Orca and verify the installed files and host version.                                   |

If delivery stops, check that `enabled` is true in the private configuration.

### Delivery logs

Orca manages recent plugin logs. The plugin writes no separate `.log` file.
`activity.sqlite` stores the delivery queue.

Run the command for your platform. Append `--json` for JSON output.

```bash
# Linux
orca-ide plugin logs local.guance-gtrace

# macOS
orca plugin logs local.guance-gtrace
```

Look for `Startup: ready`. If configuration is unavailable
or disabled, or storage cannot open, fix it and restart the worker. A change
to the queue ID, destination or headers pauses the running worker until you
restore the original settings or restart with the new configuration.

Example worker output for two activities during a receiver outage:

```text
[orca-otel-plugin] INFO agent=orca_lr Startup: ready version=0.1.2
[orca-otel-plugin] WARN agent=orca_lr activity=d20195f6680f executor=codex metrics failed HTTP 503 retry=1/3 delay_ms=1000
[orca-otel-plugin] WARN agent=orca_lr activity=45e8a78e8c61 executor=unknown metrics failed HTTP 503 retry=1/3 delay_ms=1000
```

- Set a distinct, non-secret `resourceAttributes.agent_name` for each instance
  and restart after changing it. The log label defaults to `orca`. Use 1–32
  ASCII characters starting with a letter, followed by letters, digits,
  periods, underscores or hyphens. Unsafe or credential-like labels and
  unavailable configurations produce `agent=unknown`.
- Match `activity` against the first 12 hexadecimal characters of the span's
  `orca.activity.id`. Both signals and their retries share this prefix.
  No new metric dimensions are added.
- On Host API 1.10 or later in the 1.x series, the worker can use the existing
  `agent:read` grant for a single `agents.list` lookup at confirmed completion.
  It passes the event's public `workspaceListId` as the workspace selector.
  A unique terminal, matching state and identical state start are required.
  Conflicting resume IDs disqualify a match. The worker ignores titles and
  task contents. Only `codex` and `antigravity` are recognized. Missing or
  ambiguous evidence, unavailable APIs, saturation (eight outstanding calls)
  and timeouts (100 ms) yield `unknown`. The queue retains only the resulting
  label for attribution. Retries never query a reused terminal. Legacy jobs
  and jobs interrupted during lookup use `unknown`.
- `traces accepted` and `metrics accepted` indicate HTTP acceptance only.
  Verify both signals in the destination to confirm ingestion. Empty 2xx
  responses and valid OTLP acknowledgements are supported. Unexpected bodies
  such as HTML, malformed responses and bodies over 64 KiB count as failures.
- Each activity has independent trace and metric jobs. For example,
  `metrics failed HTTP 503 retry=1/3 delay_ms=1000` schedules the first
  metric retry. Delays are 1, 2 and 4 seconds before eligibility. The worker
  polls every two seconds. Failure counts survive restarts and upgrades.
- `recovered` means a retry was accepted. The fourth failure produces
  `dropped` and removes only that job. Older jobs already at the limit are
  discarded without another request. A lost acknowledgement can still cause
  duplicate delivery.
- Each request contains one span or one data point. A positive OTLP
  `partial_success` rejection count drops that item immediately. A warning
  with zero rejections counts as accepted. Neither response is retried.
- The worker logs up to 256 distinct lines per minute. Identical lines
  and overflow contribute to one `additional=` count at rollover or shutdown.
  This summary has no activity attribution. Logs omit addresses, headers,
  payloads and raw event identifiers.

## Worker dispatches

An enabled plugin discovers supervised Worker dispatches across local Runs
alongside pane activity. An existing enabled configuration needs no changes.
Set `enabled` to `false` to stop both sources. Only enable telemetry on a
desktop where you may monitor all local Runs. Task and report text stay off
by default.

The first enabled activation on an agent status event records a time in
`activity.sqlite` for this destination and queue. That time determines
eligibility, even if the first CLI call fails.

| When a dispatch completes | What happens |
| --- | --- |
| After installation but before first activation | Excluded as history. |
| At or after activation, including work already running | Eligible after the list and details confirm settlement. |
| During a paginated scan | A fresh head or a later history pass can pick it up. |
| While the plugin is stopped | The next activation resumes from the saved time and skips recorded dispatches. |

The event-only worker can be retired after roughly five idle minutes.
Its timer runs only while loaded. Without a later event, recovery can be
delayed indefinitely. The page cursor stays in memory. Restarts scan again
from the head, so repeated short sessions can delay older entries.

The plugin calls the local Desktop CLI with a clean environment and the
host's profile path. It checks for `scope.source=all` on every inventory
page. The active terminal can implicitly bind a Run even in a clean
environment. A bound page, a conflicting Run or partial host errors stop
the pass with a coverage warning. The next pass retries. The plugin avoids
`run-list` because even its concise response includes Run objectives.

Orca can forward `worker-show` to a server or settle a transitional worker.
Before calling it, the plugin requires a current list row with matching
local projection, resource owner, Run, task and dispatch IDs, settled
Worker and dispatch states, and no remote coordinator. It skips transferred
or missing resources because Orca can project a missing host as local.
A released resource with matching ownership still qualifies. The plugin
checks the detail response again. The two calls are not atomic, so the
plugin cannot guarantee that host state stays unchanged between them.
CLI responses can contain unrelated text. The plugin ignores those fields
and never logs or persists the raw response.

On Unix the plugin checks the bundled launcher, the installer's saved
path and standard locations for a trusted
`orca-ide` (Linux) or `orca` (macOS). It rejects writable-by-others launchers
and the Linux screen reader. After a verified Unix install the installer
saves a fallback path in the private `launcher-path` file. `--no-config`
leaves this file unchanged. Windows discovery uses the bundled native
`resources/bin/orca.exe`. No shell command, PATH search or remote selection
is used. Only Linux Desktop discovery has been exercised.

After an agent status change, check the plugin logs.

```bash
orca-ide plugin logs local.guance-gtrace
```

Look for `Worker discovery: all local Runs verified`. An empty list can also
pass this check. If discovery fails, check the matching Desktop CLI,
permissions and local profile. A rate-limited warning explains the failure.
Pane activity and queued deliveries continue.

### Counting activity

The two sources measure different intervals. Filter **both traces and
duration histograms** by `orca.scope` before counting or summing. Use
`worker_dispatch` for supervised work and `pane_activity` for pane occupancy.
A Worker may occupy a pane across several status windows. Neither status
events nor the read-only agent list provide a dispatch ID for an exact join.
The plugin suppresses duplicate pane transitions by pane and timestamp
and deduplicates dispatches by destination, Run and dispatch ID. When both
sources observe a Worker, each keeps its own interval. Never add these
series to estimate total requests or total work.

At the receiver, filter `invoke_agent` by
`orca.scope=worker_dispatch`, group by `orca.run.id`, then inspect
`orca.task.id`, `orca.dispatch.id`, `orca.worker.agent` and `orca.outcome`.
The agent comes from the effective launch settings or is `unknown`.
Follow-ups and retries carry the earlier dispatch fingerprint in
`orca.follow_up_of` and `orca.retry_of_dispatch_id` when supplied.
Each eligible completed, failed or cancelled dispatch yields one duration histogram
point tagged `orca.scope=worker_dispatch`. The span and point measure
`dispatchedAt` through `completedAt`, including startup and waiting.

### Optional Worker text

To migrate from v0.1.2, remove the legacy `workers` block if you need only
metadata. A valid absolute Unix `workers.cli` remains a launcher override.
The optional `workers.contexts` entries still apply only to their exact
dispatches. A legacy `workers.runId` now limits **text authorization**.
It never restricts metadata discovery. Removing it revokes text access,
even if the capture setting remains. Invalid legacy settings are ignored
and cannot authorize content. Restart the plugin after editing settings.

Only if authorized to read and export one Run's tasks and mailbox records,
merge these properties into the existing private settings, substituting
the authorized Run ID.

```json
{
  "captureContent": "worker",
  "workers": { "runId": "run_0123456789ab" }
}
```

Leave `captureContent` at `"none"` otherwise. Both settings are required
for the two additional read-only queries, `task-list` and `inbox`, which
are restricted to that Run. Unrelated records in those responses stay in memory. No messages
are marked as read. A unique task supplies `task.spec` as **input**.
Only a `worker_report` result matching a unique `worker_done` by message ID,
Run, task, dispatch, sender, outcome and body supplies **output**. The
reporter must match the message handle. When the dispatch has an assigned
pane, the sender pane must match it by key or stable UUID leaf. Without an
assigned pane the handles must match exactly. A retry
can replace the task result. Missing or ambiguous reports, errors alone and
reports outside the latest 100 messages leave output absent. The collector
allows a minute after completion for late records. Failed reads defer
collection even after that minute. It never amends an
already queued span. The task description may differ from the actual model
input and the formal report may differ from the final assistant response.

Trace attributes include `input`, `output`, `gtrace.observation.input`,
`gtrace.observation.output`, `gen_ai.input.messages`,
`gen_ai.output.messages`, `input_preview`, `output_preview`, `input_length`,
`output_length` and `orca.input.source` / `orca.output.source` when available.
Before queuing, the plugin masks common secrets, URLs, email addresses and
orchestration IDs, limits each field to 4,096 Unicode code points and omits
source strings over 262,144 UTF-16 units. Previews show up to 160 code points.
Masking cannot recognize every secret. Keep text off for sensitive Runs.
Header values must be strings. Invalid headers pause collection.
Only the trace queue can hold text. At startup and on detected configuration
changes the plugin strips queued text outside the authorized Run and queue,
including leased jobs. Disabling capture or removing Worker settings strips
all pending Worker text. The plugin attempts to abort affected uploads, but
cannot recall bytes already sent or detect changes reverted between checks.

### Correlation and recovery

Dispatch, task and Run keys are stable SHA-256 fingerprints. Each dispatch
starts a separate trace unless its explicit `creatorDispatchId` maps to a
queued or previously recorded Worker span in this Run and destination, or a
trusted initiator supplied a unique W3C context before collection. For the
latter, the initiator must write an entry in `workers.contexts` with the
exact `runId`, `taskId`, `dispatchId` and version 00 `traceparent` in the
private settings. Protect this file. Orca does not supply that context
automatically. Task text, pane reuse, ordering, Run membership, retries and
follow-ups never establish parentage. Unresolved creators fall back to roots
after a bounded wait.

Status events wake discovery. While active, the plugin also reconciles about
15 seconds after each pass, with at least 3 seconds between passes. Each
pass refreshes up to 20 recent `worker-list` entries and advances one
history page of ten across all Runs. Expired cursors restart history on
the next pass. Each new pass requires list evidence before any detail
lookup, including retries. Calls run sequentially with
a four-second timeout and a 4 MiB output limit each. Inaccessible, stale or
inconsistent records may be missed. Identifiers for queued dispatches and
their trace and span IDs persist in `activity.sqlite` until purge, scoped by
Run and destination. The plugin reuses v0.1.2 dispatch keys and pending
signal queues. A new destination starts its own observation period. Trace and
metric jobs use the independent retry limits above. A crash after remote
acceptance can still repeat a delivery.

## Pane signals

The worker listens only to `agent.status.changed`. Each confirmed `working` to
`done` interval produces one orchestration span and one duration measurement.

Chat, Bot and Worker panes expose the same status events. The plugin cannot tell
their roles apart, infer parentage or count user turns. The pane listener collects no prompts,
transcripts, model calls, tool calls or token counts.

Filter on `orca.layer=orchestration` and `agent_runtime=orca`. The `invoke_agent` root represents pane activity, tagged `orca.scope=pane_activity`. It has no parent or execution children. Do not add this workflow to execution-layer request totals. `gen_ai.workflow.duration` is a DELTA histogram in seconds derived from the same interval. Its point attributes are `orca.scope`, `final_status` and `status`. The trace-only `orca.activity.id` is a SHA-256 fingerprint, independent of any session or turn ID.

| Host outcome                    | final_status | Span status | Metric status |
| ------------------------------- | ------------ | ----------- | ------------- |
| success                         | completed    | ok          | completed     |
| failure                         | completed    | error       | error         |
| cancellation, interruption      | cancelled    | error       | error         |
| absent, unconfirmed, superseded | omitted      | omitted     | omitted       |

Failures and cancellations carry bounded `error.type` values. Waiting and blocked time is included. Missing starts, stale events and unconfirmed finishes can cause undercounting. Missed transitions can merge activity on a reused pane. See [evidence and limitations](docs/product-research.md).

## Development

Start with an empty environment, a disposable home directory, separate XDG and Orca data directories and no inherited credentials. Node 24 runs TypeScript tests directly. The only npm dependencies are development dependencies. The installer tests require `sha256sum` and Python 3.9+ for pseudo-terminal checks. Obtain Orca types from the target host.

```bash
case "$(uname -s)" in
  Linux)  cli=${ORCA_CLI_COMMAND:-orca-ide} ;;
  Darwin) cli=${ORCA_CLI_COMMAND:-orca} ;;
esac
"$cli" plugin types . --json
npm ci
npm run check
npm test
"$cli" plugin test . --json
"$cli" plugin check . --json
npm run package -- v0.1.2
(cd dist && sha256sum -c SHA256SUMS)
tmp=$(mktemp -d)
tar -xzf dist/orca-otel-plugin.tar.gz -C "$tmp"
"$cli" plugin validate "$tmp/orca-otel-plugin/plugin" --json
"$cli" plugin inspect "$tmp/orca-otel-plugin/plugin" --json
```

Use the extracted plugin for inspection because Orca rejects symlinks in
`node_modules`. Run synthetic events only on a disposable desktop with a
loopback receiver. Packaging writes both archives, checksums and the checkout's
installers to `dist/` without publishing anything.

### Windows installer regression

Build `dist` first and verify `SHA256SUMS` as above. With Node 24, run the
following from the repository root on a disposable Windows machine. The
test creates a temporary profile, a loopback mirror and a local CLI stub.
The workflow packages on Ubuntu with Bash and GNU tar, then passes the
same verified `dist` to both Windows jobs. Neither packaging nor this test
requires npm dependencies. Each shell runs both an executable and a batch
stub under a profile with a directory junction. Short names are exercised
when available. The test requires no running desktop. On Linux use
`TEST_POWERSHELL=pwsh node --test tests/windows-installer.cjs`.

```powershell
$env:TEST_POWERSHELL = 'powershell.exe'
node --test tests/windows-installer.cjs
$env:TEST_POWERSHELL = 'pwsh.exe'
node --test tests/windows-installer.cjs
```

For a native console smoke test, use an isolated Windows account and disposable
Orca Desktop profile with a loopback collector and synthetic token. Verify
Enter declines with exit 3 and no new configuration. Review the fingerprint
before testing a single affirmative retry. Confirm an enabled plugin and
both signals for a synthetic working-to-done interval. Repeat with the native
launcher and its bundled `.cmd` shim, then uninstall and purge the test data.
