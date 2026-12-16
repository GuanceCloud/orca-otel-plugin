# Synthetic invocation receiver

Orca 1.4.299 does not expose `agent.invocation.completed`. This standalone
experiment accepts its proposed v1 payloads as JSON lines. Use only synthetic,
already filtered host fixtures. The host must confirm request ownership,
deduplicate client messages, select only an explicit final answer and supply
a globally unique operation ID with actual bounds for any parent. Never pipe
provider records or private context here.

After the development setup in the repository README, run in a disposable
environment with Node 24 and the locked development dependencies. Substitute
the host fixture generator's stdout for the here-document to test both ends.
The two switches apply independently on the consumer side. The host must also
opt in before emitting synthetic previews.

```bash
d=$(mktemp -d)
mkdir -m700 "$d/run"
sandbox() {
  env -i HOME="$d" XDG_CONFIG_HOME="$d/config" XDG_DATA_HOME="$d/data" \
    XDG_RUNTIME_DIR="$d/run" XDG_CACHE_HOME="$d/cache" CODEX_HOME="$d/codex" \
    ORCA_USER_DATA_DIR="$d/orca" ORCA_BACKGROUND_LAUNCH=1 \
    PATH="$(dirname "$(command -v node)"):/usr/bin:/bin" "$@"
}
sandbox node --test tests/invocation.mjs
sandbox ORCA_INVOCATION_EXPERIMENT=1 ORCA_INVOCATION_PREVIEW=1 \
  node experiments/orca-plugin/consume.mjs <<'JSON'
{"v":1,"agent":"codex","invocationId":"inv-1","sessionKey":"sess-1","sentAt":1000,"acceptedAt":1010,"endedAt":1600,"status":"completed","inputs":[{"requestId":"req-1","method":"start","sentAt":1000,"text":"hello"},{"requestId":"req-2","method":"steer","sentAt":1200,"text":"more"}],"output":{"itemId":"item-1","receivedAt":1500,"text":"done"},"parent":{"id":"op-1","startedAt":900,"endedAt":1700,"input":"user request","output":"orca reply"}}
JSON
```

Without the experiment switch the CLI drains stdin silently. Without preview
it omits all content attributes. Preview suppresses suspicious values and
clips each text to 128 code points and each summary to 256. This heuristic
cannot sanitize arbitrary real data. The CLI ignores endpoint overrides and
uses the plugin encoder and sender with a temporary 127.0.0.1 receiver.
Stdout contains one decoded span per line with hex IDs and decimal nanosecond
strings. Diagnostics omit input and receiver details.

Expect one Orca root (900–1700 ms) and one Codex child (1000–1600 ms) sharing
a trace. The child's parentSpanId matches the root spanId. The parent status
is unset because v1 only specifies the child outcome. Missing or inconsistent
parent evidence leaves a standalone call. Each process uses ephemeral HMAC
IDs and in-memory deduplication for a finite fixture stream. There is no
persistent replay, metric, tool or token export in this experiment. The
installed worker retains its original status subscription and retry queues.
