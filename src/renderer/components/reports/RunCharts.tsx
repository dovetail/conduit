import React from 'react'
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import type { TimeSeriesRow } from '@shared/types'
import { formatCount } from './format'

const COMPLETED_COLOR = '#6366f1'
const FAILED_COLOR = '#ef4444'
const TOKEN_COLOR = '#8b5cf6'

const axisTick = { fontSize: 11, fill: 'var(--text-secondary)' }
const tooltipStyle = {
  background: 'var(--bg-primary)',
  border: '1px solid var(--border)',
  borderRadius: 6,
  fontSize: 12,
  color: 'var(--text-primary)',
}

export function ReportPanel({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="rounded-lg border border-[var(--border)] bg-[var(--bg-secondary)] p-4">
      <h2 className="mb-3 text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)]">{title}</h2>
      {children}
    </section>
  )
}

export function EmptyChart({ message = 'No runs in this period' }: { message?: string }) {
  return <div className="flex h-[220px] items-center justify-center text-xs text-[var(--text-secondary)]">{message}</div>
}

export function RunsOverTimeChart({ rows }: { rows: TimeSeriesRow[] }) {
  if (rows.every((r) => r.runCount === 0)) return <EmptyChart />
  return (
    <ResponsiveContainer width="100%" height={220}>
      <BarChart data={rows} margin={{ top: 8, right: 8, bottom: 0, left: -12 }}>
        <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
        <XAxis dataKey="period" tick={axisTick} tickLine={false} axisLine={false} minTickGap={16} />
        <YAxis allowDecimals={false} tick={axisTick} tickLine={false} axisLine={false} />
        <Tooltip cursor={{ fill: 'var(--border)', fillOpacity: 0.3 }} contentStyle={tooltipStyle} />
        <Legend iconType="circle" wrapperStyle={{ fontSize: 12 }} />
        <Bar dataKey="completedCount" name="Completed" stackId="runs" fill={COMPLETED_COLOR} />
        <Bar dataKey="failedCount" name="Failed" stackId="runs" fill={FAILED_COLOR} radius={[3, 3, 0, 0]} />
      </BarChart>
    </ResponsiveContainer>
  )
}

export function TokensOverTimeChart({ rows }: { rows: TimeSeriesRow[] }) {
  if (rows.every((r) => r.totalTokens === 0)) return <EmptyChart message="No token usage reported in this period" />
  return (
    <ResponsiveContainer width="100%" height={220}>
      <BarChart data={rows} margin={{ top: 8, right: 8, bottom: 0, left: -4 }}>
        <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
        <XAxis dataKey="period" tick={axisTick} tickLine={false} axisLine={false} minTickGap={16} />
        <YAxis tickFormatter={(v: number) => formatCount(v)} tick={axisTick} tickLine={false} axisLine={false} width={48} />
        <Tooltip
          cursor={{ fill: 'var(--border)', fillOpacity: 0.3 }}
          contentStyle={tooltipStyle}
          formatter={(value: number) => [formatCount(value), 'Tokens']}
        />
        <Bar dataKey="totalTokens" name="Tokens" fill={TOKEN_COLOR} radius={[3, 3, 0, 0]} />
      </BarChart>
    </ResponsiveContainer>
  )
}
