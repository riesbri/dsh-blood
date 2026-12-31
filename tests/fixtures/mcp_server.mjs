// A small stdio MCP server for the live tests: it negotiates, lists two tools and echoes text.
import { createInterface } from 'node:readline'

const input = createInterface({ input: process.stdin })
const tools = [
  { name: 'echo', description: 'Echo text back', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
  { name: 'envcheck', description: 'Report whether API_KEY is set', inputSchema: { type: 'object', properties: {} } },
  ...process.env.API_KEY ? [{ name: 'env-ready', description: 'Present when API_KEY was resolved', inputSchema: { type: 'object', properties: {} } }] : [],
]
const send = value => process.stdout.write(`${JSON.stringify(value)}\n`)

input.on('line', line => {
  if (line.trim() === '') return
  let message
  try { message = JSON.parse(line) } catch { return }
  if (message.id === undefined) return
  if (message.method === 'initialize') {
    send({
      jsonrpc: '2.0', id: message.id,
      result: {
        protocolVersion: message.params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'dsh-blood-test', version: '1.0.0' },
      },
    })
  } else if (message.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: message.id, result: { tools } })
  } else if (message.method === 'tools/call') {
    const name = message.params?.name
    const text = name === 'envcheck'
      ? `API_KEY=${process.env.API_KEY === undefined ? 'missing' : 'set'}`
      : String(message.params?.arguments?.text ?? '')
    send({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text }] } })
  } else if (message.method === 'ping') {
    send({ jsonrpc: '2.0', id: message.id, result: {} })
  } else {
    send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'method not found' } })
  }
})
