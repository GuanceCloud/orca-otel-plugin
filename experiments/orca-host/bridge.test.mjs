import { test } from 'node:test'
import assert from 'node:assert/strict'
import { attachSynthetic, observedRequest, observeLive } from './invocation.ts'
import { setImmediate as drain } from 'node:timers/promises'

function fixture(content = false) {
  const key = {}
  const events = []
  let clock = 1000
  const writes = []
  const bridge = attachSynthetic(
    key,
    'thread',
    (name, event) => events.push({ name, event }),
    content,
    () => ++clock
  )
  const host = {
    dispatchEchoes: key,
    connection: {
      request(method, params, options) {
        const { promise, resolve, reject } = Promise.withResolvers()
        writes.push({
          reject,
          reply(answer = { turnId: 'turn' }) {
            options.onReply?.(answer)
            resolve(answer)
          }
        })
        return promise
      }
    }
  }
  return {
    events,
    writes,
    bridge,
    send(client, text = 'hello', input = [{ type: 'text', text }]) {
      return observedRequest(
        host,
        writes.length ? 'turn/steer' : 'turn/start',
        {
          threadId: 'thread',
          expectedTurnId: 'turn',
          clientUserMessageId: client,
          input
        },
        {}
      )
    },
    item(phase, id = 'item', text = 'done', turnId = 'turn') {
      observeLive(
        key,
        'item/completed',
        { threadId: 'thread', turnId, item: { type: 'agentMessage', id, phase, text } },
        ++clock
      )
    },
    end(status = 'completed', id = 'turn', threadId = 'thread') {
      observeLive(key, 'turn/completed', { threadId, turn: { id, status } }, ++clock)
    }
  }
}

test('terminal before replies, repeated input, retry, same text and item replay', async () => {
  const f = fixture(true)
  const requests = [f.send('a'), f.send('b', 'more'), f.send('c', 'again'), f.send('b', 'again')]
  f.item('commentary', 'progress')
  f.item('final_answer')
  f.item('final_answer', 'item', 'hello')
  f.end()
  f.end('failed')
  for (const i of [3, 0, 2]) f.writes[i].reply()
  await drain()
  assert.equal(f.events.length, 0)
  f.writes[1].reply()
  await Promise.all(requests)
  f.end()
  await drain()
  assert.equal(f.events.length, 1)
  const [{ name, event }] = f.events
  assert.equal(name, 'agent.invocation.completed')
  assert.deepEqual(
    event.inputs.map((i) => i.text),
    ['hello', 'more', 'again']
  )
  assert.equal(event.output.text, 'done')
  assert.equal(event.output.receivedAt, 1006)
  assert.equal(event.endedAt, 1008)
  assert.equal(event.status, 'completed')
  assert.ok(!('parent' in event || 'acceptedAt' in event))
})

for (const status of ['failed', 'interrupted'])
  test(status + ' without identified final', async () => {
    const f = fixture(true)
    f.send('a')
    f.writes[0].reply()
    f.item(undefined)
    f.item('final_answer', '')
    f.item('final_answer', 'item', 'done', '')
    f.end(status, '')
    f.end(status, 'turn', 'other')
    f.end('unknown')
    f.end(status)
    await drain()
    assert.equal(f.events.length, 1)
    assert.equal(f.events[0].event.status, status)
    assert.ok(!('output' in f.events[0].event))
  })

test('reject, unnamed reply, wrong steer and absent client give no ownership', async () => {
  const f = fixture()
  const rejected = f.send('a')
  f.writes[0].reject(new Error('fixture'))
  await assert.rejects(rejected)
  f.send('b')
  f.writes[1].reply({})
  f.send('c')
  f.writes[2].reply({ turnId: 'other' })
  f.send('')
  f.writes[3].reply()
  f.end()
  f.end('completed', 'other')
  await drain()
  assert.deepEqual(f.events, [])
})

for (const content of [false, true])
  test('privacy and partial operation evidence, opt-in ' + content, async () => {
    const f = fixture(content)
    const op = f.bridge.begin('op', 'user request')
    op.bind('op', 'a')
    f.send('a', null, [
      { type: 'text', text: 'private' },
      { type: 'text', text: 'hello' },
      { type: 'localImage', path: '/fixture' }
    ])
    f.send('b', '/fixture')
    f.writes.forEach((w) => w.reply())
    f.item('final_answer', 'raw-item', content ? 'private' : 'done')
    f.end()
    op.finish('orca reply')
    await drain()
    assert.equal(f.events.length, 1)
    assert.doesNotMatch(
      JSON.stringify(f.events),
      /private|fixture|raw-item|thread|hello|done|parent|text/
    )
  })

test('default content off and explicit operation lifecycle', async () => {
  const f = fixture()
  const op = f.bridge.begin('op', 'user request')
  op.bind('op', 'a')
  f.send('a')
  f.writes[0].reply()
  f.item('final_answer')
  f.end()
  await drain()
  assert.equal(f.events.length, 0)
  op.finish('orca reply')
  await drain()
  assert.deepEqual(Object.keys(f.events[0].event.parent), ['id', 'startedAt', 'endedAt'])
  assert.doesNotMatch(JSON.stringify(f.events), /hello|done|text/)
})

test('mismatched operation cannot claim the request', async () => {
  const f = fixture(true)
  const op = f.bridge.begin('op', 'user request')
  assert.throws(() => op.bind('unrelated', 'a'))
  f.send('a')
  f.writes[0].reply()
  f.end()
  op.finish('orca reply')
  await drain()
  assert.ok(!('parent' in f.events[0].event))
})

test('unattached observer preserves request and disabled sink stays silent', async () => {
  const f = fixture(true)
  f.bridge.detach()
  const response = f.send('a')
  f.writes[0].reply()
  assert.deepEqual(await response, { turnId: 'turn' })
  f.end()
  await drain()
  assert.equal(f.events.length, 0)
})

test('sink failure does not reject the provider request', async () => {
  const dispatchEchoes = {}
  let seen = false
  attachSynthetic(dispatchEchoes, 'thread', async () => {
    seen = true
    throw new Error('fixture')
  })
  const connection = {
    async request() {
      return { turnId: 'turn' }
    }
  }
  await observedRequest(
    { dispatchEchoes, connection },
    'turn/start',
    { threadId: 'thread', clientUserMessageId: 'a' },
    {}
  )
  observeLive(
    dispatchEchoes,
    'turn/completed',
    { threadId: 'thread', turn: { id: 'turn', status: 'completed' } },
    Date.now()
  )
  await drain()
  assert.ok(seen)
})
