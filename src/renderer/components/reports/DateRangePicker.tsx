import React, { useEffect, useState } from 'react'
import { cn } from '@renderer/lib/utils'
import { toDateInputValue, type RangePreset } from './dateRange'
import type { RangeSelection } from '@renderer/hooks/useReports'

type FixedPreset = Exclude<RangePreset, 'custom'>

const PRESETS: FixedPreset[] = ['7d', '30d', '90d']

interface DateRangePickerProps {
  selection: RangeSelection
  onPreset: (preset: FixedPreset) => void
  onCustom: (startDate: string, endDate: string) => void
}

export function DateRangePicker({ selection, onPreset, onCustom }: DateRangePickerProps) {
  const [start, setStart] = useState(() => toDateInputValue(selection.range.startMs ?? Date.now()))
  const [end, setEnd] = useState(() => toDateInputValue(selection.range.endMs ?? Date.now()))

  useEffect(() => {
    if (selection.preset !== 'custom') {
      setStart(toDateInputValue(selection.range.startMs ?? Date.now()))
      setEnd(toDateInputValue(Date.now()))
    }
  }, [selection])

  const pill = (active: boolean) =>
    cn(
      'px-2.5 py-1 text-xs font-medium rounded-md transition-colors',
      active
        ? 'bg-[var(--accent)]/15 text-[var(--accent)]'
        : 'text-[var(--text-secondary)] hover:bg-[var(--bg-secondary)] hover:text-[var(--text-primary)]'
    )

  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      {selection.preset === 'custom' && (
        <div className="flex items-center gap-1.5 text-xs text-[var(--text-secondary)]">
          <input
            type="date"
            value={start}
            max={end}
            onChange={(e) => {
              setStart(e.target.value)
              onCustom(e.target.value, end)
            }}
            className="rounded-md border border-[var(--border)] bg-[var(--bg-secondary)] px-2 py-1 text-xs text-[var(--text-primary)]"
          />
          <span>to</span>
          <input
            type="date"
            value={end}
            min={start}
            onChange={(e) => {
              setEnd(e.target.value)
              onCustom(start, e.target.value)
            }}
            className="rounded-md border border-[var(--border)] bg-[var(--bg-secondary)] px-2 py-1 text-xs text-[var(--text-primary)]"
          />
        </div>
      )}
      <div className="flex items-center gap-0.5 rounded-lg border border-[var(--border)] p-0.5">
        {PRESETS.map((preset) => (
          <button
            key={preset}
            type="button"
            onClick={() => onPreset(preset)}
            className={pill(selection.preset === preset)}
          >
            {preset}
          </button>
        ))}
        <button
          type="button"
          onClick={() => onCustom(start, end)}
          className={pill(selection.preset === 'custom')}
        >
          Custom
        </button>
      </div>
    </div>
  )
}
