// Pure helpers for the stream and Onboard Vision Output option lists

export const IP_PRESETS = [[1280, 720], [960, 540], [640, 360], [320, 180]]

// Scale factors as [numerator, denominator]
const SCALES = [[1, 1], [3, 4], [2, 3], [1, 2], [1, 3], [3, 8], [1, 4], [1, 6], [1, 8]]

const STANDARD_SIZES = [
  [1920, 1080], [1280, 720], [960, 540], [854, 480], [640, 360], [480, 270], [320, 180],
  [1920, 1200], [1280, 800], [640, 400],
  [1600, 1200], [1280, 960], [1024, 768], [800, 600], [640, 480], [480, 360], [320, 240], [160, 120]
]

// Rates offered for cameras that only report a maximum
const STANDARD_RATES = [120, 90, 75, 60, 50, 48, 40, 30, 25, 24, 20, 15, 12, 10, 5]

// Relative aspect ratio difference accepted by the backend
export const ASPECT_TOLERANCE = 0.01

// MJPEG 1280x720 is the default USB camera mode (docs/video.md, Camera mode of USB cameras)
export function preferredCap(caps) {
  return (caps || []).find(c => c.format === 'image/jpeg' && Number(c.width) === 1280 && Number(c.height) === 720) || null
}

// Mode to select when nothing is saved: the preferred mode, else the first one
export function defaultCap(caps) {
  return preferredCap(caps) || (caps && caps.length > 0 ? caps[0] : null)
}

// Rate to select for a mode: the preferred mode starts at its highest rate, others at the maximum or the first listed rate
export function defaultFps(cap, caps) {
  const max = Number(cap?.fpsmax) || 0
  const listed = (cap?.fps || []).map(f => Number(f.value)).filter(v => v > 0)
  if (cap && preferredCap(caps) === cap && max === 0 && listed.length > 0) return Math.max(...listed)
  if (max > 0) return max
  return cap?.fps?.length > 0 ? cap.fps[0].value : 30
}

export const sizeKey = (size) => `${size[0]}x${size[1]}`

export function parseSize(key) {
  const m = /^(\d+)x(\d+)$/.exec(key || '')
  return m ? [Number(m[1]), Number(m[2])] : null
}

export function rotatedSize(size, rotation) {
  return Number(rotation) === 90 || Number(rotation) === 270 ? [size[1], size[0]] : size
}

export function sameAspect(a, b) {
  const ratio = b[0] / b[1]
  return Math.abs(a[0] / a[1] - ratio) / ratio <= ASPECT_TOLERANCE
}

// Sizes up to the camera mode with the same aspect ratio, largest first. The camera mode is first.
export function scaledSizes(width, height, { evenOnly = true } = {}) {
  const found = new Map()
  const add = (w, h) => {
    if (w > width || h > height || !sameAspect([w, h], [width, height])) return
    if (evenOnly && (w % 2 !== 0 || h % 2 !== 0)) return
    found.set(`${w}x${h}`, [w, h])
  }
  for (const [num, den] of SCALES) {
    if ((width * num) % den === 0 && (height * num) % den === 0) {
      add((width * num) / den, (height * num) / den)
    }
  }
  for (const [w, h] of STANDARD_SIZES) add(w, h)
  return [...found.values()].sort((a, b) => b[0] * b[1] - a[0] * a[1])
}

// Sizes for an output after rotation. cap is a camera mode {width, height}; null means an IP source.
export function resolutionOptions(cap, rotation, { evenOnly = true } = {}) {
  const base = cap ? scaledSizes(cap.width, cap.height, { evenOnly }) : IP_PRESETS
  return base.map((size) => rotatedSize(size, rotation))
}

// Largest option not above the saved size, else the smallest. Keeps the saved key when it is listed.
export function fitSize(options, key) {
  if (options.length === 0) return key
  if (options.some((size) => sizeKey(size) === key)) return key
  const saved = parseSize(key)
  if (!saved) return sizeKey(options[0])
  const area = saved[0] * saved[1]
  const sorted = [...options].sort((a, b) => b[0] * b[1] - a[0] * a[1])
  return sizeKey(sorted.find((size) => size[0] * size[1] <= area) || sorted[sorted.length - 1])
}

// Rates that divide n evenly in frames: 30 gives 30, 15, 10, 6, 5, 3, 2, 1
export function divisorsOf(n) {
  const out = []
  for (let d = 1; d <= n; d++) if (n % d === 0) out.push(n / d)
  return out
}

// Option nearest to value; the higher one when two are equally near, as the producer fits it
export function fitRate(options, value) {
  const wanted = Number(value)
  if (options.length === 0 || !Number.isFinite(wanted)) return options.length ? options[0] : wanted
  return options.reduce((best, option) => {
    const diff = Math.abs(option - wanted)
    const bestDiff = Math.abs(best - wanted)
    return diff < bestDiff || (diff === bestDiff && option > best) ? option : best
  })
}

// Frame rates of a camera mode, highest first
export function cameraRates(cap) {
  if (!cap) return []
  const listed = (cap.fps || []).map((f) => Math.floor(Number(f.value))).filter((n) => n >= 1)
  if (listed.length > 0) return [...new Set(listed)].sort((a, b) => b - a)
  const max = Math.floor(Number(cap.fpsmax))
  if (!(max >= 1)) return []
  return [...new Set([max, ...STANDARD_RATES.filter((r) => r < max)])].sort((a, b) => b - a)
}

const FORMAT_NAMES = {
  'image/jpeg': 'MJPEG',
  'video/x-raw': 'raw',
  'video/x-h264': 'H.264',
  'video/x-h265': 'H.265'
}

export const formatName = (format) => FORMAT_NAMES[format] || format

// "1280x720 MJPEG (max 30 fps)"
export function capLabel(cap) {
  const max = cameraRates(cap)[0]
  return `${cap.width}x${cap.height} ${formatName(cap.format)}${max ? ` (max ${max} fps)` : ''}`
}

export const isIpCap = (cap) => !!cap && cap.width <= 1 && cap.height <= 1

// Camera modes that already carry encoded video are streamed as they are
export const isEncodedCap = (cap) => !!cap && (cap.format === 'video/x-h264' || cap.format === 'video/x-h265')

// Option label without the encoder kind that older servers append
export const compressionLabel = (option) => option.disabled ? option.label : option.label.replace(/ \((software|hardware)\)$/, '')

// Compression choices for a device's encoders ({H264, H265}: 'hardware' | 'software' | null),
// as server/videostream.js compressionOptions() labels them
export function compressionOptions(encoders) {
  const h264 = encoders ? encoders.H264 : undefined
  const h265 = encoders ? encoders.H265 : undefined
  return [
    { value: 'H264', label: 'H.264', encoder: h264 ?? null, disabled: false },
    h265 === null
      ? { value: 'H265', label: 'H.265 (not available)', encoder: null, disabled: true }
      : { value: 'H265', label: 'H.265', encoder: h265 ?? null, disabled: false }
  ]
}
