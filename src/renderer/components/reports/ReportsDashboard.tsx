import React from 'react'
import { DateRangePicker } from './DateRangePicker'
import { StatCard } from './StatCard'
import { RunsOverTimeChart, ReportPanel } from './RunCharts'
import { defaultGroupBy } from './dateRange'
import { formatCount, formatDuration, formatPercent, formatUsd } from './format'
import { useReportLeaderboard, useReportRange, useReportStats, useReportTimeSeries, useReportsRefreshOnRunChange } from '@renderer/hooks/useReports'
import { useUIStore } from '@renderer/store/ui'
import type { RunStats } from '@shared/types'

function valueOf(stats: RunStats | undefined, format: (s: RunStats) => string): string {
  return stats ? format(stats) : '…'
}

export function ReportsDashboard() {
  useReportsRefreshOnRunChange()
  const selectAgent = useUIStore((s) => s.selectAgent)
  const { selection, selectPreset, selectCustom } = useReportRange()
  const { range } = selection
  const groupBy = defaultGroupBy(range, Date.now())

  const stats = useReportStats(range)
  const series = useReportTimeSeries({ ...range, groupBy })
  const leaderboard = useReportLeaderboard(range)
  const s = stats.data

  return (
    <div className="flex h-full flex-col" style={{ background: 'var(--bg-primary)' }}>
      <div className="flex flex-shrink-0 items-center justify-between gap-4 border-b border-[var(--border)] px-5 py-3">
        <div className="min-w-0">
          <h1 className="text-sm font-semibold text-[var(--text-primary)]">Reports</h1>
          <p className="truncate text-xs text-[var(--text-secondary)]">Runs across the agents you can access</p>
        </div>
        <DateRangePicker selection={selection} onPreset={selectPreset} onCustom={selectCustom} />
      </div>

      <div className="flex-1 space-y-5 overflow-y-auto p-5">
        {(stats.isError || series.isError || leaderboard.isError) && (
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
          <StatCard
            label="Success rate"
            value={valueOf(s, (x) => formatPercent(x.successRate))}
            hint="Of finished runs"
          />
          <StatCard
            label="Tokens"
            value={valueOf(s, (x) => formatCount(x.totalTokens))}
            hint="Input and output"
          />
          <StatCard
            label="Cost"
            value={valueOf(s, (x) => formatUsd(x.totalCostUsd))}
            hint="As reported by the CLI"
          />
          <StatCard
            label="Avg duration"
            value={valueOf(s, (x) => formatDuration(x.avgDurationMs))}
            hint="Per run"
          />
        </div>

        <ReportPanel title="Runs over time">
          <RunsOverTimeChart rows={series.data ?? []} />
        </ReportPanel>

        <ReportPanel title="Agents">
          {leaderboard.data && leaderboard.data.length === 0 ? (
            <div className="py-6 text-center text-xs text-[var(--text-secondary)]">No runs in this period</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="text-[11px] uppercase tracking-wider text-[var(--text-secondary)]">
                  <tr>
                    <th className="pb-2 font-medium">Agent</th>
                    <th className="pb-2 font-medium">Runner</th>
                    <th className="pb-2 text-right font-medium">Runs</th>
                    <th className="pb-2 text-right font-medium">Success</th>
                    <th className="pb-2 text-right font-medium">Tokens</th>
                    <th className="pb-2 text-right font-medium">Cost</th>
                    <th className="pb-2 text-right font-medium">Avg duration</th>
                  </tr>
                </thead>
                <tbody className="text-[var(--text-primary)]">
                  {(leaderboard.data ?? []).map((row) => (
                    <tr
                      key={row.agentId}
                      onClick={() => selectAgent(row.agentId)}
                      className="cursor-pointer border-t border-[var(--border)] hover:bg-[var(--bg-primary)]"
                    >
                      <td className="max-w-[240px] truncate py-2 pr-3 font-medium">{row.agentName}</td>
                      <td className="py-2 pr-3 text-[var(--text-secondary)]">{row.runner}</td>
                      <td className="py-2 pr-3 text-right tabular-nums">{row.runCount}</td>
                      <td className="py-2 pr-3 text-right tabular-nums">{formatPercent(row.successRate)}</td>
                      <td className="py-2 pr-3 text-right tabular-nums">{formatCount(row.totalTokens)}</td>
                      <td className="py-2 pr-3 text-right tabular-nums">{formatUsd(row.totalCostUsd)}</td>
                      <td className="py-2 text-right tabular-nums">{formatDuration(row.avgDurationMs)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </ReportPanel>
      </div>
    </div>
  )
}
