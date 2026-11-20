// The tool surface Gemini sees. Small on purpose: observe, then act with marks or
// normalized coordinates; every action returns a fresh screenshot by default.
import * as z from 'zod'
import { execFile } from 'node:child_process'
import { desktop } from './desktop.mjs'
import { approve, ensureAllowed } from './policy.mjs'
import { lastView, listWindows, observe, toScreenPoint } from './vision.mjs'

export const INSTRUCTIONS = `Mac computer use. Loop: observe -> act -> check the screenshot returned by the action.
- observe(app) captures that app's window with numbered boxes on clickable elements.
- Act with mark=<number> when the target has a box; otherwise pass x,y normalized 0-1000 over the last image.
- Actions return a new screenshot (observe_after=true). Marks change after every observation: only use numbers from the latest one.
- type_text pastes text (works for Chinese); press_key sends combos like "cmd+a", "return", "escape".
- If a click on a mark did nothing, retry with method="mouse".`

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const point = p => `${Math.round(p.x)},${Math.round(p.y)}`
const UTF8 = { ...process.env, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' }

function readClipboard() {
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/pbpaste', { env: UTF8, maxBuffer: 10 * 1024 * 1024 }, (error, stdout) => (error ? reject(error) : resolve(stdout)))
  })
}

function writeClipboard(text) {
  return new Promise((resolve, reject) => {
    const child = execFile('/usr/bin/pbcopy', { env: UTF8 }, error => (error ? reject(error) : resolve()))
    child.stdin.end(text)
  })
}

// Actions touch one shared screen, so run them one at a time.
let queue = Promise.resolve()
function serial(task) {
  const next = queue.then(task, task)
  queue = next.catch(() => {})
  return next
}

async function afterAction(summary, observeAfter) {
  if (!observeAfter) return [{ type: 'text', text: summary }]
  await sleep(450)
  const target = lastView?.wholeScreen ? { wholeScreen: true } : lastView?.app ? { app: lastView.app } : {}
  try {
    const view = await observe(target)
    return [{ type: 'text', text: summary }, ...view]
  } catch (error) {
    return [{ type: 'text', text: `${summary}\n(Could not observe afterwards: ${error.message})` }]
  }
}

function requireTarget() {
  if (!lastView) throw new Error('Call observe first.')
  return lastView.app
}

const markOrPoint = {
  mark: z.number().int().optional().describe('Number of a box from the latest observe.'),
  x: z.number().optional().describe('Horizontal position 0-1000 across the latest image.'),
  y: z.number().optional().describe('Vertical position 0-1000 across the latest image.'),
}
const observeAfter = z.boolean().default(true).describe('Return a new screenshot after acting.')

export const TOOLS = {
  list_windows: {
    description: 'List visible app windows (app name, window_id, title).',
    input: {},
    readOnly: true,
    async run() {
      const windows = (await listWindows()).filter(window => window.bounds.width * window.bounds.height >= 10000)
      const lines = windows.map(window => `${window.app_name} | ${window.id} | ${window.title || ''}${window.is_focused ? ' | focused' : ''}`)
      return [{ type: 'text', text: lines.join('\n') || 'No visible windows.' }]
    },
  },

  observe: {
    description: 'Screenshot an app window (or the whole screen if app is omitted) with numbered boxes on clickable elements. Brings the window to front.',
    input: {
      app: z.string().optional().describe('App name, e.g. "Safari", "微信", "Finder". Omit for the focused window.'),
      window_id: z.string().optional().describe('Exact window from list_windows.'),
      marks: z.boolean().default(true).describe('Draw numbered element boxes. Set false to see the raw screen.'),
      whole_screen: z.boolean().default(false).describe('Capture the entire display instead of one window.'),
    },
    readOnly: true,
    async run({ app, window_id, marks, whole_screen }) {
      return observe({ app, window_id, marks, wholeScreen: whole_screen })
    },
  },

  open_app: {
    description: 'Launch or bring an app to the front, then observe it.',
    input: { app: z.string().describe('App name or bundle id.') },
    async run({ app }) {
      await ensureAllowed(app)
      await desktop('launch', { app, activate: true }, { timeoutMs: 30000 })
      await sleep(600)
      const windows = await listWindows(app).catch(() => [])
      if (windows[0]) await approve(windows[0].app_name)
      const view = await observe({ app: windows[0]?.app_name || app })
      return [{ type: 'text', text: `Opened ${app}.` }, ...view]
    },
  },

  click: {
    description: 'Click a numbered box (mark) or an x,y point from the latest observe.',
    input: {
      ...markOrPoint,
      button: z.enum(['left', 'right', 'middle']).default('left'),
      count: z.number().int().min(1).max(3).default(1).describe('2 = double click.'),
      modifiers: z.array(z.enum(['cmd', 'shift', 'alt', 'ctrl'])).default([]),
      method: z.enum(['auto', 'mouse', 'accessibility']).default('auto')
        .describe('auto: accessibility press for plain clicks on marks, mouse otherwise.'),
      observe_after: observeAfter,
    },
    async run({ mark, x, y, button, count, modifiers, method, observe_after }) {
      requireTarget()
      const target = toScreenPoint({ mark, x, y })
      const plain = button === 'left' && count === 1 && modifiers.length === 0
      const canPress = target.mark?.actions.some(action => /click|press/i.test(action))
      let how = 'mouse'
      if (target.mark && plain && (method === 'accessibility' || (method === 'auto' && canPress))) {
        try {
          await desktop('click', { ref_id: target.mark.ref })
          how = 'accessibility'
        } catch (error) {
          if (method === 'accessibility') throw error
        }
      }
      if (how === 'mouse') {
        await desktop('mouse-click', { xy: point(target), button, count, modifiers: modifiers.map(m => (m === 'cmd' ? 'meta' : m)) })
      }
      const what = target.mark ? `mark ${mark} (${target.mark.role} "${target.mark.label}")` : `point ${point(target)}`
      return afterAction(`Clicked ${what} via ${how}.`, observe_after)
    },
  },

  type_text: {
    description: 'Type text into the focused field, or click a mark/point first. Uses paste, so any language works.',
    input: {
      text: z.string().max(20000),
      ...markOrPoint,
      clear_first: z.boolean().default(false).describe('Select all (cmd+a) before typing.'),
      submit: z.boolean().default(false).describe('Press return afterwards.'),
      observe_after: observeAfter,
    },
    async run({ text, mark, x, y, clear_first, submit, observe_after }) {
      const app = requireTarget()
      if (mark !== undefined || x !== undefined) {
        await desktop('mouse-click', { xy: point(toScreenPoint({ mark, x, y })) })
        await sleep(150)
      }
      const press = combo => desktop('press', app ? { combo, app } : { combo })
      if (clear_first) await press('cmd+a')
      const saved = await readClipboard().catch(() => null)
      await writeClipboard(text)
      await press('cmd+v')
      // Apps read the pasteboard asynchronously; restoring too early pastes the old value.
      await sleep(700)
      if (saved !== null) await writeClipboard(saved).catch(() => {})
      if (submit) await press('return')
      return afterAction(`Typed ${text.length} characters${submit ? ' and pressed return' : ''}.`, observe_after)
    },
  },

  press_key: {
    description: 'Send a key or shortcut to the observed app, e.g. "return", "escape", "tab", "cmd+c", "cmd+shift+t", "down".',
    input: { combo: z.string(), observe_after: observeAfter },
    async run({ combo, observe_after }) {
      const app = requireTarget()
      await desktop('press', app ? { combo, app } : { combo })
      return afterAction(`Pressed ${combo}.`, observe_after)
    },
  },

  scroll: {
    description: 'Scroll with the mouse wheel over a mark/point (default: centre of the observed window).',
    input: {
      direction: z.enum(['up', 'down', 'left', 'right']),
      amount: z.number().min(1).max(50).default(5).describe('Wheel lines.'),
      ...markOrPoint,
      observe_after: observeAfter,
    },
    async run({ direction, amount, mark, x, y, observe_after }) {
      requireTarget()
      const at = mark !== undefined || x !== undefined ? toScreenPoint({ mark, x, y }) : toScreenPoint({ x: 500, y: 500 })
      const delta = { up: { dy: amount }, down: { dy: -amount }, left: { dx: -amount }, right: { dx: amount } }[direction]
      await desktop('mouse-wheel', { x: Math.round(at.x), y: Math.round(at.y), dx: 0, dy: 0, ...delta })
      return afterAction(`Scrolled ${direction} ${amount}.`, observe_after)
    },
  },

  drag: {
    description: 'Drag from one mark/point to another.',
    input: {
      from_mark: z.number().int().optional(), from_x: z.number().optional(), from_y: z.number().optional(),
      to_mark: z.number().int().optional(), to_x: z.number().optional(), to_y: z.number().optional(),
      observe_after: observeAfter,
    },
    async run(args) {
      requireTarget()
      const from = toScreenPoint({ mark: args.from_mark, x: args.from_x, y: args.from_y })
      const to = toScreenPoint({ mark: args.to_mark, x: args.to_x, y: args.to_y })
      await desktop('drag', { from_xy: point(from), to_xy: point(to), duration: 400 }, { timeoutMs: 15000 })
      return afterAction(`Dragged ${point(from)} -> ${point(to)}.`, args.observe_after)
    },
  },

  wait: {
    description: 'Wait for the UI to settle (e.g. page loading), then observe.',
    input: { seconds: z.number().min(0.1).max(30).default(1), observe_after: observeAfter },
    readOnly: true,
    async run({ seconds, observe_after }) {
      await sleep(seconds * 1000)
      return afterAction(`Waited ${seconds}s.`, observe_after)
    },
  },
}

export function registerTools(server) {
  for (const [name, tool] of Object.entries(TOOLS)) {
    server.registerTool(name, {
      description: tool.description,
      inputSchema: tool.input,
      annotations: { readOnlyHint: Boolean(tool.readOnly), openWorldHint: false },
    }, args => serial(async () => {
      try {
        return { content: await tool.run(args ?? {}) }
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: error.message }] }
      }
    }))
  }
}
