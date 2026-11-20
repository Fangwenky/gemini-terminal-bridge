// Wrapper for the native gcu-helper binary (app/Helper.swift): window capture, OCR,
// and background input posted to one process.
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HELPER = process.env.GCU_HELPER || fileURLToPath(new URL('../build/gcu-helper', import.meta.url))

export function helper(command, options = {}, flags = [], input = undefined) {
  const args = [command]
  for (const [key, value] of Object.entries(options)) {
    if (value !== undefined && value !== null) args.push(`--${key}`, String(value))
  }
  for (const flag of flags) args.push(`--${flag}`)
  return new Promise((resolve, reject) => {
    const child = execFile(HELPER, args, { timeout: 20000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      let result = null
      try { result = JSON.parse(stdout) } catch {}
      if (result?.ok) return resolve(result)
      reject(new Error(`gcu-helper ${command}: ${result?.error || error?.message || 'no output'}`))
    })
    child.stdin.end(input ?? '')
  })
}

// agent-desktop window ids look like "w-16426"; the number is the CGWindowID.
export const windowNumber = id => Number(String(id).replace(/^w-/, ''))
