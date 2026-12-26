// A fake CLI agent over ACP, for the tests. It speaks ACP over stdio with the agent side of
// @agentclientprotocol/sdk. The first argument is the scenario of the agent contract suite.
import {
  PROTOCOL_VERSION,
  RequestError,
  agent,
  methods,
  ndJsonStream,
} from '@agentclientprotocol/sdk'
import type { RequestPermissionResponse, SessionUpdate } from '@agentclientprotocol/sdk'

const scenario = process.argv[2] ?? 'text'
let onCancel = () => {}
let prompts = 0
process.stdin.on('end', () => process.stderr.write('stdin closed\n'))

const app = agent({ name: 'fake-acp-agent' })
  .onRequest(methods.agent.initialize, async () => {
    process.stderr.write(`initialize pid=${process.pid}\n`)
    if (scenario === 'silent') await new Promise(() => {})
    return { protocolVersion: PROTOCOL_VERSION, agentCapabilities: {} }
  })
  .onRequest(methods.agent.session.new, ({ params }) => {
    process.stderr.write(`session cwd=${params.cwd}\n`)
    if (scenario === 'no-session') throw new RequestError(-32000, 'Log in first.')
    return { sessionId: 'session-1' }
  })
  .onNotification(methods.agent.session.cancel, () => {
    process.stderr.write('cancel received\n')
    onCancel()
  })
  .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    const prompt = params.prompt.map(block => (block.type === 'text' ? block.text : '')).join('')
    const update = (value: SessionUpdate) =>
      client.notify(methods.client.session.update, { sessionId: params.sessionId, update: value })
    const say = (text: string) =>
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
    const lookup = (status: 'pending' | 'in_progress') =>
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'call-1',
        title: 'Look up foreman',
        name: 'lookup',
        kind: 'search',
        status,
        rawInput: { query: 'foreman' },
      })
    prompts += 1
    switch (scenario) {
      case 'session':
        await say(`Prompt ${prompts}: ${prompt}`)
        return { stopReason: 'end_turn' }
      case 'text':
        await say('Hello ')
        await say('from the agent.')
        return { stopReason: 'end_turn' }
      case 'history':
        await say(
          prompt.includes('My name is Ada.') && prompt.includes('What is my name?')
            ? 'Your name is Ada.'
            : 'I do not know.',
        )
        return { stopReason: 'end_turn' }
      case 'tool':
        await say('I will look.')
        await lookup('pending')
        await update({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-1',
          status: 'in_progress',
        })
        await update({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-1',
          status: 'completed',
          content: [
            { type: 'content', content: { type: 'text', text: 'Foreman directs the crew.' } },
          ],
        })
        await say('The crew is ready.')
        return { stopReason: 'end_turn' }
      case 'approval': {
        await lookup('pending')
        const answer = await client.request(methods.client.session.requestPermission, {
          sessionId: params.sessionId,
          toolCall: { toolCallId: 'call-1', name: 'lookup', title: 'Look up foreman' },
          options: [
            { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
            { optionId: 'no', name: 'Reject', kind: 'reject_once' },
          ],
        })
        const allowed = answer.outcome.outcome === 'selected' && answer.outcome.optionId === 'yes'
        await update({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-1',
          status: allowed ? 'completed' : 'failed',
        })
        await say(allowed ? 'The call was allowed.' : 'The call was denied.')
        return { stopReason: 'end_turn' }
      }
      case 'variety': {
        const call = (
          id: string,
          status: 'pending' | 'in_progress' | 'completed' | 'failed',
          extra = {},
        ) =>
          update({
            sessionUpdate: 'tool_call',
            toolCallId: id,
            title: `Title ${id}`,
            status,
            ...extra,
          })
        const change = (id: string, status: 'in_progress' | 'completed' | 'failed', extra = {}) =>
          update({ sessionUpdate: 'tool_call_update', toolCallId: id, status, ...extra })
        await update({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'image', data: '', mimeType: 'image/png' },
        })
        await call('c1', 'in_progress')
        await call('c2', 'completed', {
          content: [{ type: 'content', content: { type: 'text', text: 'Done c2' } }],
        })
        await call('c3', 'failed', { rawOutput: 'Raw c3' })
        await call('c4', 'pending')
        await change('c4', 'completed', { rawOutput: { n: 1 } })
        await call('c5', 'pending')
        await change('c5', 'failed')
        await call('c6', 'pending')
        await change('c6', 'completed')
        return { stopReason: 'end_turn' }
      }
      case 'permissions': {
        const ask = async (
          toolCall: { toolCallId: string; title?: string },
          kind: 'allow_once' | 'allow_always',
        ): Promise<void> => {
          const answer: RequestPermissionResponse = await client.request(
            methods.client.session.requestPermission,
            {
              sessionId: params.sessionId,
              toolCall,
              options: [{ optionId: 'only', name: 'Only', kind }],
            },
          )
          await say(
            answer.outcome.outcome === 'selected'
              ? `selected ${answer.outcome.optionId}\n`
              : 'cancelled\n',
          )
        }
        await ask({ toolCallId: 'p1', title: 'Named by title' }, 'allow_always')
        await ask({ toolCallId: 'p2' }, 'allow_once')
        return { stopReason: 'end_turn' }
      }
      case 'slow':
        await say('Start.')
        await new Promise(resolve => setTimeout(resolve, 100))
        await say(` Prompt ${prompts}: ${prompt}`)
        return { stopReason: 'end_turn' }
      case 'ask-and-wait': {
        const answer = await client.request(methods.client.session.requestPermission, {
          sessionId: params.sessionId,
          toolCall: { toolCallId: 'p1', title: 'Wait' },
          options: [{ optionId: 'only', name: 'Only', kind: 'allow_once' }],
        })
        process.stderr.write(`permission ${answer.outcome.outcome}\n`)
        return { stopReason: 'cancelled' }
      }
      case 'ask-two': {
        const ask = async (toolCallId: string) => {
          const answer = await client.request(methods.client.session.requestPermission, {
            sessionId: params.sessionId,
            toolCall: { toolCallId, title: 'Wait' },
            options: [{ optionId: 'only', name: 'Only', kind: 'allow_once' }],
          })
          process.stderr.write(`${toolCallId} ${answer.outcome.outcome}\n`)
        }
        await Promise.all([ask('p1'), ask('p2')])
        return { stopReason: 'cancelled' }
      }
      case 'refusal':
        return { stopReason: 'refusal' }
      case 'error':
        await say('Part of ')
        throw new RequestError(-32603, 'The remote agent failed.')
      case 'cancel':
        await say('Wait')
        await new Promise<void>(resolve => (onCancel = resolve))
        return { stopReason: 'cancelled' }
      default:
        throw new RequestError(-32602, `No scenario ${scenario}`)
    }
  })

const output = new WritableStream<Uint8Array>({
  write: chunk =>
    new Promise((resolve, reject) =>
      process.stdout.write(chunk, error => (error ? reject(error) : resolve())),
    ),
})
const input = new ReadableStream<Uint8Array>({
  start(controller) {
    process.stdin.on('data', (chunk: Buffer) => controller.enqueue(new Uint8Array(chunk)))
    process.stdin.on('end', () => controller.close())
  },
})
app.connect(ndJsonStream(output, input))
