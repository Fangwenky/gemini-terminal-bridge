// Per-app consent. The first time Gemini targets an app, a native macOS dialog asks
// the user. Answers are remembered in config.json; blocked apps are always refused.
import { execFile } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
export const CONFIG_FILE = join(homedir(), 'Library', 'Application Support', 'Gemini Computer Use', 'config.json')
export const SCREEN = '整个屏幕'

const DEFAULTS = {
  confirm_new_apps: true,
  approved_apps: [],
  blocked_apps: ['Keychain Access', '钥匙串访问', 'Passwords', '密码', '1Password', '1Password 7'],
}

async function load() {
  try {
    return { ...DEFAULTS, ...JSON.parse(await readFile(CONFIG_FILE, 'utf8')) }
  } catch {
    return { ...DEFAULTS }
  }
}

async function save(config) {
  await mkdir(dirname(CONFIG_FILE), { recursive: true })
  await writeFile(CONFIG_FILE, JSON.stringify(config, null, 2))
}

const same = (a, b) => a.localeCompare(b, undefined, { sensitivity: 'accent' }) === 0

async function askUser(app) {
  const prompt = app === SCREEN
    ? '允许 Gemini 查看整个屏幕并在屏幕上点击和输入吗？'
    : `允许 Gemini 查看并操作「${app}」吗？\n\n它将可以截图、点击和输入。可在 config.json 中撤销。`
  const script = `display dialog ${JSON.stringify(prompt)} with title "Gemini Computer Use" `
    + 'buttons {"拒绝", "允许"} default button "允许" cancel button "拒绝" with icon caution giving up after 60'
  try {
    const { stdout } = await run('/usr/bin/osascript', ['-e', script], { timeout: 65000 })
    return stdout.includes('允许') && !stdout.includes('gave up:true')
  } catch {
    return false
  }
}

// Throws if the user has not allowed (or refuses now) access to `app`.
export async function ensureAllowed(app) {
  const config = await load()
  if (config.blocked_apps.some(name => same(name, app))) {
    throw new Error(`"${app}" is blocked for computer use by the user.`)
  }
  if (!config.confirm_new_apps || config.approved_apps.some(name => same(name, app))) return
  if (!(await askUser(app))) throw new Error(`The user did not allow access to "${app}".`)
  config.approved_apps.push(app)
  await save(config)
}

export async function approve(app) {
  const config = await load()
  if (config.approved_apps.some(name => same(name, app))) return
  config.approved_apps.push(app)
  await save(config)
}
