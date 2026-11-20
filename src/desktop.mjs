// Long-lived connections to `agent-desktop mcp`.
// Default (background) mode uses accessibility actions and events posted to the target
// process: no cursor movement, no focus change. A second `--headed` connection is only
// used when a tool is explicitly asked to act in the foreground.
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

const clients = { background: null, headed: null }
const connecting = { background: null, headed: null }

async function connect(mode) {
  const transport = new StdioClientTransport({
    command: BINARY,
    args: mode === 'headed' ? ['mcp', '--headed'] : ['mcp'],
    env: { ...process.env, AGENT_DESKTOP_HOME: STATE_DIR },
    stderr: 'inherit',
  })
  const next = new Client({ name: 'gemini-computer-use', version: '2.0.0' })
  transport.onclose = () => { if (clients[mode] === next) clients[mode] = null }
  await next.connect(transport)
  clients[mode] = next
  return next
}

async function getClient(mode) {
  if (clients[mode]) return clients[mode]
  connecting[mode] ??= connect(mode).finally(() => { connecting[mode] = null })
  return connecting[mode]
}

// Calls an agent-desktop tool by its CLI name (e.g. "list-windows") and returns `data`.
export async function desktop(command, args = {}, { timeoutMs = 20000, headed = false } = {}) {
  const name = 'desktop_' + command.replaceAll('-', '_')
  const active = await getClient(headed ? 'headed' : 'background')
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
  for (const mode of Object.keys(clients)) {
    await clients[mode]?.close().catch(() => {})
    clients[mode] = null
  }
}
