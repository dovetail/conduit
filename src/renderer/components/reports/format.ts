const NO_VALUE = '—'

export function formatPercent(rate: number | null): string {
  return rate === null ? NO_VALUE : `${Math.round(rate * 100)}%`
}

export function formatCount(value: number | null): string {
  if (value === null) return NO_VALUE
  return new Intl.NumberFormat('en-AU', { notation: 'compact', maximumFractionDigits: 1 }).format(value)
}

export function formatUsd(value: number | null): string {
  if (value === null) return NO_VALUE
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 }).format(value)
}

export function formatDuration(ms: number | null): string {
  if (ms === null) return NO_VALUE
  const totalSeconds = Math.round(ms / 1000)
  if (totalSeconds < 60) return `${totalSeconds}s`
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (minutes < 60) return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`
  const hours = Math.floor(minutes / 60)
  return `${hours}h ${minutes % 60}m`
}
