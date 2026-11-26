// End-to-end verification through the installed stdio proxy (macOS & Windows),
// matching how Gemini invokes it.
// Usage: node scripts/smoke-terminal.mjs
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const IS_WIN = process.platform === 'win32'
const installedProxy = IS_WIN
  ? join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'gemini-mcp', 'terminal-bridge', 'proxy.mjs')
  : join(homedir(), '.local', 'share', 'gemini-mcp', 'terminal-bridge', 'proxy.mjs')
const proxy = existsSync(installedProxy)
  ? installedProxy
  : fileURLToPath(new URL('../proxy/proxy.mjs', import.meta.url))

async function openClient() {
  const client = new Client({ name: 'smoke-terminal', version: '1.1.0' })
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [proxy] }))
  return client
}

const textOf = result => result.content.filter(item => item.type === 'text').map(item => item.text).join('\n')

let client = await openClient()
const tools = (await client.listTools()).tools
console.log(`Platform: ${process.platform}`)
console.log(`Proxy:    ${proxy}`)
console.log(`Tools (${tools.length}): ${tools.map(t => t.name).join(', ')}`)

const checks = IS_WIN
  ? [
      'Write-Output "USERPROFILE=$env:USERPROFILE HOME=$env:HOME"; Get-Command git,node,gh -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source',
      'if (Test-Path "$env:USERPROFILE\\.ssh\\known_hosts") { "KNOWN_HOSTS_READABLE" } else { "NO_KNOWN_HOSTS" }',
      'if (Get-Command gh -ErrorAction SilentlyContinue) { gh auth status 2>&1 | Select-Object -First 4 } else { "NO_GH" }',
    ]
  : [
      'echo "HOME=$HOME"; echo "PATH=$PATH" | cut -c1-160; command -v git node brew gh || true',
      'test -d /opt/homebrew && (touch /opt/homebrew/.gtb-write-test && rm /opt/homebrew/.gtb-write-test && echo HOMEBREW_WRITABLE) || echo NO_HOMEBREW',
      'test -r ~/.ssh/known_hosts && echo KNOWN_HOSTS_READABLE || echo NO_KNOWN_HOSTS',
      'command -v gh >/dev/null && gh auth status 2>&1 | head -4 || echo NO_GH',
    ]

for (const command of checks) {
  const result = await client.callTool(
    { name: 'start_process', arguments: { command, timeout_ms: 15000 } },
    undefined,
    { timeout: 60000 },
  )
  console.log(`\n$ ${command}\n${textOf(result).slice(0, 600)}`)
}

// Verify background processes survive proxy disconnect/reconnect (cross-platform node snippet).
const longCommand = `"${process.execPath}" -e "let i=0;const t=setInterval(()=>{console.log('tick',++i);if(i===3){console.log('RECONNECT_OK');clearInterval(t)}},1000)"`
const started = textOf(await client.callTool({
  name: 'start_process',
  arguments: { command: longCommand, timeout_ms: 1500 },
}))
const match = started.match(/PID (\d+)/)
if (!match) throw new Error('Could not parse PID from start_process output')
const pid = Number(match[1])
await client.close()

await new Promise(resolve => setTimeout(resolve, 3500))
client = await openClient()
const output = textOf(await client.callTool({
  name: 'read_process_output',
  arguments: { pid, timeout_ms: 2000 },
}))
console.log(`\nReconnect test (PID ${pid}):\n${output.slice(0, 400)}`)
if (!output.includes('RECONNECT_OK')) throw new Error('Long-running process did not survive reconnect')

await client.close()
console.log('\nAll checks passed.')
