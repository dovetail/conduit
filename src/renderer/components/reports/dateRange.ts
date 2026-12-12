import type { DateRange, ReportGroupBy } from '@shared/types'

export const DAY_MS = 86_400_000

export type RangePreset = '7d' | '30d' | '90d' | 'custom'

export const PRESET_DAYS: Record<Exclude<RangePreset, 'custom'>, number> = { '7d': 7, '30d': 30, '90d': 90 }

/**
 * A preset is open-ended at the end so runs started after the page loaded are
 * still counted; only the window start is anchored to when the preset was picked.
 */
export function presetRange(preset: Exclude<RangePreset, 'custom'>, now: number): DateRange {
  return { startMs: now - PRESET_DAYS[preset] * DAY_MS }
}

function localDayStart(dateValue: string, dayOffset = 0): number {
  const [year, month, day] = dateValue.split('-').map(Number)
  return new Date(year, month - 1, day + dayOffset).getTime()
}

/** Inclusive calendar dates (`YYYY-MM-DD`) in the viewer's local time zone. */
export function customRange(startDate: string, endDate: string): DateRange | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) return null
  const startMs = localDayStart(startDate)
  const endMs = localDayStart(endDate, 1) - 1
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs > endMs) return null
  return { startMs, endMs }
}

/** Day buckets for short ranges, weeks for quarters, months beyond that. */
export function defaultGroupBy(range: DateRange, now: number): ReportGroupBy {
  const span = (range.endMs ?? now) - (range.startMs ?? now)
  if (span <= 45 * DAY_MS) return 'day'
  if (span <= 180 * DAY_MS) return 'week'
  return 'month'
}

/** Minutes east of UTC for the viewer, so server-side buckets match their calendar. */
export function viewerUtcOffsetMinutes(date: Date = new Date()): number {
  return -date.getTimezoneOffset()
}

export function toDateInputValue(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}
