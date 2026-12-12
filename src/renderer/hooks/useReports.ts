import { useEffect, useState } from 'react'
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '@renderer/lib/ipc'
import {
  customRange,
  presetRange,
  viewerUtcOffsetMinutes,
  type RangePreset,
} from '@renderer/components/reports/dateRange'
import type { DateRange, ReportGroupBy, ReportQuery, TimeSeriesQuery } from '@shared/types'

export interface RangeSelection {
  preset: RangePreset
  range: DateRange
}

type FixedPreset = Exclude<RangePreset, 'custom'>

export function useReportRange(initial: FixedPreset = '30d') {
  const [selection, setSelection] = useState<RangeSelection>(() => ({
    preset: initial,
    range: presetRange(initial, Date.now()),
  }))

  const selectPreset = (preset: FixedPreset) =>
    setSelection({ preset, range: presetRange(preset, Date.now()) })

  const selectCustom = (startDate: string, endDate: string) => {
    const range = customRange(startDate, endDate)
    if (range) setSelection({ preset: 'custom', range })
  }

  return { selection, selectPreset, selectCustom }
}

export function useReportsRefreshOnRunChange() {
  const queryClient = useQueryClient()
  useEffect(
    () =>
      api.onRunStatusChange(() => {
        void queryClient.invalidateQueries({ queryKey: ['reports'] })
      }),
    [queryClient]
  )
}

export function useReportStats(query: ReportQuery) {
  return useQuery({
    queryKey: ['reports', 'stats', query],
    queryFn: () => api.reports.stats(query),
    placeholderData: keepPreviousData,
  })
}

export function useReportTimeSeries(query: Omit<TimeSeriesQuery, 'utcOffsetMinutes'> & { groupBy: ReportGroupBy }) {
  const utcOffsetMinutes = viewerUtcOffsetMinutes()
  return useQuery({
    queryKey: ['reports', 'timeseries', { ...query, utcOffsetMinutes }],
    queryFn: () => api.reports.timeseries({ ...query, utcOffsetMinutes }),
    placeholderData: keepPreviousData,
  })
}

export function useReportLeaderboard(range: DateRange) {
  return useQuery({
    queryKey: ['reports', 'leaderboard', range],
    queryFn: () => api.reports.leaderboard(range),
    placeholderData: keepPreviousData,
  })
}