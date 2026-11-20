// The tool surface Gemini sees. Everything runs in the background by default: no cursor
// movement, no focus change. `run_steps` batches many actions into one tool call.
import * as z from 'zod'
import { desktop } from './desktop.mjs'
import { helper, windowNumber } from './helper.mjs'
import { approve, ensureAllowed } from './policy.mjs'
import { lastView, listWindows, observe, toScreenPoint } from './vision.mjs'

export const INSTRUCTIONS = `Mac computer use that works in the background (it does not move the user's mouse or switch windows).
Loop: observe(app) -> act -> read the new observation returned by the action.
- An observation lists numbered marks: accessibility elements (button, textfield, ...) and OCR "text", each with an @x,y position on a 0-1000 grid over the window.
- Act with mark=<number> when possible; otherwise x,y on the 0-1000 grid.
- Prefer run_steps to do several actions in one call (e.g. click 1, click 2, type, press return).
- Mark numbers change after every observation: only use numbers from the latest one.
- If a background click had no visible effect, retry once with foreground=true (this briefly uses the real mouse).`

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const round = p => ({ x: Math.round(p.x), y: Math.round(p.y) })

// Actions touch one shared desktop, so run them one at a time.
let queue = Promise.resolve()
function serial(task) {
  const next = queue.then(task, task)
  queue = next.catch(() => {})
  return next
}

function target() {
  if (!lastView) throw new Error('Call observe first.')
  return lastView
}

async function observeAgain(summary) {
  await sleep(350)
  const next = lastView?.wholeScreen ? { wholeScreen: true } : lastView?.app ? { app: lastView.app } : {}
  try {
    return [{ type: 'text', text: summary }, ...(await observe(next))]
  } catch (error) {
    return [{ type: 'text', text: `${summary}\n(Could not observe afterwards: ${error.message})` }]
  }
}

// ---- primitive actions (no observation) -------------------------------------------------

async function doClick({ mark, x, y, button = 'left', count = 1, foreground = false }) {
  const view = target()
  const at = toScreenPoint({ mark, x, y })
  const plain = button === 'left' && count === 1
  const describe = at.mark ? `mark ${mark} (${at.mark.role} "${at.mark.label}")` : `point ${x},${y}`

  if (foreground || !view.pid) {
    const p = round(at)
    await desktop('mouse-click', { xy: `${p.x},${p.y}`, button, count }, { headed: true })
    return `Clicked ${describe} with the real mouse.`
  }
  if (plain && at.mark?.kind === 'ax') {
    try {
      await desktop('click', { ref_id: at.mark.ref })
      return `Clicked ${describe} (accessibility).`
    } catch {}
  }
  const p = round(at)
  const result = await helper('click', {
    pid: view.pid, window: windowNumber(view.windowId), x: p.x, y: p.y, button, count,
  })
  const how = result.method === 'accessibility'
    ? `accessibility press on ${result.role} "${result.title}"`
    : 'background mouse event (unverified; some apps ignore these)'
  return `Clicked ${describe} via ${how}.`
}

async function doType({ text, mark, x, y, clear_first = false, submit = false }) {
  const view = target()
  if (mark !== undefined || x !== undefined) {
    const at = toScreenPoint({ mark, x, y })
    if (at.mark?.kind === 'ax') {
      await desktop('focus', { ref_id: at.mark.ref }).catch(() => doClick({ mark, x, y }))
    } else {
      await doClick({ mark, x, y })
    }
    await sleep(120)
  }
  const press = combo => desktop('press', view.app ? { combo, app: view.app } : { combo })
  if (clear_first) await press('cmd+a')
  if (view.pid) {
    await helper('type', { pid: view.pid }, [], text)
  } else {
    throw new Error('type_text needs an app window; observe an app first.')
  }
  if (submit) await press('return')
  return `Typed ${text.length} characters${submit ? ' and pressed return' : ''}.`
}

async function doKey({ combo }) {
  const view = target()
  await desktop('press', view.app ? { combo, app: view.app } : { combo })
  return `Pressed ${combo}.`
}

async function doScroll({ direction, amount = 5, mark, x, y }) {
  const view = target()
  const at = mark !== undefined || x !== undefined ? toScreenPoint({ mark, x, y }) : toScreenPoint({ x: 500, y: 500 })
  if (at.mark?.kind === 'ax') {
    try {
      await desktop('scroll', { ref_id: at.mark.ref, direction, amount })
      return `Scrolled ${direction} ${amount} on mark ${mark}.`
    } catch {}
  }
  const p = round(at)
  const delta = { up: { dy: amount }, down: { dy: -amount }, left: { dx: amount }, right: { dx: -amount } }[direction]
  await helper('scroll', { pid: view.pid, window: windowNumber(view.windowId), x: p.x, y: p.y, ...delta })
  return `Scrolled ${direction} ${amount}.`
}

async function doDrag(args) {
  const view = target()
  const from = round(toScreenPoint({ mark: args.from_mark, x: args.from_x, y: args.from_y }))
  const to = round(toScreenPoint({ mark: args.to_mark, x: args.to_x, y: args.to_y }))
  if (args.foreground || !view.pid) {
    await desktop('drag', { from_xy: `${from.x},${from.y}`, to_xy: `${to.x},${to.y}`, duration: 400 }, { headed: true, timeoutMs: 15000 })
  } else {
    await helper('drag', { pid: view.pid, window: windowNumber(view.windowId), x: from.x, y: from.y, x2: to.x, y2: to.y })
  }
  return `Dragged ${from.x},${from.y} -> ${to.x},${to.y}.`
}

// ---- schemas --------------------------------------------------------------------------

const markOrPoint = {
  mark: z.number().int().optional().describe('Mark number from the latest observation.'),
  x: z.number().optional().describe('0-1000 across the window.'),
  y: z.number().optional().describe('0-1000 down the window.'),
}
const observeAfter = z.boolean().default(true).describe('Return a new observation after acting.')
const foreground = z.boolean().default(false).describe('Use the real mouse instead of background input. Only if background had no effect.')

const step = z.object({
  action: z.enum(['click', 'type', 'key', 'scroll', 'wait']),
  mark: z.number().int().optional(),
  x: z.number().optional(),
  y: z.number().optional(),
  button: z.enum(['left', 'right']).optional(),
  count: z.number().int().min(1).max(3).optional(),
  text: z.string().optional().describe('For type.'),
  submit: z.boolean().optional().describe('For type: press return after.'),
  clear_first: z.boolean().optional(),
  combo: z.string().optional().describe('For key, e.g. "cmd+a", "return".'),
  direction: z.enum(['up', 'down', 'left', 'right']).optional(),
  amount: z.number().optional(),
  seconds: z.number().max(10).optional().describe('For wait.'),
})

async function runStep(item) {
  switch (item.action) {
    case 'click': return doClick(item)
    case 'type':
      if (typeof item.text !== 'string') throw new Error('type step needs text')
      return doType(item)
    case 'key':
      if (!item.combo) throw new Error('key step needs combo')
      return doKey(item)
    case 'scroll': return doScroll({ ...item, direction: item.direction || 'down' })
    case 'wait':
      await sleep((item.seconds ?? 1) * 1000)
      return `Waited ${item.seconds ?? 1}s.`
  }
}

// ---- tools ----------------------------------------------------------------------------

export const TOOLS = {
  list_windows: {
    description: 'List visible app windows (app name, window_id, title).',
    input: {},
    readOnly: true,
    async run() {
      const windows = (await listWindows()).filter(window => window.bounds.width * window.bounds.height >= 10000)
      const lines = windows.map(window => `${window.app_name} | ${window.id} | ${window.title || ''}${window.is_focused ? ' | frontmost' : ''}`)
      return [{ type: 'text', text: lines.join('\n') || 'No visible windows.' }]
    },
  },

  observe: {
    description: 'Read an app window, even if it is behind other windows: numbered clickable elements and OCR text with 0-1000 positions (plus a screenshot when the client supports images).',
    input: {
      app: z.string().optional().describe('App name, e.g. "Safari", "微信", "Finder". Omit for the frontmost window.'),
      window_id: z.string().optional().describe('Exact window from list_windows.'),
      whole_screen: z.boolean().default(false).describe('Read the entire display instead of one window.'),
    },
    readOnly: true,
    async run({ app, window_id, whole_screen }) {
      return observe({ app, window_id, wholeScreen: whole_screen })
    },
  },

  open_app: {
    description: 'Launch an app (without stealing focus when possible), then observe it.',
    input: { app: z.string().describe('App name or bundle id.') },
    async run({ app }) {
      await ensureAllowed(app)
      await desktop('launch', { app }, { timeoutMs: 30000 })
      let windows = []
      for (let attempt = 0; attempt < 10 && !windows.length; attempt++) {
        await sleep(400)
        windows = await listWindows(app).catch(() => [])
      }
      if (!windows.length) {
        await desktop('launch', { app, activate: true }, { timeoutMs: 30000 })
        windows = await listWindows(app).catch(() => [])
      }
      if (windows[0]) await approve(windows[0].app_name)
      return [{ type: 'text', text: `Opened ${app}.` }, ...(await observe({ app: windows[0]?.app_name || app }))]
    },
  },

  run_steps: {
    description: 'Do several actions in order with one call, then observe once. Steps: {action:"click",mark|x,y}, {action:"type",text,mark?,submit?}, {action:"key",combo}, {action:"scroll",direction}, {action:"wait",seconds}. Stops at the first failing step.',
    input: { steps: z.array(step).min(1).max(30), observe_after: observeAfter },
    async run({ steps, observe_after }) {
      const log = []
      for (const [index, item] of steps.entries()) {
        try {
          log.push(`${index + 1}. ${await runStep(item)}`)
          await sleep(120)
        } catch (error) {
          log.push(`${index + 1}. FAILED: ${error.message} (remaining steps skipped)`)
          break
        }
      }
      const summary = log.join('\n')
      return observe_after ? observeAgain(summary) : [{ type: 'text', text: summary }]
    },
  },

  click: {
    description: 'Click a mark or an x,y point (0-1000) from the latest observation, in the background.',
    input: {
      ...markOrPoint,
      button: z.enum(['left', 'right']).default('left'),
      count: z.number().int().min(1).max(3).default(1).describe('2 = double click.'),
      foreground,
      observe_after: observeAfter,
    },
    async run(args) {
      const summary = await doClick(args)
      return args.observe_after ? observeAgain(summary) : [{ type: 'text', text: summary }]
    },
  },

  type_text: {
    description: 'Type text (any language) into the observed app, optionally into a mark/point first. Does not use the clipboard or move the mouse.',
    input: {
      text: z.string().max(20000),
      ...markOrPoint,
      clear_first: z.boolean().default(false).describe('Select all (cmd+a) before typing.'),
      submit: z.boolean().default(false).describe('Press return afterwards.'),
      observe_after: observeAfter,
    },
    async run(args) {
      const summary = await doType(args)
      return args.observe_after ? observeAgain(summary) : [{ type: 'text', text: summary }]
    },
  },

  press_key: {
    description: 'Send a key or shortcut to the observed app in the background, e.g. "return", "escape", "tab", "cmd+c", "down".',
    input: { combo: z.string(), observe_after: observeAfter },
    async run(args) {
      const summary = await doKey(args)
      return args.observe_after ? observeAgain(summary) : [{ type: 'text', text: summary }]
    },
  },

  scroll: {
    description: 'Scroll over a mark/point (default: centre of the observed window).',
    input: {
      direction: z.enum(['up', 'down', 'left', 'right']),
      amount: z.number().min(1).max(50).default(5),
      ...markOrPoint,
      observe_after: observeAfter,
    },
    async run(args) {
      const summary = await doScroll(args)
      return args.observe_after ? observeAgain(summary) : [{ type: 'text', text: summary }]
    },
  },

  drag: {
    description: 'Drag from one mark/point to another.',
    input: {
      from_mark: z.number().int().optional(), from_x: z.number().optional(), from_y: z.number().optional(),
      to_mark: z.number().int().optional(), to_x: z.number().optional(), to_y: z.number().optional(),
      foreground,
      observe_after: observeAfter,
    },
    async run(args) {
      const summary = await doDrag(args)
      return args.observe_after ? observeAgain(summary) : [{ type: 'text', text: summary }]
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
