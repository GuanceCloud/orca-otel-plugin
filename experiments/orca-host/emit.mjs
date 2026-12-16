import { attachSynthetic, observedRequest, observeLive } from './invocation.ts'

const threadId = 'fixture-thread'
const turnId = 'fixture-turn'
const dispatchEchoes = {}
const events = []
let clock = 900
const bridge = attachSynthetic(
  dispatchEchoes,
  threadId,
  (name, event) => {
    if (name === 'agent.invocation.completed') events.push(event)
  },
  true,
  () => clock
)

const host = {
  dispatchEchoes,
  connection: {
    async request(method, params, options) {
      clock += 10
      const answer =
        method === 'turn/start' ? { turn: { id: turnId } } : { turnId: params.expectedTurnId }
      options.onReply(answer)
      return answer
    }
  }
}

async function runOperation() {
  const operationId = crypto.randomUUID()
  const operation = bridge.begin(operationId, 'user request')
  for (const [sentAt, method, text] of [
    [1000, 'start', 'hello'],
    [1200, 'steer', 'more']
  ]) {
    const clientUserMessageId = crypto.randomUUID()
    operation.bind(operationId, clientUserMessageId)
    clock = sentAt
    await observedRequest(
      host,
      'turn/' + method,
      {
        threadId,
        clientUserMessageId,
        input: [{ type: 'text', text }],
        ...(method === 'steer' && { expectedTurnId: turnId })
      },
      {}
    )
  }
  clock = 1500
  observeLive(
    dispatchEchoes,
    'item/completed',
    {
      threadId,
      turnId,
      item: { type: 'agentMessage', id: 'final', phase: 'final_answer', text: 'done' }
    },
    clock
  )
  clock = 1600
  observeLive(
    dispatchEchoes,
    'turn/completed',
    { threadId, turn: { id: turnId, status: 'completed' } },
    clock
  )
  clock = 1700
  operation.finish('orca reply')
}
await runOperation()
if (events.length !== 1) throw new Error('Expected one completed invocation')
console.log(JSON.stringify(events[0]))
