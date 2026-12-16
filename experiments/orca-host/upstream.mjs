import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setImmediate as drain } from 'node:timers/promises'

const base = 'src/main/codex/structured/'
const bridge = await import(pathToFileURL(resolve(base + 'invocation.ts')))

// verify.sh authenticates the source slices against the pinned file hashes.
function slice(file, start, end) {
  const source = readFileSync(file + '.ts', 'utf8')
  const left = source.indexOf(start)
  const right = end ? source.indexOf(end, left) : source.length
  assert.ok(left >= 0 && right > left, file)
  return source.slice(left, right).replace(/^export /gm, '')
}
const turns = base + 'turns/codex-structured-'
const code = [
  slice(
    'src/main/codex/app-server/codex-structured-thread-facts',
    'function record',
    'export function readCodexTurnStatus'
  ),
  slice(turns + 'message-options', 'export function turnInputFor'),
  slice(turns + 'turn-steer', 'export async function steerCodexTurn'),
  slice(turns + 'turn-start', 'export async function startCodexTurn'),
  slice(
    base + 'acquisition/codex-structured-acquisition-notification',
    'export function codexAcquisitionNotificationHandler'
  ),
  'class Adapter {',
  slice(
    base + 'session-lifecycle/codex-structured-session-adapter',
    '  async dispatch(',
    '  cancelTurn:'
  ),
  '}',
  slice('src/main/bots/bot-run-message-body', 'export function assertBotRunWanted'),
  slice('src/main/bots/bot-chat-delivery', 'export const deliver'),
  slice(
    'src/main/runtime/orchestration/turn-delivery/send-agent-turn',
    'export function sendAgentTurn'
  ),
  slice(
    'src/main/runtime/rpc/methods/orchestration/chat-task-delivery',
    'export function chatTaskOperationId'
  )
].join('\n')
const js = stripTypeScriptTypes(code)

for (const route of ['chat', 'bot', 'worker'])
  test('patched structured ' + route, async () => {
    const events = []
    const dispatchEchoes = {
      arm: () => true,
      expect() {},
      tick: () => 1,
      latestSequence: () => 1,
      repliedTurn() {},
      bindTurn() {},
      answeredUnopenedTurn: () => null,
      answeredTurnLeftUnopened: () => null
    }
    let time = 1000
    const now = () => ++time
    const threadId = 'synthetic-thread'
    const turnId = 'synthetic-turn'
    const observer = bridge.attachSynthetic(
      dispatchEchoes,
      threadId,
      (name, event) => events.push(event),
      true,
      now
    )
    const calls = []
    const session = {
      threadId,
      dispatchEchoes,
      options: new Map(),
      reportedOptions: {},
      connection: {
        async request(method, params, options) {
          calls.push({ method, params })
          const answer = method === 'turn/start' ? { turn: { id: turnId } } : { turnId }
          options.onReply(answer)
          return answer
        }
      }
    }
    const relay = { replay: true }
    let operation
    const host = {
      deps: { store: { requireWritableRecord: () => ({ lease: { runtimeFence: 1 } }) } },
      async send(_, message) {
        assert.equal(message.clientOperationId, operationId)
        const clientMessageId = crypto.randomUUID()
        operation.bind(message.clientOperationId, clientMessageId)
        await dispatch(message.body, clientMessageId)
        return { ok: true, value: { clientMessageId } }
      }
    }
    let operationId
    const bindings = {
      ...bridge,
      createHash,
      exposeUtcTimestamp: (x) => x,
      CODEX_RECEIPT_TIMED_METHODS: new Set(['item/completed', 'turn/completed']),
      isCodexRelayReplay: (r) => r.replay,
      pickedSkillsInText: () => [],
      checkDispatchAuthority() {},
      codexRunningOrOpeningTurn: () => (calls.length ? turnId : null),
      captureCodexMessageCompilerInputs: () => ({}),
      compileCodexMessageOptions: () => ({}),
      codexMessageInputOptions: () => ({}),
      reportedCodexPermissionMode: () => null,
      admitCodexTurnPermission: (_, __, enqueue) => enqueue({ sandboxPolicy: {} }).response,
      messageOptions: { prepareCodexMessageDispatch: (_, input) => input },
      requestEndWait: { settleCodexRequestEndWaiters() {} },
      mintAgentSessionOperationId: () => operationId,
      agentSessionSendBodyFingerprint: () => 'fixture',
      structuredAgentSessionMessageSendMutation: (x) => ({
        ...x,
        envelope: { payloadFingerprint: 'fixture' }
      }),
      agentSessionSendSubmission: () => ({ dispatchState: 'sent' }),
      getStructuredAgentSessionHost: () => host,
      conversationRecordReader: () => null,
      observeChatAssignee: () => ({
        status: 'live',
        session: { sessionId: 'fixture', currentFence: 1 }
      }),
      structuredPointerCallerKey: () => 'fixture',
      preambleDispatchState: () => 'sent'
    }
    const api = Function(
      ...Object.keys(bindings),
      '"use strict";\n' +
        js +
        '\nreturn {Adapter,deliver,sendChatTask,chatTaskOperationId,codexAcquisitionNotificationHandler}'
    )(...Object.values(bindings))
    const adapter = Object.assign(new api.Adapter(), { session: () => session, deps: {} })
    const dispatch = (body, clientMessageId) =>
      adapter.dispatch({ body, clientMessageId, sessionId: 'fixture' })
    const notify = api.codexAcquisitionNotificationHandler({
      dispatchEchoes,
      acquisition: { connection: { relay } },
      now,
      deliver() {}
    })
    const body = (text) => ({ kind: 'message', role: 'user', blocks: [{ type: 'text', text }] })
    if (route === 'chat') await dispatch(body('hello'), 'first')
    else {
      const task = {
        id: 'fixture-dispatch',
        created_at: '2026-01-01T00:00:00Z',
        assignee_orca_session_id: 'fixture'
      }
      operationId = route === 'worker' ? api.chatTaskOperationId(task) : crypto.randomUUID()
      operation = observer.begin(operationId, 'user request')
      if (route === 'worker')
        await api.sendChatTask({ dispatch: task, preamble: 'hello', from: {} })
      else await api.deliver(host, host, 'bot', 'fixture', 'hello')
    }
    operation?.bind(operationId, 'second')
    await dispatch(body('more'), 'second')
    const end = (status) => notify('turn/completed', { threadId, turn: { id: turnId, status } })
    const item = (phase) =>
      notify('item/completed', {
        threadId,
        turnId,
        item: { id: 'item', type: 'agentMessage', phase, text: 'done' }
      })
    item('final_answer')
    end('failed')
    relay.replay = false
    item('commentary')
    item('final_answer')
    const receivedAt = time
    end('completed')
    operation?.finish('orca reply')
    await drain()
    assert.deepEqual(
      calls.map((x) => x.method),
      ['turn/start', 'turn/steer']
    )
    assert.equal(events.length, 1)
    const [event] = events
    assert.equal(event.status, 'completed')
    assert.deepEqual(
      event.inputs.map((x) => x.text),
      ['hello', 'more']
    )
    assert.equal(event.output.receivedAt, receivedAt)
    assert.equal(event.output.text, 'done')
    assert.equal(Boolean(event.parent), route !== 'chat')
  })
