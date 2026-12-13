import React from 'react'

interface StatCardProps {
  label: string
  value: string
  hint?: string
}

export function StatCard({ label, value, hint }: StatCardProps) {
  return (
    <div className="min-w-0 rounded-lg border border-[var(--border)] bg-[var(--bg-secondary)] px-4 py-3">
      <div className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-secondary)]">{label}</div>
      <div className="mt-1 truncate text-xl font-semibold tabular-nums text-[var(--text-primary)]">{value}</div>
      {hint && <div className="mt-0.5 truncate text-[11px] text-[var(--text-secondary)]">{hint}</div>}
    </div>
  )
}
