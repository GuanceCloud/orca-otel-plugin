# Structured Codex invocation experiment

Orca 1.4.299 does not publish `agent.invocation.completed`. This prototype tests a proposed v1 snapshot in a synthetic host. It registers no plugin permission, sends no network traffic from the bridge and leaves the installed application untouched. The plugin baseline is `7a5645754a9f1291452e8ee9ea02259b719d3fe4`. The source fixture is stablyai/orca v1.4.299 at `b6a24704a9b6c1449045e8c37a91cd07b0c4f848`.

## Reproduce with Node 24 on Linux

From the repository root, use the following commands. The first command uses gh for ten pinned source files only. Pass an existing pristine source directory to verify.sh to run offline. The script checks SHA-256 digests, applies orca.patch in a temporary copy, places invocation.ts in src/main/codex/structured/ alongside the two patched subdirectories, then runs both suites in an empty environment. Both the patch and the companion file are required.

```sh
bash experiments/orca-host/verify.sh
h=$(mktemp -d)
env -i PATH="$(dirname "$(command -v node)"):/usr/bin:/bin" HOME="$h" \
  XDG_CONFIG_HOME="$h/config" XDG_DATA_HOME="$h/data" XDG_CACHE_HOME="$h/cache" \
  XDG_STATE_HOME="$h/state" ORCA_USER_DATA_DIR="$h/orca" ORCA_BACKGROUND_LAUNCH=1 \
  CODEX_HOME="$h/codex" CLAUDE_CONFIG_DIR="$h/claude" \
  node experiments/orca-host/emit.mjs
```

The emitter runs a synthetic operation with a virtual millisecond clock and a mock connection. It writes one JSON payload to stdout with fresh UUIDs. The event name is passed separately to the dedicated sink. The orchestration operation opens before dispatch, binds each client ID under its operation ID and closes after the terminal notification. The parent ID is a fresh alias for this operation. No parent is inferred from a dispatch name, a session identifier or timing. One observer models one acquisition and at most one explicit enclosing operation.

## Evidence and limits

- upstream.mjs executes hash-checked TypeScript function slices using Node's type stripping. Chat enters CodexStructuredSessionAdapter.dispatch directly. Bot uses deliver and botMessageBody. Worker uses sendChatTask and chatTaskOperationId. Both traverse sendAgentTurn and sendStructuredSessionTurn. The synthetic host verifies the operation ID and binds the generated client ID before adapter dispatch. The operation lifetime in this harness is synthetic. A native dispatch ID alone cannot establish that lifetime.
- All three exercise dispatchCodexTurn, startCodexTurn, steerCodexTurn, turnInputFor and codexAcquisitionNotificationHandler. The harness substitutes admission, settings, skill selection, storage, mutation construction, delivery, relay replay flag, transport and downstream processing. It bypasses the UI, real bot and worker launch, queue, session acquisition and permission system. It uses no provider history or hook.
- observedRequest stamps the request call after mapping. This does not measure transport writes. Only successful replies with explicit matching turn identity establish membership. The first applicable reply callback supplies acceptedAt. A callback after terminal receipt cannot extend the turn. Unnamed replies, rejections and timeouts do not establish ownership. A failed or interrupted turn still requires an explicit turn/completed status.
- Only live item/completed agentMessage items with an ID and final_answer phase qualify. The last distinct qualifying item before the terminal is retained. Missing phase or ID leaves output absent. The handler skips relay replay before retry buffering. A thread-scoped observer waits for outstanding attempts sent by the terminal time, preserves send order and deduplicates confirmed client IDs. Missing settlements or an unclosed bound operation can suppress delivery. There is no durable recovery. A new acquisition gets a new session alias. The experiment stops collecting after 256 attempts or turn slots and retains at most 64 distinct finals per turn.
- The patch has no production subscriber. Only tests and the emitter call attachSynthetic with a dedicated callback keyed by the acquisition's dispatchEchoes object. Content defaults off. Explicit synthetic opt-in allows only six fixed literals and single text input blocks. Mixed input, images, paths and arbitrary text are omitted. No raw IDs are exported. This allowlist is suitable only for controlled fixtures. Real deployment would require a separately approved capability, verified provenance before private context is merged, lifecycle and revocation handling, and a typed public event contract with a restricted delivery channel.
- The source checks do not build Electron or run the upstream pnpm gate. They do not establish that live Codex always supplies phase, that a real host exposes a spanning operation, or that any production plugin receives this event. No installed profile, desktop, remote host or mobile client is exercised.
