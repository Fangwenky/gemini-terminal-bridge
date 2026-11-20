// End-to-end check through the sandbox proxy, exactly as Gemini would call it.
// Usage: node scripts/smoke.mjs            -> list tools + observe focused window
//        node scripts/smoke.mjs calculator -> also computes 7+8 in Calculator via marks
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const proxy = fileURLToPath(new URL('../proxy/proxy.mjs', import.meta.url))
const client = new Client({ name: 'smoke', version: '1' })
await client.connect(new StdioClientTransport({ command: process.execPath, args: [proxy] }))
console.log('instructions:', client.getInstructions()?.split('\n')[0])
console.log('tools:', (await client.listTools()).tools.map(tool => tool.name).join(', '))

let step = 0
async function call(name, args = {}) {
  const started = Date.now()
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 120000 })
  const text = result.content.filter(item => item.type === 'text').map(item => item.text).join('\n')
  for (const image of result.content.filter(item => item.type === 'image')) {
    const file = `/tmp/gcu-smoke-${++step}-${name}.jpg`
    await writeFile(file, Buffer.from(image.data, 'base64'))
    console.log(`  image -> ${file}`)
  }
  console.log(`${name} ${JSON.stringify(args)} ${result.isError ? 'ERROR' : 'ok'} ${Date.now() - started}ms\n${text.slice(0, 1500)}\n`)
  return text
}

if (process.argv[2] === 'calculator') {
  const view = await call('open_app', { app: 'Calculator' })
  const markFor = label => {
    const match = view.match(new RegExp(`\\[(\\d+)\\] button "${label}"`))
    if (!match) throw new Error(`No mark for ${label}`)
    return Number(match[1])
  }
  const marks = { clear: markFor('(全部清除|清除|All Clear|Clear)'), seven: markFor('7'), plus: markFor('(加|Add)'), eight: markFor('8'), equals: markFor('(等于|Equals)') }
  for (const key of ['clear', 'seven', 'plus', 'eight']) await call('click', { mark: marks[key], observe_after: false })
  await call('click', { mark: marks.equals })
} else {
  await call('observe', {})
}
await client.close()
