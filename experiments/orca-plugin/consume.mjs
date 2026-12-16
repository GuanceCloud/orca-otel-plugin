import { createServer } from "node:http";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { encodeTrace, send } from "../../src/export.ts";
import { consumer } from "./invocation.mjs";

async function run() {
  if (process.env.ORCA_INVOCATION_EXPERIMENT !== "1") {
    process.stdin.resume();
    return;
  }
  if (
    process.env.NODE_USE_ENV_PROXY === "1" ||
    process.env.NODE_OPTIONS?.includes("--use-env-proxy") ||
    process.execArgv.includes("--use-env-proxy")
  )
    throw Error("Proxy mode unsupported");
  const { default: proto } =
    await import("../../node_modules/@opentelemetry/otlp-transformer/build/src/generated/root.js");
  const { ExportTraceServiceRequest } =
    proto.opentelemetry.proto.collector.trace.v1;
  // Decode only the exact request currently being sent by this process.
  let pending;
  const server = createServer(async (req, res) => {
    const bytes = pending;
    if (
      !bytes ||
      req.method !== "POST" ||
      req.url !== "/v1/traces" ||
      req.headers["content-type"] !== "application/x-protobuf" ||
      req.headers["content-length"] !== String(bytes.length)
    ) {
      return res.writeHead(400).end();
    }
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      if (pending !== bytes || !body.equals(bytes)) throw Error();
      pending = undefined;
      const [span] =
        ExportTraceServiceRequest.decode(body).resourceSpans[0].scopeSpans[0]
          .spans;
      const hex = (b) => Buffer.from(b ?? []).toString("hex");
      process.stdout.write(
        JSON.stringify({
          name: span.name,
          traceId: hex(span.traceId),
          spanId: hex(span.spanId),
          parentSpanId: hex(span.parentSpanId) || undefined,
          startTimeUnixNano: String(span.startTimeUnixNano),
          endTimeUnixNano: String(span.endTimeUnixNano),
          statusCode: span.status.code,
          attributes: Object.fromEntries(
            span.attributes.map((a) => [a.key, a.value.stringValue]),
          ),
        }) + "\n",
      );
      res.writeHead(200).end();
    } catch {
      res.writeHead(400).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const config = {
      enabled: true,
      endpoint: "http://127.0.0.1:" + server.address().port,
      tracePath: "v1/traces",
    };
    const consume = consumer(async (span) => {
      pending = encodeTrace(span, config);
      const receipt = await send("traces", pending, config);
      if (receipt.kind !== "accepted" || pending) throw Error();
    }, process.env.ORCA_INVOCATION_PREVIEW === "1");
    for await (const line of createInterface({ input: process.stdin })) {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      await consume(event);
    }
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

run().catch(() => {
  console.error("Invocation experiment failed");
  process.exitCode = 1;
});
