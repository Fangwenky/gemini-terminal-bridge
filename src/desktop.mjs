// Long-lived connection to `agent-desktop mcp --headed`.
// One child process serves every call, so there is no per-action process startup
// and accessibility refs stay valid between observe and act.
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { homedir } from 'node:os'
import { join } from 'node:path'

const BINARY = process.env.AGENT_DESKTOP_BIN || '/opt/homebrew/bin/agent-desktop'
const STATE_DIR = join(homedir(), 'Library', 'Application Support', 'Gemini Computer Use', 'agent-desktop')

export class DesktopError extends Error {
  constructor(message, detail) {
    super(message)
    this.detail = detail
  }
}

let client = null
let connecting = null

async function connect() {
  const transport = new StdioClientTransport({
    command: BINARY,
    args: ['mcp', '--headed'],
    env: { ...process.env, AGENT_DESKTOP_HOME: STATE_DIR },
    stderr: 'inherit',
  })
  const next = new Client({ name: 'gemini-computer-use', version: '2.0.0' })
  transport.onclose = () => { if (client === next) client = null }
  await next.connect(transport)
  client = next
  return next
}

async function getClient() {
  if (client) return client
  connecting ??= connect().finally(() => { connecting = null })
  return connecting
}

// Calls an agent-desktop tool by its CLI name (e.g. "list-windows") and returns `data`.
export async function desktop(command, args = {}, { timeoutMs = 20000 } = {}) {
  const name = 'desktop_' + command.replaceAll('-', '_')
  const active = await getClient()
  const result = await active.callTool({ name, arguments: args }, undefined, { timeout: timeoutMs })
  const envelope = result.structuredContent
    ?? safeParse(result.content?.find(item => item.type === 'text')?.text)
  if (!envelope) throw new DesktopError(`agent-desktop ${command} returned no data`)
  if (envelope.ok === false || result.isError) {
    const error = envelope.error || {}
    const text = error.message || result.content?.[0]?.text || 'unknown error'
    throw new DesktopError(`${command}: ${text}${error.suggestion ? ` (${error.suggestion})` : ''}`, error)
  }
  return envelope.data
}

function safeParse(text) {
  try { return text ? JSON.parse(text) : null } catch { return null }
}

export async function closeDesktop() {
  await client?.close().catch(() => {})
  client = null
}
