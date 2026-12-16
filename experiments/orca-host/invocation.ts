import { randomUUID } from 'node:crypto'

type Fields = Record<string, unknown>
type Options = { timeoutMs?: number | null; onReply?: (result?: unknown) => void }
type Host = {
  dispatchEchoes: object
  connection: { request(method: string, params: Fields, options: Options): Promise<unknown> }
}
type Attempt = {
  client: string
  sentAt: number
  method: 'start' | 'steer'
  requestId: string
  text?: string
  turn?: string
  acceptedAt?: number
}
type Turn = {
  output?: { itemId: string; receivedAt: number; text?: string }
  items: Set<string>
  end?: { status: string; endedAt: number }
}
type Operation = {
  id: string
  startedAt: number
  endedAt?: number
  clients: Set<string>
  input?: string
  output?: string
}
type Sink = (name: 'agent.invocation.completed', event: Fields) => unknown
const observers = new WeakMap<object, ReturnType<typeof createObserver>>()
const valid = (x: unknown): x is string => typeof x === 'string' && !!x.trim() && x.length <= 256
const time = (x: number) => Number.isSafeInteger(x) && x >= 0
const record = (x: unknown): Fields => (typeof x === 'object' && x !== null ? (x as Fields) : {})

// Only reviewed fixture literals can leave this experiment.
function createObserver(thread: string, sink: Sink, content: boolean, now: () => number) {
  const sessionKey = randomUUID()
  const attempts: Attempt[] = []
  const pending = new Set<Attempt>()
  const turns = new Map<string, Turn>()
  const publishedClients = new Set<string>()
  const emitted = new Set<string>()
  const approved = new Set(['hello', 'more', 'again', 'done', 'user request', 'orca reply'])
  const preview = (x: unknown) =>
    content && typeof x === 'string' && approved.has(x) ? x : undefined
  let operation: Operation | undefined
  let disabled = false

  function flush() {
    if (disabled) return
    for (const [id, turn] of turns) {
      if (!turn.end) continue
      const { endedAt } = turn.end
      if ([...pending].some((a) => a.sentAt <= endedAt)) continue
      const clients = new Set<string>()
      const inputs = []
      let acceptedAt: number | undefined
      for (const a of attempts) {
        if (
          a.turn !== id ||
          a.sentAt > endedAt ||
          publishedClients.has(a.client) ||
          clients.has(a.client)
        )
          continue
        clients.add(a.client)
        const { requestId, method, sentAt, text } = a
        inputs.push({ requestId, method, sentAt, ...(text && { text }) })
        if (a.acceptedAt !== undefined && a.acceptedAt <= endedAt) {
          acceptedAt = Math.min(acceptedAt ?? Infinity, a.acceptedAt)
        }
      }
      const op = operation
      const linked = op && [...clients].every((client) => op.clients.has(client))
      if (linked && op.endedAt === undefined && inputs.length) continue
      turns.delete(id)
      emitted.add(id)
      if (!inputs.length) continue
      for (const client of clients) publishedClients.add(client)
      const sentAt = inputs[0]!.sentAt
      const parent =
        linked &&
        op.endedAt !== undefined &&
        time(op.startedAt) &&
        time(op.endedAt) &&
        op.startedAt <= sentAt &&
        op.endedAt >= endedAt
          ? {
              id: op.id,
              startedAt: op.startedAt,
              endedAt: op.endedAt,
              ...(op.input && { input: op.input }),
              ...(op.output && { output: op.output })
            }
          : undefined
      const output = turn.output
      const event = {
        v: 1,
        agent: 'codex',
        invocationId: randomUUID(),
        sessionKey,
        sentAt,
        ...(acceptedAt !== undefined && { acceptedAt }),
        ...turn.end,
        inputs,
        ...(output && output.receivedAt >= sentAt && output.receivedAt <= endedAt && { output }),
        ...(parent && { parent })
      }
      void Promise.resolve()
        .then(() => sink('agent.invocation.completed', event))
        .catch(() => {})
    }
  }

  return {
    begin(operationId: string, input: string) {
      if (!valid(operationId)) throw new Error('Missing operation ID')
      if (operation || attempts.length) throw new Error('Operation must precede dispatch')
      const op: Operation = {
        id: randomUUID(),
        startedAt: now(),
        clients: new Set(),
        input: preview(input)
      }
      operation = op
      return {
        bind(sourceId: string, client: string) {
          if (sourceId !== operationId || !valid(client)) throw new Error('Invalid binding')
          if (op.endedAt !== undefined || attempts.some((a) => a.client === client))
            throw new Error('Late binding')
          op.clients.add(client)
        },
        finish(output: string) {
          if (op.endedAt !== undefined) return
          op.endedAt = now()
          op.output = preview(output)
          flush()
        }
      }
    },
    sent(method: string, params: Fields) {
      const client = params.clientUserMessageId
      if (
        disabled ||
        thread !== params.threadId ||
        !valid(client) ||
        (method !== 'turn/start' && method !== 'turn/steer')
      )
        return
      if (attempts.length >= 256) {
        disabled = true
        return
      }
      const blocks = params.input
      const block = content && Array.isArray(blocks) && blocks.length === 1 ? record(blocks[0]) : {}
      const a: Attempt = {
        client,
        sentAt: now(),
        method: method === 'turn/start' ? 'start' : 'steer',
        requestId: randomUUID(),
        text: block.type === 'text' ? preview(block.text) : undefined
      }
      if (!time(a.sentAt)) return
      attempts.push(a)
      pending.add(a)
      return (answer: unknown, at: number | undefined) => {
        if (!pending.delete(a)) return
        const reply = record(answer)
        const id = record(reply.turn).id ?? reply.turnId
        if (
          valid(id) &&
          (!('threadId' in reply) || reply.threadId === thread) &&
          (a.method === 'start' || params.expectedTurnId === id)
        ) {
          a.turn = id
          if (at !== undefined && time(at) && at >= a.sentAt) a.acceptedAt = at
        }
        flush()
      }
    },
    now,
    live(method: string, params: Fields, at: number) {
      if (
        disabled ||
        !time(at) ||
        params.threadId !== thread ||
        (!pending.size && !attempts.some((a) => a.turn && !emitted.has(a.turn)))
      )
        return
      const terminal = method === 'turn/completed'
      const data = record(terminal ? params.turn : params.item)
      const id = terminal ? data.id : params.turnId
      if (!valid(id) || emitted.has(id)) return
      if (terminal) {
        if (
          data.status !== 'completed' &&
          data.status !== 'failed' &&
          data.status !== 'interrupted'
        )
          return
      } else if (
        method !== 'item/completed' ||
        data.type !== 'agentMessage' ||
        data.phase !== 'final_answer' ||
        !valid(data.id)
      )
        return
      if (!turns.has(id) && turns.size + emitted.size >= 256) {
        disabled = true
        return
      }
      const turn: Turn = turns.get(id) ?? { items: new Set() }
      if (turn.end) return
      turns.set(id, turn)
      if (terminal) {
        turn.end = { endedAt: at, status: String(data.status) }
        flush()
      } else if (valid(data.id) && !turn.items.has(data.id) && turn.items.size < 64) {
        turn.items.add(data.id)
        const text = content && preview(data.text)
        turn.output = { itemId: randomUUID(), receivedAt: at, ...(text && { text }) }
      }
    }
  }
}

export function attachSynthetic(
  key: object,
  thread: string,
  sink: Sink,
  content = false,
  now = Date.now
) {
  if (!valid(thread) || observers.has(key)) throw new Error('Invalid acquisition')
  const observer = createObserver(thread, sink, content === true, now)
  observers.set(key, observer)
  return {
    begin: observer.begin,
    detach: () => {
      if (observers.get(key) === observer) observers.delete(key)
    }
  }
}

function safely<T>(fn: () => T) {
  try {
    return fn()
  } catch {
    return undefined
  }
}

export function observedRequest(host: Host, method: string, params: Fields, options: Options) {
  const observer = observers.get(host.dispatchEchoes)
  const settle = safely(() => observer?.sent(method, params))
  if (!settle || !observer) return host.connection.request(method, params, options)
  let at: number | undefined
  try {
    const response = host.connection.request(method, params, {
      ...options,
      onReply(reply) {
        at = safely(observer.now)
        options.onReply?.(reply)
      }
    })
    void response.then(
      (answer) => safely(() => settle(answer, at)),
      () => safely(() => settle(undefined, undefined))
    )
    return response
  } catch (error) {
    safely(() => settle(undefined, undefined))
    throw error
  }
}

export function observeLive(key: object, method: string, params: unknown, at: number) {
  safely(() => observers.get(key)?.live(method, record(params), at))
}
