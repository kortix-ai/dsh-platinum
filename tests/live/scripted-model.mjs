/**
 * A scripted model endpoint for end-to-end runs without a paid model call. It speaks the Messages streaming
 * protocol that DeepSeek Harness's DeepSeek adapter uses (POST .../messages, server-sent events). A request that
 * offers tools gets the next scripted tool call, chosen by how many tool results the conversation already holds, so
 * a retried request gets the same step. A request without tools (a session title) gets a short text reply.
 *
 * Each step is `{ tool, input }` or `{ text }`; `input` may be a function of the tool results so far, and
 * `delayMs` holds the response back before it is sent.
 */

import { createServer } from 'node:http'

function sse(response, payload) {
  response.write(`event: ${payload.type}\ndata: ${JSON.stringify(payload)}\n\n`)
}

function textOf(block) {
  if (typeof block.content === 'string') return block.content
  if (Array.isArray(block.content)) return block.content.filter(part => part.type === 'text').map(part => part.text).join('')
  return ''
}

/** Every tool result in the conversation, in order. */
export function toolResults(body) {
  const results = []
  for (const message of body.messages ?? []) {
    if (message.role !== 'user' || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block.type === 'tool_result') results.push({ id: block.tool_use_id, text: textOf(block), isError: block.is_error === true })
    }
  }
  return results
}

/**
 * Start the endpoint.
 * @param {Array<{tool?: string, input?: object | ((results: Array<{text: string}>) => object), text?: string, delayMs?: number}>} steps
 * @param {{ onStep?: (index: number, results: Array<{id: string, text: string, isError: boolean}>) => void }} [options]
 * @returns {Promise<{ url: string, close: () => Promise<void> }>}
 */
export async function startScriptedModel(steps, options = {}) {
  const server = createServer((request, response) => {
    if (request.method !== 'POST' || !request.url?.endsWith('/messages')) {
      response.writeHead(404, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { type: 'not_found', message: `no route ${request.method} ${request.url}` } }))
      return
    }
    const chunks = []
    request.on('data', chunk => chunks.push(chunk))
    request.on('end', async () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const results = toolResults(body)
      const offersTools = Array.isArray(body.tools) && body.tools.length > 0
      const index = results.length
      const step = offersTools ? (steps[index] ?? { text: 'Done.' }) : { text: 'Platinum sandbox check' }
      if (offersTools) options.onStep?.(index, results)
      if (step.delayMs) await new Promise(resolve => setTimeout(resolve, step.delayMs))
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      sse(response, { type: 'message_start', message: { id: `msg_${index}`, type: 'message', role: 'assistant', model: body.model ?? 'scripted', content: [], usage: { input_tokens: 1, output_tokens: 0 } } })
      if (step.tool) {
        const input = typeof step.input === 'function' ? step.input(results) : step.input
        sse(response, { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `call_${index}`, name: step.tool, input: {} } })
        sse(response, { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } })
        sse(response, { type: 'content_block_stop', index: 0 })
        sse(response, { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 1 } })
      } else {
        sse(response, { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
        sse(response, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: step.text } })
        sse(response, { type: 'content_block_stop', index: 0 })
        sse(response, { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } })
      }
      sse(response, { type: 'message_stop' })
      response.end()
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    url: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise(resolve => server.close(() => resolve())),
  }
}
