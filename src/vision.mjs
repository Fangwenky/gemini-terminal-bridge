// Observation: window-only capture (works when the window is behind others), numbered
// marks from the accessibility tree plus OCR text, and the coordinate mapping actions use.
// Gemini task mode drops images from MCP results, so the text part is written to be
// usable on its own: every mark has a label and a 0-1000 position.
import sharp from 'sharp'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { desktop } from './desktop.mjs'
import { helper, windowNumber } from './helper.mjs'
import { ensureAllowed, SCREEN } from './policy.mjs'

const MAX_SIDE = Number(process.env.GCU_MAX_SIDE || 1366)
const MAX_MARKS = Number(process.env.GCU_MAX_MARKS || 150)
const SEND_IMAGES = process.env.GCU_IMAGES !== '0'
// Unnamed elements with these roles are layout wrappers; marking them only adds noise.
const CONTAINER_ROLES = new Set(['group', 'generic', 'scrollarea', 'webarea', 'splitgroup', 'layoutarea', 'unknown', 'section', 'region'])
const COLORS = ['#e6194b', '#3cb44b', '#4363d8', '#f58231', '#911eb4', '#008080', '#f032e6', '#9a6324']

// The most recent observation. Actions resolve marks and normalized coordinates against it.
export let lastView = null

const area = b => Math.max(0, b.width) * Math.max(0, b.height)
const center = b => ({ x: b.x + b.width / 2, y: b.y + b.height / 2 })
const inside = (p, b) => p.x >= b.x && p.x <= b.x + b.width && p.y >= b.y && p.y <= b.y + b.height

function intersect(a, b) {
  const x = Math.max(a.x, b.x)
  const y = Math.max(a.y, b.y)
  const right = Math.min(a.x + a.width, b.x + b.width)
  const bottom = Math.min(a.y + a.height, b.y + b.height)
  return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : null
}

function iou(a, b) {
  const overlap = intersect(a, b)
  if (!overlap) return 0
  return area(overlap) / (area(a) + area(b) - area(overlap))
}

// Includes windows that are hidden or on another Space (visible=false): they can still be
// captured and, for most apps, driven through accessibility. Minimized windows are skipped.
export async function listWindows(app) {
  let windows = await desktop('list-windows')
  if (app) {
    // list-apps matches English names, localized names and bundle ids ("Calculator" -> 计算器).
    const apps = (await desktop('list-apps', { app }).catch(() => ({ apps: [] }))).apps || []
    const pids = new Set(apps.map(item => item.pid))
    const wanted = app.toLowerCase()
    windows = windows.filter(window => pids.has(window.pid) || window.app_name?.toLowerCase() === wanted)
  }
  return windows
    .filter(window => !window.minimized && window.bounds)
    .sort((a, b) => Number(b.visible) - Number(a.visible))
}

// Picks the window to observe: explicit id; else for an app, a window that appeared since
// the last observation (dialogs, new documents), the previously observed one, or the largest.
export async function resolveWindow({ app, window_id: windowId } = {}) {
  if (windowId) {
    const match = (await listWindows()).find(window => window.id === windowId)
    if (!match) throw new Error(`Window ${windowId} is not visible. Call list_windows.`)
    return match
  }
  const candidates = (await listWindows(app)).filter(window => area(window.bounds) >= 10000)
  if (app && !candidates.length) throw new Error(`No visible window for "${app}". Use open_app first.`)
  if (!app) return candidates.find(window => window.is_focused) || null
  const sameApp = lastView && candidates[0] && lastView.app === candidates[0].app_name
  if (sameApp) {
    const fresh = candidates.find(window => !lastView.knownWindows.includes(window.id))
    if (fresh) return fresh
    const previous = candidates.find(window => window.id === lastView.windowId)
    if (previous) return previous
  }
  return candidates.find(window => window.is_focused)
    || candidates.reduce((best, window) => (area(window.bounds) > area(best.bounds) ? window : best))
}

async function captureWindow(window, directory) {
  const file = join(directory, 'window.png')
  let shot
  for (let attempt = 0; !shot; attempt++) {
    try {
      shot = await helper('capture', { window: windowNumber(window.id), out: file }, ['ocr'])
    } catch (error) {
      // ScreenCaptureKit occasionally fails to start a capture; it succeeds on retry.
      if (attempt >= 2) throw error
      await new Promise(resolve => setTimeout(resolve, 300))
    }
  }
  return { png: await readFile(file), region: shot.frame, ocr: shot.text || [] }
}

async function captureScreen(directory) {
  const displays = await desktop('list-displays')
  const index = Math.max(0, displays.findIndex(display => display.is_primary))
  const file = join(directory, 'screen.png')
  await desktop('screenshot', { screen: index, output_path: file })
  return { png: await readFile(file), region: { ...displays[index].bounds }, ocr: [] }
}

// Windows on another Space (e.g. behind a full-screen app) are not reachable through
// agent-desktop; the helper finds them via remote accessibility tokens instead.
async function helperMarks(window, region) {
  const result = await helper('tree', { pid: window.pid, window: windowNumber(window.id) }).catch(() => null)
  const kept = []
  for (const item of result?.elements || []) {
    const bounds = intersect(item, region)
    if (!bounds || area(bounds) < 36 || area(bounds) >= area(region) * 0.6) continue
    const label = String(item.label || '').replace(/\s+/g, ' ').slice(0, 60)
    const role = item.role.replace(/^AX/, '').toLowerCase()
    if ((!label && CONTAINER_ROLES.has(role)) || kept.some(mark => iou(mark.bounds, bounds) > 0.85)) continue
    kept.push({ kind: 'axp', role, label, actions: item.actions, bounds })
    if (kept.length >= MAX_MARKS) break
  }
  return kept
}

async function accessibilityMarks(window, region) {
  if (!window.visible) return helperMarks(window, region)
  let snapshot = null
  const options = { window_id: window.id, interactive_only: true, include_bounds: true, compact: true, max_depth: 30 }
  for (let attempt = 0; attempt < 2 && !snapshot; attempt++) {
    // A freshly launched window often has no accessibility tree for a moment; retry once.
    if (attempt) await new Promise(resolve => setTimeout(resolve, 700))
    snapshot = await desktop('snapshot', options).catch(() => null)
  }
  if (!snapshot) return helperMarks(window, region)
  const regionArea = area(region)
  const kept = []
  const visit = node => {
    if (kept.length >= MAX_MARKS) return
    const bounds = node.bounds && intersect(node.bounds, region)
    const hidden = node.states?.includes('offscreen')
    const secure = /secure|password/i.test(`${node.role} ${node.subrole || ''}`)
    const label = String(node.name || node.value || node.description || '').replace(/\s+/g, ' ').slice(0, 60)
    const anonymousContainer = !label && CONTAINER_ROLES.has(node.role)
    if (node.ref_id && bounds && !hidden && !secure && !anonymousContainer
      && area(bounds) >= 36 && area(bounds) < regionArea * 0.6
      && !kept.some(mark => iou(mark.bounds, bounds) > 0.85)) {
      kept.push({ kind: 'ax', ref: node.ref_id, role: node.role, label, actions: node.available_actions || [], bounds })
    }
    for (const child of node.children || []) visit(child)
  }
  visit(snapshot.tree)
  return kept
}

// OCR lines that are not already covered by an accessibility mark become text marks.
function textMarks(ocr, region, axMarks) {
  return ocr
    .filter(item => item.text.trim() && item.confidence >= 0.3)
    .map(item => ({
      kind: 'text',
      role: 'text',
      label: item.text.replace(/\s+/g, ' ').slice(0, 80),
      actions: [],
      bounds: {
        x: region.x + item.x * region.width,
        y: region.y + item.y * region.height,
        width: item.w * region.width,
        height: item.h * region.height,
      },
    }))
    .filter(mark => !axMarks.some(ax => inside(center(mark.bounds), ax.bounds)
      && (!ax.label || ax.label.includes(mark.label) || mark.label.includes(ax.label) || mark.label.length <= 3)))
}

function overlaySvg(marks, region, width, height) {
  const sx = width / region.width
  const sy = height / region.height
  const parts = marks.filter(mark => mark.kind !== 'text').map(mark => {
    const color = COLORS[mark.id % COLORS.length]
    const x = (mark.bounds.x - region.x) * sx
    const y = (mark.bounds.y - region.y) * sy
    const text = String(mark.id)
    return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${(mark.bounds.width * sx).toFixed(1)}" height="${(mark.bounds.height * sy).toFixed(1)}" fill="none" stroke="${color}" stroke-width="1.5"/>`
      + `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${7 * text.length + 6}" height="14" fill="${color}"/>`
      + `<text x="${(x + 3).toFixed(1)}" y="${(y + 11).toFixed(1)}" font-family="Menlo, monospace" font-size="11" font-weight="bold" fill="#fff">${text}</text>`
  })
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${parts.join('')}</svg>`)
}

function normalized(point, region) {
  return {
    x: Math.round(((point.x - region.x) / region.width) * 1000),
    y: Math.round(((point.y - region.y) / region.height) * 1000),
  }
}

// Captures the target window (or the whole display). Never moves the cursor or changes focus.
export async function observe({ app, window_id, marks = true, wholeScreen = false } = {}) {
  const window = wholeScreen ? null : await resolveWindow({ app, window_id })
  await ensureAllowed(window ? window.app_name : SCREEN)

  const directory = await mkdtemp(join(tmpdir(), 'gcu-'))
  let shot
  try {
    shot = window ? await captureWindow(window, directory) : await captureScreen(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
  const { png, region } = shot

  const axMarks = window && marks ? await accessibilityMarks(window, region) : []
  const ocrMarks = marks ? textMarks(shot.ocr, region, axMarks) : []
  const markList = [...axMarks, ...ocrMarks].map((mark, index) => ({ id: index + 1, ...mark }))

  const meta = await sharp(png).metadata()
  const fit = Math.min(1, MAX_SIDE / Math.max(meta.width, meta.height))
  const width = Math.round(meta.width * fit)
  const height = Math.round(meta.height * fit)

  const windows = window ? await listWindows(window.app_name).catch(() => []) : []
  lastView = {
    wholeScreen: !window,
    app: window?.app_name ?? null,
    pid: window?.pid ?? null,
    windowId: window?.id ?? null,
    knownWindows: windows.map(item => item.id),
    region,
    marks: new Map(markList.map(mark => [mark.id, mark])),
  }

  const lines = markList.map(mark => {
    const at = normalized(center(mark.bounds), region)
    const name = mark.label ? ` "${mark.label}"` : ''
    return `[${mark.id}] ${mark.role}${name} @${at.x},${at.y}`
  })
  const header = window
    ? `Window "${window.title || ''}" of ${window.app_name} (window_id ${window.id}${window.is_focused ? ', frontmost' : ', in background'}).`
    : 'Whole screen.'
  const text = [
    header,
    'Positions are x,y on a 0-1000 grid over the window (0,0 top-left). "text" marks come from OCR of the screen.',
    markList.length ? lines.join('\n') : 'Nothing recognised in this view.',
  ].join('\n')

  const content = [{ type: 'text', text }]
  if (SEND_IMAGES) {
    let image = sharp(png).resize(width, height)
    if (axMarks.length) {
      image = sharp(await image.png().toBuffer()).composite([{ input: overlaySvg(markList, region, width, height) }])
    }
    content.unshift({ type: 'image', data: (await image.jpeg({ quality: 80 }).toBuffer()).toString('base64'), mimeType: 'image/jpeg' })
  }
  return content
}

// Converts a mark or normalized (0-1000) point from the last observation to screen points.
export function toScreenPoint({ mark, x, y }) {
  if (!lastView) throw new Error('Call observe first.')
  if (mark !== undefined) {
    const found = lastView.marks.get(Number(mark))
    if (!found) throw new Error(`Mark ${mark} is not in the last observation. Call observe again.`)
    return { ...center(found.bounds), mark: found }
  }
  if (typeof x !== 'number' || typeof y !== 'number') throw new Error('Pass mark, or both x and y.')
  const r = lastView.region
  return {
    x: r.x + (Math.min(1000, Math.max(0, x)) / 1000) * r.width,
    y: r.y + (Math.min(1000, Math.max(0, y)) / 1000) * r.height,
  }
}
