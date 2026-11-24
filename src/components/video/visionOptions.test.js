import { describe, test, expect } from 'vitest'
import {
  IP_PRESETS, sizeKey, parseSize, rotatedSize, sameAspect, scaledSizes, resolutionOptions, fitSize,
  divisorsOf, fitRate, cameraRates, capLabel, formatName, isIpCap, isEncodedCap, compressionOptions,
  preferredCap, defaultCap, defaultFps
} from './visionOptions.js'

const keys = (sizes) => sizes.map(sizeKey)

describe('resolution lists', () => {
  test('1080p keeps the camera aspect ratio, largest first', () => {
    expect(keys(scaledSizes(1920, 1080))).toEqual([
      '1920x1080', '1440x810', '1280x720', '960x540', '854x480', '640x360', '480x270', '320x180'
    ])
  })

  test('720p', () => {
    expect(keys(scaledSizes(1280, 720))).toEqual([
      '1280x720', '960x540', '854x480', '640x360', '480x270', '320x180', '160x90'
    ])
  })

  test('640x480 stays 4:3', () => {
    expect(keys(scaledSizes(640, 480))).toEqual([
      '640x480', '480x360', '320x240', '240x180', '160x120', '80x60'
    ])
  })

  test('every listed size is not larger than the camera mode and has even dimensions', () => {
    for (const [w, h] of [[1920, 1080], [1280, 720], [640, 480], [1640, 922], [2592, 1944]]) {
      for (const size of scaledSizes(w, h)) {
        expect(size[0]).toBeLessThanOrEqual(w)
        expect(size[1]).toBeLessThanOrEqual(h)
        expect(size[0] % 2).toBe(0)
        expect(size[1] % 2).toBe(0)
        expect(sameAspect(size, [w, h])).toBe(true)
      }
    }
  })

  test('4:3 sizes never appear for a 16:9 camera and the reverse', () => {
    expect(keys(scaledSizes(1280, 720))).not.toContain('640x480')
    expect(keys(scaledSizes(640, 480))).not.toContain('640x360')
  })

  test('odd sizes are listed only when requested', () => {
    expect(keys(scaledSizes(721, 405))).toEqual(['640x360', '480x270', '320x180'])
    expect(keys(scaledSizes(721, 405, { evenOnly: false }))[0]).toBe('721x405')
  })

  test('90 and 270 degree rotation swap width and height', () => {
    const cap = { width: 1280, height: 720 }
    expect(keys(resolutionOptions(cap, 0))[0]).toBe('1280x720')
    for (const rotation of [90, 270]) {
      expect(keys(resolutionOptions(cap, rotation))).toEqual([
        '720x1280', '540x960', '480x854', '360x640', '270x480', '180x320', '90x160'
      ])
    }
    expect(keys(resolutionOptions(cap, 180))).toEqual(keys(resolutionOptions(cap, 0)))
  })

  test('IP sources get the preset list, swapped for rotation', () => {
    expect(resolutionOptions(null, 0)).toEqual(IP_PRESETS)
    expect(keys(resolutionOptions(null, 90))).toEqual(['720x1280', '540x960', '360x640', '180x320'])
  })

  test('rotatedSize and sizeKey', () => {
    expect(rotatedSize([640, 360], 90)).toEqual([360, 640])
    expect(rotatedSize([640, 360], '270')).toEqual([360, 640])
    expect(rotatedSize([640, 360], 180)).toEqual([640, 360])
    expect(sizeKey([640, 360])).toBe('640x360')
    expect(parseSize('640x360')).toEqual([640, 360])
    expect(parseSize('bad')).toBeNull()
  })

  test('aspect ratio comparison allows the 1% the backend allows', () => {
    expect(sameAspect([1280, 720], [1640, 922])).toBe(true)
    expect(sameAspect([640, 480], [1280, 720])).toBe(false)
  })
})

describe('size selection after a change of camera mode', () => {
  const options = [[1280, 720], [960, 540], [640, 360], [320, 180]]

  test('keeps a listed size', () => {
    expect(fitSize(options, '640x360')).toBe('640x360')
  })

  test('takes the largest listed size that is not larger than the saved one', () => {
    expect(fitSize(options, '800x450')).toBe('640x360')
    expect(fitSize(options, '1920x1080')).toBe('1280x720')
  })

  test('takes the smallest size when the saved one is smaller than all', () => {
    expect(fitSize(options, '160x90')).toBe('320x180')
  })

  test('takes the first size for an unusable key', () => {
    expect(fitSize(options, '')).toBe('1280x720')
  })
})

describe('frame rate options', () => {
  test('divisors of the camera rate', () => {
    expect(divisorsOf(30)).toEqual([30, 15, 10, 6, 5, 3, 2, 1])
    expect(divisorsOf(25)).toEqual([25, 5, 1])
    expect(divisorsOf(60)).toEqual([60, 30, 20, 15, 12, 10, 6, 5, 4, 3, 2, 1])
    expect(divisorsOf(1)).toEqual([1])
  })

  test('a saved rate that is still a divisor is kept', () => {
    expect(fitRate(divisorsOf(30), 15)).toBe(15)
    expect(fitRate(divisorsOf(60), 15)).toBe(15)
  })

  test('a saved rate is fitted to the nearest divisor after the camera rate changed', () => {
    expect(fitRate(divisorsOf(25), 15)).toBe(25)
    expect(fitRate(divisorsOf(25), 20)).toBe(25)
    expect(fitRate(divisorsOf(30), 24)).toBe(30)
    expect(fitRate(divisorsOf(30), 12)).toBe(10)
    expect(fitRate(divisorsOf(10), 15)).toBe(10)
    expect(fitRate(divisorsOf(30), 1)).toBe(1)
  })

  test('the higher divisor wins a tie', () => {
    expect(fitRate([20, 10], 15)).toBe(20)
    expect(fitRate([10, 20], 15)).toBe(20)
  })

  test('string values from a saved setting work', () => {
    expect(fitRate(divisorsOf(30), '15')).toBe(15)
  })

  test('camera rates come from the listed rates', () => {
    const cap = { fpsmax: 0, fps: [{ value: '30' }, { value: '15' }, { value: '30' }, { value: '7.5' }, { value: '-1' }] }
    expect(cameraRates(cap)).toEqual([30, 15, 7])
  })

  test('camera rates for a mode that reports only a maximum include the maximum', () => {
    expect(cameraRates({ fpsmax: 30, fps: [] })).toEqual([30, 25, 24, 20, 15, 12, 10, 5])
    expect(cameraRates({ fpsmax: '45', fps: [] })).toEqual([45, 40, 30, 25, 24, 20, 15, 12, 10, 5])
    expect(cameraRates({ fpsmax: 0, fps: [] })).toEqual([])
    expect(cameraRates(null)).toEqual([])
  })
})

describe('camera mode labels', () => {
  test('format names', () => {
    expect(formatName('image/jpeg')).toBe('MJPEG')
    expect(formatName('video/x-raw')).toBe('raw')
    expect(formatName('video/x-h264')).toBe('H.264')
    expect(formatName('video/x-bayer')).toBe('video/x-bayer')
  })

  test('label with the maximum rate', () => {
    expect(capLabel({ width: 1280, height: 720, format: 'image/jpeg', fpsmax: 0, fps: [{ value: '30' }, { value: '15' }] })).toBe('1280x720 MJPEG (max 30 fps)')
    expect(capLabel({ width: 1920, height: 1080, format: 'video/x-raw', fpsmax: 5, fps: [] })).toBe('1920x1080 raw (max 5 fps)')
    expect(capLabel({ width: 640, height: 480, format: 'video/x-raw', fpsmax: 0, fps: [] })).toBe('640x480 raw')
  })

  test('IP and encoded modes', () => {
    expect(isIpCap({ width: 1, height: 1 })).toBe(true)
    expect(isIpCap({ width: 640, height: 480 })).toBe(false)
    expect(isIpCap(undefined)).toBe(false)
    expect(isEncodedCap({ format: 'video/x-h264' })).toBe(true)
    expect(isEncodedCap({ format: 'image/jpeg' })).toBe(false)
  })
})

describe('compression labels', () => {
  test('follow the encoders of the device', () => {
    const csiPi4 = compressionOptions({ H264: 'hardware', H265: 'software' })
    expect(csiPi4.map((o) => o.label)).toEqual(['H.264', 'H.265 (software)'])
    expect(csiPi4[0].encoder).toBe('hardware')
    const noH265 = compressionOptions({ H264: 'software', H265: null })
    expect(noH265[1]).toEqual({ value: 'H265', label: 'H.265 (not available)', encoder: null, disabled: true })
    expect(compressionOptions(null).map((o) => o.label)).toEqual(['H.264', 'H.265'])
  })
})

describe('default camera mode', () => {
  const raw = { value: '1920x1080xx-raw', width: 1920, height: 1080, format: 'video/x-raw', fpsmax: 5, fps: [] }
  const mjpeg = { value: '1280x720ximage/jpeg', width: 1280, height: 720, format: 'image/jpeg', fpsmax: 0, fps: [{ value: '15' }, { value: '30' }, { value: '5' }] }
  const mjpegSmall = { value: '640x480ximage/jpeg', width: 640, height: 480, format: 'image/jpeg', fpsmax: 30, fps: [] }

  test('prefers MJPEG 1280x720 at its highest listed rate', () => {
    expect(preferredCap([raw, mjpegSmall, mjpeg])).toBe(mjpeg)
    expect(defaultCap([raw, mjpegSmall, mjpeg])).toBe(mjpeg)
    expect(defaultFps(mjpeg, [raw, mjpeg])).toBe(30)
  })

  test('uses the maximum rate of the preferred mode when it reports one', () => {
    expect(defaultFps({ ...mjpeg, fpsmax: 25 }, [{ ...mjpeg, fpsmax: 25 }])).toBe(25)
  })

  test('falls back to the first mode without MJPEG 1280x720', () => {
    expect(preferredCap([raw, mjpegSmall])).toBeNull()
    expect(defaultCap([raw, mjpegSmall])).toBe(raw)
    expect(defaultFps(raw, [raw, mjpegSmall])).toBe(5)
    const listed = { value: '640x480xx-raw', width: 640, height: 480, format: 'video/x-raw', fpsmax: 0, fps: [{ value: '15' }, { value: '30' }] }
    expect(defaultFps(listed, [listed])).toBe('15')
  })

  test('handles no modes', () => {
    expect(defaultCap([])).toBeNull()
    expect(defaultCap(undefined)).toBeNull()
    expect(defaultFps(null, [])).toBe(30)
  })
})
