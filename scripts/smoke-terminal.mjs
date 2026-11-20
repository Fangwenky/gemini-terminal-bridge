// Checks the bridged terminal (Desktop Commander running in the host) through the proxy.
// Usage: node scripts/smoke-terminal.mjs
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { fileURLToPath } from 'node:url'

const proxy = fileURLToPath(new URL('../proxy/proxy.mjs', import.meta.url))
const client = new Client({ name: 'smoke-terminal', version: '1' })
await client.connect(new StdioClientTransport({ command: process.execPath, args: [proxy, 'terminal'] }))
const tools = (await client.listTools()).tools
console.log(`${tools.length} tools:`, tools.map(tool => tool.name).join(', '))

const checks = [
  'echo "HOME=$HOME"; echo "PATH=$PATH" | cut -c1-160; command -v brew git gh node',
  'touch /opt/homebrew/.gcu-write-test && rm /opt/homebrew/.gcu-write-test && echo HOMEBREW_WRITABLE',
  'test -r ~/.ssh/known_hosts && echo KNOWN_HOSTS_READABLE; ls ~/.ssh | head',
  'ssh-add -l 2>&1 | head -3; echo "SSH_AUTH_SOCK=$SSH_AUTH_SOCK"',
  'ssh -o BatchMode=yes -o ConnectTimeout=8 -T git@github.com 2>&1 | head -2',
  'gh auth status 2>&1 | head -4',
]
for (const command of checks) {
  const result = await client.callTool({ name: 'start_process', arguments: { command, timeout_ms: 15000 } }, undefined, { timeout: 60000 })
  const text = result.content.filter(item => item.type === 'text').map(item => item.text).join('\n')
  console.log(`\n$ ${command}\n${text.slice(0, 700)}`)
}
await client.close()
