import React from 'react'
import { DateRangePicker } from './DateRangePicker'
import { StatCard } from './StatCard'
import { ReportPanel, RunsOverTimeChart, TokensOverTimeChart } from './RunCharts'
import { defaultGroupBy } from './dateRange'
import { formatCount, formatDuration, formatPercent, formatUsd } from './format'
import { useReportRange, useReportStats, useReportTimeSeries, useReportsRefreshOnRunChange } from '@renderer/hooks/useReports'
import type { RunStats } from '@shared/types'

function valueOf(stats: RunStats | undefined, format: (s: RunStats) => string): string {
  return stats ? format(stats) : '…'
}

export function AgentReports({ agentId }: { agentId: string }) {
  useReportsRefreshOnRunChange()
  const { selection, selectPreset, selectCustom } = useReportRange()
  const { range } = selection
  const groupBy = defaultGroupBy(range, Date.now())

  const stats = useReportStats({ ...range, agentId })
  const series = useReportTimeSeries({ ...range, agentId, groupBy })
  const s = stats.data

  return (
    <div className="h-full overflow-y-auto">
      <div className="flex items-center justify-end border-b border-[var(--border)] px-5 py-3">
        <DateRangePicker selection={selection} onPreset={selectPreset} onCustom={selectCustom} />
      </div>

      <div className="space-y-5 p-5">
        {(stats.isError || series.isError) && (
          <div className="rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-400">
            Could not load reports. Try again in a moment.
          </div>
        )}

        <div className="grid grid-cols-2 gap-3 xl:grid-cols-5">
          <StatCard
            label="Runs"
            value={valueOf(s, (x) => formatCount(x.totalRuns))}
            hint={s ? `${s.completedRuns} completed · ${s.failedRuns} failed` : undefined}
          />
          <StatCard label="Success rate" value={valueOf(s, (x) => formatPercent(x.successRate))} hint="Of finished runs" />
          <StatCard label="Tokens" value={valueOf(s, (x) => formatCount(x.totalTokens))} hint="Input and output" />
          <StatCard label="Cost" value={valueOf(s, (x) => formatUsd(x.totalCostUsd))} hint="As reported by the CLI" />
          <StatCard label="Avg duration" value={valueOf(s, (x) => formatDuration(x.avgDurationMs))} hint="Per run" />
        </div>

        <div className="grid grid-cols-1 gap-5 xl:grid-cols-2">
          <ReportPanel title="Runs over time">
            <RunsOverTimeChart rows={series.data ?? []} />
          </ReportPanel>
          <ReportPanel title="Tokens over time">
            <TokensOverTimeChart rows={series.data ?? []} />
          </ReportPanel>
        </div>
      </div>
    </div>
  )
}
