// Screen capture + Set-of-Mark overlay.
// Produces one image Gemini can look at, with numbered boxes on the accessibility
// elements it can act on, and remembers how image coordinates map to screen points.
import sharp from 'sharp'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { desktop } from './desktop.mjs'
import { ensureAllowed, SCREEN } from './policy.mjs'

const MAX_SIDE = Number(process.env.GCU_MAX_SIDE || 1366)
const MAX_MARKS = Number(process.env.GCU_MAX_MARKS || 120)
// Unnamed elements with these roles are layout wrappers; marking them only adds noise.
const CONTAINER_ROLES = new Set(['group', 'generic', 'scrollarea', 'webarea', 'splitgroup', 'layoutarea', 'unknown', 'section', 'region'])
const COLORS = ['#e6194b', '#3cb44b', '#4363d8', '#f58231', '#911eb4', '#008080', '#f032e6', '#9a6324']

// The most recent observation. Actions resolve marks and normalized coordinates against it.
export let lastView = null

const area = b => Math.max(0, b.width) * Math.max(0, b.height)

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

export async function listWindows(app) {
  const windows = await desktop('list-windows', app ? { app } : {})
  return windows.filter(window => window.visible && !window.minimized && window.bounds)
}

// Picks the window to observe: explicit id, else the app's focused/largest window,
// else the globally focused window. Returns null for "whole screen".
export async function resolveWindow({ app, window_id: windowId } = {}) {
  if (windowId) {
    const all = await listWindows()
    const match = all.find(window => window.id === windowId)
    if (!match) throw new Error(`Window ${windowId} is not visible. Call list_windows.`)
    return match
  }
  const candidates = (await listWindows(app)).filter(window => area(window.bounds) >= 10000)
  if (app && !candidates.length) throw new Error(`No visible window for "${app}". Use open_app first.`)
  const focused = candidates.find(window => window.is_focused)
  if (focused || !app) return focused || null
  return candidates.reduce((best, window) => (area(window.bounds) > area(best.bounds) ? window : best))
}

async function captureDisplay(region) {
  const displays = await desktop('list-displays')
  const center = { x: region.x + region.width / 2, y: region.y + region.height / 2, width: 1, height: 1 }
  let index = displays.findIndex(display => intersect(display.bounds, center))
  if (index < 0) index = Math.max(0, displays.findIndex(display => display.is_primary))
  const display = displays[index]
  const directory = await mkdtemp(join(tmpdir(), 'gcu-'))
  const file = join(directory, 'screen.png')
  try {
    await desktop('screenshot', { screen: index, output_path: file })
    return { display, png: await readFile(file) }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function collectMarks(window, region) {
  if (!window) return []
  let snapshot
  const options = { window_id: window.id, interactive_only: true, include_bounds: true, compact: true, max_depth: 30 }
  for (let attempt = 0; attempt < 2 && !snapshot; attempt++) {
    // A freshly launched window often has no accessibility tree for a moment; retry once.
    if (attempt) await new Promise(resolve => setTimeout(resolve, 700))
    snapshot = await desktop('snapshot', options).catch(() => null)
  }
  // Apps with no usable accessibility tree still work through coordinates.
  if (!snapshot) return []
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
      kept.push({ ref: node.ref_id, role: node.role, label, actions: node.available_actions || [], bounds })
    }
    for (const child of node.children || []) visit(child)
  }
  visit(snapshot.tree)
  return kept.map((mark, index) => ({ id: index + 1, ...mark }))
}

function overlaySvg(marks, region, width, height) {
  const sx = width / region.width
  const sy = height / region.height
  const parts = marks.map(mark => {
    const color = COLORS[mark.id % COLORS.length]
    const x = (mark.bounds.x - region.x) * sx
    const y = (mark.bounds.y - region.y) * sy
    const w = mark.bounds.width * sx
    const h = mark.bounds.height * sy
    const text = String(mark.id)
    const labelWidth = 7 * text.length + 6
    // Label sits inside the box's top-left corner so it is never confused with a neighbour.
    const labelY = y
    return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" fill="none" stroke="${color}" stroke-width="1.5"/>`
      + `<rect x="${x.toFixed(1)}" y="${labelY.toFixed(1)}" width="${labelWidth}" height="14" fill="${color}"/>`
      + `<text x="${(x + 3).toFixed(1)}" y="${(labelY + 11).toFixed(1)}" font-family="Menlo, monospace" font-size="11" font-weight="bold" fill="#fff">${text}</text>`
  })
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${parts.join('')}</svg>`)
}

// Captures the target window (or the whole display) and returns MCP content blocks.
export async function observe({ app, window_id, marks = true, focus = true, wholeScreen = false } = {}) {
  const window = wholeScreen ? null : await resolveWindow({ app, window_id })
  await ensureAllowed(window ? window.app_name : SCREEN)
  if (window && focus && !window.is_focused) {
    await desktop('focus-window', { window_id: window.id }).catch(() => {})
  }
  const probe = window ? window.bounds : { x: 0, y: 0, width: 1, height: 1 }
  const { display, png } = await captureDisplay(probe)
  const region = window ? intersect(window.bounds, display.bounds) : { ...display.bounds }
  if (!region) throw new Error('The window is off screen.')

  const scale = display.scale || 1
  const crop = {
    left: Math.round((region.x - display.bounds.x) * scale),
    top: Math.round((region.y - display.bounds.y) * scale),
    width: Math.round(region.width * scale),
    height: Math.round(region.height * scale),
  }
  const meta = await sharp(png).metadata()
  crop.width = Math.min(crop.width, meta.width - crop.left)
  crop.height = Math.min(crop.height, meta.height - crop.top)

  const fit = Math.min(1, MAX_SIDE / Math.max(crop.width, crop.height))
  const width = Math.round(crop.width * fit)
  const height = Math.round(crop.height * fit)
  const markList = marks ? await collectMarks(window, region) : []

  let image = sharp(png).extract(crop).resize(width, height)
  if (markList.length) {
    image = sharp(await image.png().toBuffer()).composite([{ input: overlaySvg(markList, region, width, height) }])
  }
  const jpeg = await image.jpeg({ quality: 82 }).toBuffer()

  lastView = {
    wholeScreen: !window,
    app: window?.app_name ?? null,
    windowId: window?.id ?? null,
    title: window?.title ?? null,
    region,
    width,
    height,
    marks: new Map(markList.map(mark => [mark.id, mark])),
  }

  const header = window
    ? `Window "${window.title || ''}" of ${window.app_name} (window_id ${window.id}).`
    : 'Whole screen.'
  const lines = markList.map(mark => `[${mark.id}] ${mark.role}${mark.label ? ` "${mark.label}"` : ''}`)
  const text = [
    header,
    `Image ${width}x${height}. For x/y arguments use coordinates normalized to 0-1000 across this image (0,0 = top-left, 1000,1000 = bottom-right).`,
    markList.length
      ? `Numbered boxes are clickable elements; prefer passing mark=<number>:\n${lines.join('\n')}`
      : 'No accessibility marks for this view; use x/y coordinates.',
  ].join('\n')

  return [
    { type: 'image', data: jpeg.toString('base64'), mimeType: 'image/jpeg' },
    { type: 'text', text },
  ]
}

// Converts a mark or normalized (0-1000) point from the last observation to screen points.
export function toScreenPoint({ mark, x, y }) {
  if (!lastView) throw new Error('Call observe first.')
  if (mark !== undefined) {
    const found = lastView.marks.get(Number(mark))
    if (!found) throw new Error(`Mark ${mark} is not in the last observation. Call observe again.`)
    const b = found.bounds
    return { x: b.x + b.width / 2, y: b.y + b.height / 2, mark: found }
  }
  if (typeof x !== 'number' || typeof y !== 'number') throw new Error('Pass mark, or both x and y.')
  const r = lastView.region
  return {
    x: r.x + (Math.min(1000, Math.max(0, x)) / 1000) * r.width,
    y: r.y + (Math.min(1000, Math.max(0, y)) / 1000) * r.height,
  }
}
