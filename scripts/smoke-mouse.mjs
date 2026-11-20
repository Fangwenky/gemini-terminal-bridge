// Exercises the coordinate / mouse / keyboard paths on Calculator through the proxy.
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const proxy = fileURLToPath(new URL('../proxy/proxy.mjs', import.meta.url))
const client = new Client({ name: 'smoke-mouse', version: '1' })
await client.connect(new StdioClientTransport({ command: process.execPath, args: [proxy] }))

let step = 0
async function call(name, args = {}) {
  const started = Date.now()
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 120000 })
  const text = result.content.filter(item => item.type === 'text').map(item => item.text).join('\n')
  for (const image of result.content.filter(item => item.type === 'image')) {
    await writeFile(`/tmp/gcu-mouse-${++step}-${name}.jpg`, Buffer.from(image.data, 'base64'))
  }
  console.log(`${name} ${JSON.stringify(args)} ${result.isError ? 'ERROR' : 'ok'} ${Date.now() - started}ms :: ${text.split('\n')[0]}`)
}

await call('observe', { app: 'Calculator' })
await call('click', { x: 380, y: 386, observe_after: false }) // AC by coordinates
await call('click', { x: 380, y: 646, observe_after: false }) // "5"
await call('press_key', { combo: 'shift+=', observe_after: false }) // "+" by keyboard
await call('type_text', { text: '6', observe_after: false }) // paste "6"
await call('press_key', { combo: 'return' }) // "=" -> expect 11
await client.close()
