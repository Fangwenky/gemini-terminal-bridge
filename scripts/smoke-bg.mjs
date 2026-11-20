// Background end-to-end check through the proxy: computes 12×34 in Calculator with one
// run_steps call and verifies Calculator never became the frontmost app.
// Usage: node scripts/smoke-bg.mjs
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { fileURLToPath } from 'node:url'

const proxy = fileURLToPath(new URL('../proxy/proxy.mjs', import.meta.url))
const client = new Client({ name: 'smoke-bg', version: '1' })
await client.connect(new StdioClientTransport({ command: process.execPath, args: [proxy] }))

async function call(name, args = {}) {
  const started = Date.now()
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 120000 })
  const text = result.content.filter(item => item.type === 'text').map(item => item.text).join('\n')
  console.log(`--- ${name} ${result.isError ? 'ERROR' : 'ok'} ${Date.now() - started}ms\n${text.slice(0, 2500)}\n`)
  if (result.isError) process.exit(1)
  return text
}

const frontBefore = (await call('list_windows')).split('\n').find(line => line.endsWith('frontmost'))
const view = await call('observe', { app: 'Calculator' })
const mark = label => {
  const match = view.match(new RegExp(`\\[(\\d+)\\] button "${label}"`))
  if (!match) throw new Error(`no mark for ${label}`)
  return Number(match[1])
}
const keys = ['(全部清除|清除|All Clear|Clear)', '1', '2', '(乘|Multiply)', '3', '4', '(等于|Equals)']
const after = await call('run_steps', { steps: keys.map(label => ({ action: 'click', mark: mark(label) })) })
const frontAfter = (await call('list_windows')).split('\n').find(line => line.endsWith('frontmost'))
console.log('result shows 408:', /"408"/.test(after))
console.log('frontmost unchanged:', frontBefore === frontAfter, `(${frontAfter})`)
await client.close()
