const UNITS = ['B', 'KB', 'MB', 'GB', 'TB']

function scale (value, unitIndex) {
  let v = Number(value)
  if (!Number.isFinite(v)) return null
  let i = unitIndex
  while (Math.abs(v) >= 1024 && i < UNITS.length - 1) {
    v /= 1024
    i++
  }
  const digits = i === unitIndex || v >= 100 ? 0 : 1
  return `${v.toFixed(digits)} ${UNITS[i]}`
}

// File size given in KB (/api/logfiles, /api/terminal/logs)
export function formatKB (kb) {
  return scale(kb, 1) ?? '-'
}

export function formatByteRate (bytesPerSec) {
  const s = scale(bytesPerSec, 0)
  return s === null ? '-' : `${s}/s`
}
