import { describe, expect, it } from 'vitest'
import { DAY_MS, customRange, defaultGroupBy, presetRange, toDateInputValue } from './dateRange'
import { formatDuration, formatPercent } from './format'

describe('presetRange', () => {
  it('anchors the start and leaves the end open', () => {
    const now = Date.UTC(2026, 11, 13)
    expect(presetRange('7d', now)).toEqual({ startMs: now - 7 * DAY_MS })
  })
})

describe('customRange', () => {
  it('covers both calendar days inclusively', () => {
    const range = customRange('2026-12-01', '2026-12-02')
    expect(range).not.toBeNull()
    expect(range!.endMs! - range!.startMs!).toBe(2 * DAY_MS - 1)
  })

  it('rejects an end before the start', () => {
    expect(customRange('2026-12-05', '2026-12-01')).toBeNull()
  })
})

describe('defaultGroupBy', () => {
  const now = Date.UTC(2026, 11, 13)
  it('picks a bucket size from the span', () => {
    expect(defaultGroupBy({ startMs: now - 30 * DAY_MS }, now)).toBe('day')
    expect(defaultGroupBy({ startMs: now - 90 * DAY_MS }, now)).toBe('week')
    expect(defaultGroupBy({ startMs: now - 365 * DAY_MS }, now)).toBe('month')
  })
})

describe('toDateInputValue', () => {
  it('formats a local date as YYYY-MM-DD', () => {
    expect(toDateInputValue(new Date(2026, 0, 5, 23, 30).getTime())).toBe('2026-01-05')
  })
})

describe('format helpers', () => {
  it('shows an unknown value as a dash rather than zero', () => {
    expect(formatPercent(null)).toBe('—')
    expect(formatPercent(0.666)).toBe('67%')
  })

  it('formats durations compactly', () => {
    expect(formatDuration(45_000)).toBe('45s')
    expect(formatDuration(192_000)).toBe('3m 12s')
    expect(formatDuration(3_600_000)).toBe('1h 0m')
    expect(formatDuration(null)).toBe('—')
  })
})
