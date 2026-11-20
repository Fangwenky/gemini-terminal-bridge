// The tool surface Gemini sees. Everything runs in the background by default: no cursor
// movement, no focus change. All actions go through `act`, which takes a list of steps.
import * as z from 'zod'
import { desktop } from './desktop.mjs'
import { helper, windowNumber } from './helper.mjs'
import { approve, ensureAllowed } from './policy.mjs'
import { lastView, listWindows, observe, toScreenPoint } from './vision.mjs'

export const INSTRUCTIONS = `Mac computer use that works in the background (it does not move the user's mouse or switch windows).
Loop: observe(app) -> act -> read the new observation returned by the action.
- An observation lists numbered marks: accessibility elements (button, textfield, ...) and OCR "text", each with an @x,y position on a 0-1000 grid over the window.
- All actions go through one tool, act, which takes a list of steps. Each act call needs the user's approval, so batch every step you can plan from the current observation into a single call.
- Target with mark=<number> when possible; otherwise x,y on the 0-1000 grid.
- Mark numbers change after every observation: only use numbers from the latest one.
- If a background click had no visible effect, retry that step once with foreground:true (this briefly uses the real mouse).`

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

const observeAfter = z.boolean().default(true).describe('Return a new observation after acting.')

const step = z.object({
  action: z.enum(['open', 'click', 'type', 'key', 'scroll', 'drag', 'wait']),
  app: z.string().optional().describe('For open: app name or bundle id.'),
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
  to_mark: z.number().int().optional().describe('For drag: destination mark (start is mark or x,y).'),
  to_x: z.number().optional(),
  to_y: z.number().optional(),
  foreground: z.boolean().optional().describe('click/drag with the real mouse; only if background had no effect.'),
})

async function doOpen({ app }) {
  if (!app) throw new Error('open step needs app')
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
  // Make the opened app the target of following steps.
  await observe({ app: windows[0]?.app_name || app })
  return `Opened ${app}.`
}

async function runStep(item) {
  switch (item.action) {
    case 'open': return doOpen(item)
    case 'drag': return doDrag({
      from_mark: item.mark, from_x: item.x, from_y: item.y,
      to_mark: item.to_mark, to_x: item.to_x, to_y: item.to_y, foreground: item.foreground,
    })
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

  act: {
    description: 'Perform actions on the Mac in the background (no mouse takeover), then return a fresh observation. '
      + 'Put every step you can already plan into ONE call, e.g. [{action:"click",mark:5},{action:"click",mark:9},{action:"type",text:"hello",submit:true}]. '
      + 'Step actions: open{app} | click{mark|x,y, button?, count?} | type{text, mark?, clear_first?, submit?} | key{combo} | scroll{direction, amount?, mark?} | drag{mark|x,y -> to_mark|to_x,to_y} | wait{seconds}. '
      + 'Marks refer to the latest observation; after an open step, observe again before using marks of the new app. Stops at the first failing step.',
    input: { steps: z.array(step).min(1).max(40), observe_after: observeAfter },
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
