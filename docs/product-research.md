# Orca orchestration telemetry research

## Scope and evidence

Linux Desktop 1.4.299, 2026-12-15. Target repository GuanceCloud/orca-otel-plugin. Sources are Orca's bundled orca-plugin-authoring events, manifest, host and CLI references, generated orca/host and orca/worker declarations, an earlier sanitized structured Chat experiment and the [GTrace AI conventions](https://github.com/GuanceCloud/guance-gtrace-ai-semantic-conventions/tree/main/docs/zh) for agents, traces and metrics.

## Capabilities and sources

Manifest v2 enables a trusted-worker with agent:read. The sole subscription is agent.status.changed. The host dispatches an observation, without a synchronous prompt or tool decision. No launch, prompt, terminal, tool or history hooks are installed. Delivery order, replay and exactly-once delivery are undocumented. Deactivation can wait up to two seconds.

A prior structured Chat sample received eight working notifications and one done/success. The sessionId matched the underlying thread, and terminalId was missing. No launch, prompt or tool hooks were observed in that chat. The public payload supplies no run, task, dispatch, creator, role or Orca turn ID. Agent lists may contain titles or message excerpts. Worker process accounting and dispatch results have separate lifetimes. No CLI snapshots, private databases, provider logs or transcripts are queried by this plugin. The installation CLI is separate from event processing.

## Identity and lifecycle

| Evidence | Model | Export |
| --- | --- | --- |
| paneKey | hash used to separate pane streams | only inside the activity fingerprint |
| mainAgent.stateStartedAt, receivedAt | transition time in milliseconds, sanity checked against receipt | nanosecond timestamps |
| working | first observed start after a boundary | no standalone export |
| blocked, waiting, resumed working | keep original start | included in elapsed time |
| done and agreeing main agent state with explicit outcome | interval end | independent invoke_agent and gen_ai.workflow.duration |
| ambiguous done | close the window without export | none |

No timestamp proximity matching. Provider sessionId, title, workspace, terminal identifiers, prompt and tool details are ignored. No parentSpanId or session alias is constructed. The name invoke_agent follows the workflow convention within the Orca resource. This measures a pane transition interval with a main-agent outcome. Neither the identity of a user request nor its exact boundaries are available. Internal activities such as title generation cannot be classified if projected identically. The plugin cannot distinguish a Bot from an ordinary Chat or a Worker from its creator. Their tests exercise identical status shapes under distinct synthetic pane keys.

## Execution signals deliberately excluded

There is no evidence for per-call provider, model, token, cache, reasoning, TTFT, message, skill, tool or subagent boundaries. No llm, assistant, tool or skill spans are emitted. The execution metrics gen_ai.agent.operation.count, gen_ai.agent.operation.duration and gen_ai.client.token.usage are explicitly excluded. The workflow histogram uses the standard second buckets and no session tags. The failure mapping uses completed for an ended activity with an error span, preserving cancellation separately.

## Architecture and recovery

The orchestrator uses native events, a private SQLite database for sanitized state and a minimal OTLP/HTTP protobuf writer. This keeps the worker independent of npm and host SDK versions. A separate generated OpenTelemetry decoder validates the wire format. Only small local state operations run on the worker event handler. Network requests are asynchronous, time limited to 100–5000 ms and never follow redirects.

SQLite serializes updates. A high-water mark per pane drops duplicate and older transitions. Equal timestamps cannot distinguish two transitions. A transaction closes an interval and inserts one job per signal. An atomic 30-second lease protects each HTTP upload. Success deletes only that signal's job. Failed jobs back off from one second to five minutes. The worker drains on startup, after done and every two seconds while running. Orca may start the worker lazily. No delivery occurs while it is stopped. State expires after seven days by last touch or queue creation. Restart before a terminal event preserves an observed start. Long gaps, missing events, late outcomes and clock changes can lose or conflate windows. Replays beyond retention, crash after remote acceptance or timeout after acceptance can duplicate delivery. This is not an exactly-once transport.

## Installation and verification

The Unix installer uses Orca's local folder trust flow and stores its private configuration and state outside the plugin content. It leaves host registry management to Orca. Only the Linux desktop was exercised. The headless runtime reported that plugin services were unavailable.

- tests/activity.mjs covers synthetic status streams, no identity, stale events, consecutive windows, two database connections, expired leases, disabled configuration, HTTP failures across restart, privacy and protobuf decoding.
- tests/installer.mjs uses a fake host and loopback release mirrors. tests/worker.test.ts uses Orca's official mock.
- A disposable desktop with an empty HOME accepted a manually approved worker, delivered synthetic dev events and exported both protobuf signals to loopback. Installation, same-version reinstall, upgrade from a synthetic 0.0.9 build, disable, enable and uninstall were exercised on that host. Twelve dev events across three test panes (working, waiting, done, repeated done) produced three roots and three histograms with the expected outcomes.
- Actual Chat, Bot and Worker end-to-end sessions were not run in this implementation. Provider accounts, a live GTrace endpoint, a production collector, Windows and macOS remain unverified.
