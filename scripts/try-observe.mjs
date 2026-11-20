// Dev helper: node scripts/try-observe.mjs [app]  -> writes /tmp/gcu-observe.jpg and prints marks
import { writeFile } from 'node:fs/promises'
import { observe } from '../src/vision.mjs'
import { closeDesktop } from '../src/desktop.mjs'

const started = Date.now()
const [image, text] = await observe({ app: process.argv[2], focus: process.argv[3] !== 'nofocus' })
await writeFile('/tmp/gcu-observe.jpg', Buffer.from(image.data, 'base64'))
console.log(text.text)
console.log(`\n${Math.round(image.data.length / 1024)} KB base64, ${Date.now() - started} ms`)
await closeDesktop()
