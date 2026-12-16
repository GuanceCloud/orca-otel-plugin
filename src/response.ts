// Both export responses contain only partial_success. Never expose receiver text.
type Receipt = "accepted" | "warning" | "rejected";
function invalid(): never {
  throw Error("Invalid export response");
}

function protobuf(bytes: Buffer): Receipt {
  let offset = 0;
  function integer() {
    let value = 0n;
    for (let shift = 0n; shift <= 63n; shift += 7n) {
      const b = bytes[offset++];
      if (b === undefined || (shift === 63n && b > 1)) invalid();
      value |= BigInt(b & 127) << shift;
      if (b < 128) return value;
    }
    return invalid();
  }
  function end() {
    const size = Number(integer());
    if (size > bytes.length - offset) invalid();
    return offset + size;
  }
  if (integer() !== 10n || end() !== bytes.length) invalid();
  let rejected = false,
    warning = false;
  while (offset < bytes.length) {
    switch (integer()) {
      case 8n:
        const count = integer();
        if (count > 0x7fffffffffffffffn) invalid();
        rejected = rejected || count > 0n;
        break;
      case 18n: {
        const next = end();
        new TextDecoder("utf-8", { fatal: true }).decode(
          bytes.subarray(offset, next),
        );
        warning = warning || next > offset;
        offset = next;
        break;
      }
      default:
        invalid();
    }
  }
  return rejected ? "rejected" : warning ? "warning" : "accepted";
}

function json(bytes: Buffer, traces: boolean): Receipt {
  const data = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(bytes),
  );
  if (!data || typeof data !== "object" || Array.isArray(data)) invalid();
  if (!Object.keys(data).length) return "accepted";
  const part = data.partialSuccess;
  if (
    Object.keys(data).length !== 1 ||
    !part ||
    typeof part !== "object" ||
    Array.isArray(part)
  )
    invalid();
  const key = traces ? "rejectedSpans" : "rejectedDataPoints";
  if (Object.keys(part).some((k) => k !== key && k !== "errorMessage"))
    invalid();
  const count = part[key] === undefined ? 0 : part[key];
  if (
    !(Number.isSafeInteger(count) && count >= 0) &&
    !(
      typeof count === "string" &&
      /^\d{1,19}$/.test(count) &&
      BigInt(count) <= 0x7fffffffffffffffn
    )
  )
    invalid();
  if ("errorMessage" in part && typeof part.errorMessage !== "string")
    invalid();
  return Number(count)
    ? "rejected"
    : part.errorMessage
      ? "warning"
      : "accepted";
}

export async function receipt(response: Response, traces: boolean) {
  const chunks: Buffer[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  if (!reader) return "accepted";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > 65536) {
      await reader.cancel();
      return "invalid_response";
    }
    chunks.push(Buffer.from(value));
  }
  if (!size) return "accepted";
  const type = response.headers
    .get("content-type")
    ?.split(";")[0]
    ?.trim()
    .toLowerCase();
  const bytes = Buffer.concat(chunks);
  try {
    if (type === "application/json") return json(bytes, traces);
    if (type === "application/x-protobuf" || type === "application/protobuf")
      return protobuf(bytes);
  } catch {
    /* Malformed acknowledgement. */
  }
  return "invalid_response";
}
