# Orca orchestration telemetry research

## Scope and evidence

Linux Desktop 1.4.299, updated 2026-12-18 for the native activity candidate. See the [plugin repository](../README.md) for installation instructions. Sources are Orca's bundled orca-plugin-authoring events, manifest, host and CLI references, generated orca/host and orca/worker declarations, an earlier sanitized structured Chat experiment and the [GTrace AI conventions](https://github.com/GuanceCloud/guance-gtrace-ai-semantic-conventions/tree/main/docs/zh) for agents, traces and metrics.

## Capabilities and sources

Manifest v2 enables a trusted-worker with agent:read. The agent.status.changed event defines window boundaries. Two synchronous hooks observe terminal attempts through agent.launch.before and agent.prompt.before. Both handlers return without rewriting or denying a request. The host passes command, environment and prompt data, which the plugin ignores. Structured routes may bypass both hooks. The runtime installs no tool or history handlers. Delivery order, replay and exactly-once delivery are undocumented. Deactivation can wait up to two seconds.

A prior structured Chat sample received eight working notifications and one done/success. The sessionId matched the underlying thread, and terminalId was missing. No launch, prompt or tool hooks were observed in that chat. The public payload supplies no run, task, dispatch, creator, role or Orca turn ID. Agent lists may contain titles or message excerpts. Worker process accounting and dispatch results have separate lifetimes. The pane handler never queries the CLI. The separate dispatch poller uses public local CLI projections. Neither reads private host databases, provider logs or transcripts.

## Identity and lifecycle

| Evidence | Model | Export |
| --- | --- | --- |
| paneKey | hash used to separate pane streams | only inside the activity fingerprint |
| mainAgent.stateStartedAt, receivedAt | transition time in milliseconds, sanity checked against receipt | nanosecond timestamps |
| working | first observed start after a boundary | no standalone export |
| blocked, waiting, resumed working | keep original start | included in elapsed time |
| done and agreeing main agent state with explicit outcome | interval end | gen_ai.workflow.duration, plus independent invoke_agent for a known executor or task observation |
| ambiguous done | close the window without export | none |

A one-use terminal hint can annotate a fresh window within five seconds. It cannot prove acceptance, role or causality. A workspace-scoped agents.list lookup at working and an optional refresh after 1.1 seconds provide executor and task observations. A completion lookup can fill in missing executor evidence. A match requires one terminal with the same state and timestamp and no conflicting resume IDs. Task titles, prompts, commands and environment variables are never inspected. The plugin stores enum values and a launch flag, discarding raw workspace, terminal and session IDs. Only an explicit null task indicates absence at the snapshot. Conflicts yield unknown. Host caching can obscure short assignments or briefly retain an earlier task. No parentSpanId or session alias is constructed. The name invoke_agent follows the workflow convention within the Orca resource. This measures a pane transition interval with a main-agent outcome. Neither the identity of a user request nor its exact boundaries are available. Internal activities such as title generation cannot be classified if projected identically. Pane events alone cannot distinguish a Bot from an ordinary Chat or a Worker from its creator. Their tests exercise identical status shapes under distinct synthetic pane keys.

## Execution signals deliberately excluded

There is no evidence for per-call provider, model, token, cache, reasoning, TTFT, message, skill, tool or subagent boundaries. No llm, assistant, tool or skill spans are emitted. The execution metrics gen_ai.agent.operation.count, gen_ai.agent.operation.duration and gen_ai.client.token.usage are explicitly excluded. The workflow histogram uses the standard second buckets and no session tags. The failure mapping uses completed for an ended activity with an error span, preserving cancellation separately.

## Architecture and recovery

The orchestrator uses native events, a private SQLite database for sanitized state and a minimal OTLP/HTTP protobuf writer. This keeps the worker independent of npm and host SDK versions. A separate generated OpenTelemetry decoder validates the wire format. Only small local state operations run on the worker event handler. Network requests are asynchronous, time limited to 100–5000 ms and never follow redirects.

SQLite serializes updates. A high-water mark per pane drops duplicate and older transitions. Equal timestamps cannot distinguish two transitions. A transaction closes an interval and queues the duration metric. It also queues a trace if either executor or task observation is known. During a completion lookup these jobs wait up to 150 ms. A timely executor match can add the trace atomically before release. If the process stops, the held jobs become eligible at the deadline. Previously queued signals keep their retry state. An atomic 30-second lease protects each HTTP upload. Success deletes only that signal's job. Each signal independently retries transient failures after 1, 2 and 4 seconds, then drops the exhausted job. Legacy Worker dispatch payloads are cleared on activation and cannot be claimed. The worker drains on startup, after done and every two seconds while running. Orca keeps approved hook workers warm. No delivery occurs while it is stopped. State expires after seven days by last touch or queue creation. Restart before a terminal event preserves an observed start. Long gaps, missing events, late outcomes and clock changes can lose or conflate windows. Replays beyond retention, crash after remote acceptance or timeout after acceptance can duplicate delivery. This is not an exactly-once transport.

## Native candidate verification

Before the pane filtering change, an isolated Linux Desktop 1.4.299 profile accepted the local archive after approval, preserved configuration on reinstall and removed the plugin. Development loading of the same extracted plugin and synthetic working, waiting and done events yielded one root span and one duration point on a loopback receiver. The synthetic events omitted a terminal ID. Both observations were unknown. Tests with mocked workspace snapshots cover task presence and executor attribution. Live Worker coverage remains unverified.

## Installation and verification

The Unix installer uses Orca's local folder trust flow and stores its private configuration and state outside the plugin content. It leaves host registry management to Orca. Only the Linux desktop was exercised. The headless runtime reported that plugin services were unavailable.

- tests/activity.mjs covers synthetic status streams, no identity, stale events, consecutive windows, two database connections, expired leases, disabled configuration, HTTP failures across restart, privacy and protobuf decoding.
- tests/installer.mjs uses a fake host and loopback release mirrors. tests/worker.test.ts uses Orca's official mock.
- Before pane filtering, a disposable desktop with an empty HOME accepted a manually approved worker, delivered synthetic dev events and exported both protobuf signals to loopback. Installation, same-version reinstall, upgrade from a synthetic 0.0.9 build, disable, enable and uninstall were exercised on that host. Twelve dev events across three test panes (working, waiting, done, repeated done) produced three roots and three histograms with the expected outcomes.
- Actual Chat, Bot and Worker end-to-end sessions were not run in this implementation. Provider accounts, a live GTrace endpoint, a production collector, Windows and macOS remain unverified.

## Connector interoperability

The Linux desktop test used Connector edfef8e with an isolated HOME and HTTP loopback OSS mirror. The initial installer returned 3 for trust review and Connector returned 1. Manual approval followed by Connector install, status, update and removal succeeded. The configuration compared byte for byte across a same-version update. A real disabled plugin reported needsReconsent=false even when enabling required approval. A CLI fixture with needsReconsent=true produced an explicit Connector approval hint.

The removal matrix in README.md includes synthetic pending jobs, placeholder SQLite sidecars and a separate unrelated file. Before queue isolation, reactivation after Connector configuration removal retried two retained signals. Installer-created queue IDs and destination scoping now separate retained windows and unsent data. In the repeated test the old pair stayed queued while a new interval delivered one pair. Full installer purge after host removal preserved the unrelated file. Linux CLI selection and explicit shim behavior were tested locally. macOS lookup was simulated.

The destination regression uses two loopback HTTP receivers, a CLI stub, the real installer configuration merge, and the native worker module in Node. Two signals fail on the original endpoint. After changing only the endpoint a new pair fails on the second receiver. Editing only X-Token in the retained file isolates both old pairs, even without a queueId change. The next Trace succeeds and its Metric fails. A --no-config update preserves file bytes and retries just that Metric. The test makes all retries eligible and checks payloads and SQLite bytes for synthetic credentials. The token is required in the private configuration and HTTP authentication header.


## Desktop discovery on 1.4.299

The host starts approved hook workers and exempts them from ordinary idle
reaping. The CLI restart command can leave one idle until another event.
The installer therefore verifies the running version and writes configuration
after approval. The worker watches for that write and scope changes. Disabling
or removing the plugin cancels its reads and timers. No detached observer is
started. Desktop startup reopens the same private queue and cutoff.

The bundled CLI runs without inherited caller, terminal, pairing or launcher
overrides. Each local read has a ten-second deadline and 4 MiB limit.
The poller refreshes the first worker-list page and advances through history.
If the CLI infers a bound terminal, the plugin uses concise run-list IDs and
explicit worker-list --run pages. It never uses that caller as the creator.
It validates scope, pagination, terminal states, local custody and projection
before requesting dispatch-show without a preamble. A matching creator,
depth and dispatch authorize task-list limited to the Run and terminal status
with --brief. Only then does it verify worker-show. Starting, stopping and
federated Workers can have reconciliation effects on that command and are
excluded before lookup. Public responses can contain unrelated fields.
Task text, reports, terminal content and provider data are ignored.

The existing operation and dispatch tables enforce ownership across legacy
and desktop observers. A verified task supplies the root interval, independent
of the child's end. Trace and metric uploads retain separate leases. Only
the latest dispatch is visible through dispatch-show. A missing resource,
ambiguous identity, zero duration, superseded task or expired projection
can prevent recovery. A Desktop restart can recover eligible settled work
once its evidence is visible again.

A disposable Linux Desktop loaded the plugin on fresh installation and
upgrade from 0.1.4. The inventory was empty. tests/discovery.mjs uses
synthetic CLI projections and loopback protobuf delivery. Live supervised
dispatch, macOS and Windows Desktop remain separate acceptance checks.
