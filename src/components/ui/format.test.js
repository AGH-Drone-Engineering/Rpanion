import { describe, test, expect } from 'vitest'
import { formatBattery } from './format.js'

describe('format', () => {
  test('formatBattery', () => {
    expect(formatBattery(null)).toBe('-')
    expect(formatBattery({ voltage: 12.42, current: 3.21, remaining: 76 })).toBe('12.4 V · 3.2 A · 76%')
    expect(formatBattery({ voltage: 16.8, current: null, remaining: null })).toBe('16.8 V')
    expect(formatBattery({ voltage: null, current: null, remaining: null })).toBe('-')
  })
})
