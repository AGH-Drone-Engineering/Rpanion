import { describe, test, expect } from 'vitest'
import { transportOptions, powerLabel, signalLines, lossText, needsTunnelConfirm, powerError, txpowerMax } from './wfbModel.js'

describe('wfbModel', () => {
  test('transportOptions without wfb', () => {
    expect(transportOptions(false, 'RTSP').map(o => o.value)).toEqual(['RTSP', 'RTP'])
  })
  test('transportOptions with wfb enabled', () => {
    expect(transportOptions(true, 'RTSP').map(o => o.value)).toEqual(['RTSP', 'RTP', 'wfb'])
    expect(transportOptions(true, 'RTSP')[2].label).toBe('wfb-ng')
  })
  test('transportOptions disables wfb when video is off in the bundle', () => {
    expect(transportOptions(true, 'RTSP', true)[2]).toEqual({ label: 'wfb-ng (video off in bundle)', value: 'wfb', disabled: true })
    expect(transportOptions(true, 'RTSP', false)[2]).toEqual({ label: 'wfb-ng', value: 'wfb' })
  })
  test('transportOptions keeps a selected wfb', () => {
    expect(transportOptions(false, 'wfb').map(o => o.value)).toContain('wfb')
  })
  test('powerLabel', () => {
    expect(powerLabel('usb')).toBe('USB, limit 800 mBm')
    expect(powerLabel('external')).toBe('External, limit 3150 mBm')
  })

  test('lossText', () => {
    expect(lossText({ lossPct: null, lost: 0, fecRec: 0, windowS: 60 })).toBe('No packets')
    expect(lossText({ lossPct: 0.9, lost: 9, fecRec: 10, windowS: 60 })).toBe('0.9% (9 packets), FEC recovered 10')
  })

  test('signalLines', () => {
    expect(signalLines([])).toEqual(['No signal'])
    expect(signalLines([{ ant: 0, rssi: -79, snr: 18 }, { ant: 1, rssi: -80, snr: 17 }]))
      .toEqual(['ant0 -79 dBm, SNR 18 dB', 'ant1 -80 dBm, SNR 17 dB'])
  })
  test('powerError and txpowerMax', () => {
    expect(powerError('usb', 800)).toBe(null)
    expect(powerError('usb', '801')).toMatch(/^USB power allows at most 800 mBm.*External/)
    expect(powerError('external', 3150)).toBe(null)
    expect(powerError('external', 3151)).toBe('TX power must be 0 to 3150 mBm')
    expect(powerError('usb', '')).toBe('TX power must be 0 to 3150 mBm')
    expect(txpowerMax('usb')).toBe(800)
    expect(txpowerMax('external')).toBe(3150)
  })
  test('needsTunnelConfirm', () => {
    expect(needsTunnelConfirm({ viaTunnel: true })).toBe(true)
    expect(needsTunnelConfirm({})).toBe(false)
  })
})
