import { createHmac, randomBytes } from "node:crypto";

const id = (x) => typeof x === "string" && /^\S{1,256}$/u.test(x);
const time = (x) => Number.isSafeInteger(x) && x >= 0 && x <= 18446744073709;
const between = (x, a, b) => time(x) && a <= x && x <= b;

function valid(e) {
  if (
    e?.v !== 1 ||
    e.agent !== "codex" ||
    !id(e.sessionKey) ||
    !id(e.invocationId) ||
    !["completed", "failed", "interrupted"].includes(e.status) ||
    !time(e.sentAt) ||
    !time(e.endedAt) ||
    e.sentAt >= e.endedAt ||
    (e.acceptedAt !== undefined &&
      !between(e.acceptedAt, e.sentAt, e.endedAt)) ||
    !Array.isArray(e.inputs) ||
    !e.inputs.length ||
    e.inputs.length > 256 ||
    e.inputs[0]?.sentAt !== e.sentAt
  )
    return false;
  const seen = new Set();
  for (const r of e.inputs) {
    if (
      !id(r?.requestId) ||
      seen.has(r.requestId) ||
      !["start", "steer"].includes(r.method) ||
      !between(r.sentAt, e.sentAt, e.endedAt)
    )
      return false;
    seen.add(r.requestId);
  }
  return (
    e.output === undefined ||
    (id(e.output?.itemId) && between(e.output.receivedAt, e.sentAt, e.endedAt))
  );
}

// Synthetic fixtures only. Suppress the entire value on suspicious content.
function preview(value) {
  if (typeof value !== "string" || !value.trim()) return;
  if (
    value.length > 4096 ||
    /[^\p{L}\p{N} .,!?，。！？'\-\n]|bearer|password|token|secret|authorization|cookie|api[ -]?key|sk-|private|context|image|[a-z0-9]{24}/iu.test(
      value,
    )
  )
    return "[redacted]";
  return Array.from(value.trim()).slice(0, 128).join("");
}

function messages(fields, direction, values) {
  const texts = values.map(preview).filter(Boolean);
  if (!texts.length) return;
  const role = direction === "input" ? "user" : "assistant";
  fields["gen_ai." + direction + ".messages"] = JSON.stringify(
    texts.map((content) => ({
      role,
      parts: [{ type: "text", content }],
    })),
  );
  const summary = Array.from(texts.join("\n")).slice(0, 256).join("");
  fields[direction + "_preview"] = summary;
  fields["gtrace.observation." + direction] = summary;
}

export function consumer(deliver, allowPreview) {
  const key = randomBytes(32);
  const hash = (...parts) =>
    createHmac("sha256", key).update(JSON.stringify(parts)).digest("hex");
  const sent = new Set();
  const operations = new Map();
  return async (e) => {
    if (!valid(e)) return;
    const session = hash("session", e.sessionKey);
    const child = hash("turn", session, e.invocationId);
    if (sent.has(child)) return;
    const p = e.parent;
    const operation = id(p?.id) ? hash("operation", p.id) : undefined;
    const known = operations.get(operation);
    const linked =
      operation &&
      (!known || (known.start === p.startedAt && known.end === p.endedAt)) &&
      time(p.startedAt) &&
      time(p.endedAt) &&
      p.startedAt <= e.sentAt &&
      p.endedAt >= e.endedAt;
    const root = linked ? operation : child;
    const traceId = root.slice(0, 32);
    const span = (identity, agent, start, end) => ({
      traceId,
      spanId: identity.slice(32, 48),
      start: BigInt(start) * 1000000n,
      end: BigInt(end) * 1000000n,
      statusCode: 0,
      fields: {
        "gen_ai.operation.name": "invoke_agent",
        "gen_ai.agent.name": agent,
        "orca.scope": "agent_invocation",
        "gen_ai.conversation.id": session,
        session_id: session,
      },
    });
    if (linked && !known) {
      const parent = span(root, "Orca", p.startedAt, p.endedAt);
      if (allowPreview) {
        messages(parent.fields, "input", [p.input]);
        messages(parent.fields, "output", [p.output]);
      }
      await deliver(parent);
      operations.set(root, { start: p.startedAt, end: p.endedAt });
    }
    const call = span(child, "Codex", e.sentAt, e.endedAt);
    if (linked) call.parentSpanId = root.slice(32, 48);
    const ok = e.status === "completed";
    call.statusCode = ok ? 1 : 2;
    Object.assign(call.fields, {
      status: ok ? "ok" : "error",
      final_status: e.status === "interrupted" ? "cancelled" : "completed",
      "orca.outcome": e.status,
      ...(!ok && { "error.type": "codex." + e.status }),
    });
    if (allowPreview) {
      messages(
        call.fields,
        "input",
        e.inputs.toSorted((a, b) => a.sentAt - b.sentAt).map((r) => r.text),
      );
      messages(call.fields, "output", [e.output?.text]);
    }
    await deliver(call);
    sent.add(child);
  };
}
