import type {
  ExecutionRun,
  LeaderboardRow,
  ReportGroupBy,
  ReportQuery,
  RunStats,
  TimeSeriesRow,
} from './types'

export type ReportRun = Pick<ExecutionRun, 'agentId' | 'status' | 'startedAt' | 'durationMs' | 'usage'>

interface Totals {
  runs: number
  completed: number
  failed: number
  tokens: number
  tokenRuns: number
  costUsd: number
  costRuns: number
  durationMs: number
  durationRuns: number
}

const DAY_MS = 86_400_000

function emptyTotals(): Totals {
  return { runs: 0, completed: 0, failed: 0, tokens: 0, tokenRuns: 0, costUsd: 0, costRuns: 0, durationMs: 0, durationRuns: 0 }
}

function addRun(totals: Totals, run: ReportRun): void {
  totals.runs++
  if (run.status === 'completed') totals.completed++
  if (run.status === 'failed') totals.failed++

  const usage = run.usage
  if (usage && (usage.inputTokens !== undefined || usage.outputTokens !== undefined)) {
    totals.tokens += (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0)
    totals.tokenRuns++
  }
  if (usage?.costUsd !== undefined) {
    totals.costUsd += usage.costUsd
    totals.costRuns++
  }
  if (run.durationMs !== undefined) {
    totals.durationMs += run.durationMs
    totals.durationRuns++
  }
}

function ratio(numerator: number, denominator: number): number | null {
  return denominator > 0 ? numerator / denominator : null
}

function successRateOf(totals: Totals): number | null {
  return ratio(totals.completed, totals.completed + totals.failed)
}

function totalsOf(runs: ReportRun[]): Totals {
  const totals = emptyTotals()
  for (const run of runs) addRun(totals, run)
  return totals
}

export function summarizeRuns(runs: ReportRun[]): RunStats {
  const t = totalsOf(runs)
  return {
    totalRuns: t.runs,
    completedRuns: t.completed,
    failedRuns: t.failed,
    successRate: successRateOf(t),
    totalTokens: t.tokens,
    avgTokensPerRun: ratio(t.tokens, t.tokenRuns),
    totalCostUsd: t.costRuns > 0 ? t.costUsd : null,
    avgDurationMs: ratio(t.durationMs, t.durationRuns),
  }
}

export function buildLeaderboard(
  runs: ReportRun[],
  agents: Array<{ id: string; name: string; runner: string }>
): LeaderboardRow[] {
  const byAgent = new Map<string, Totals>()
  for (const run of runs) {
    let totals = byAgent.get(run.agentId)
    if (!totals) {
      totals = emptyTotals()
      byAgent.set(run.agentId, totals)
    }
    addRun(totals, run)
  }

  return agents
    .filter((agent) => byAgent.has(agent.id))
    .map((agent) => {
      const t = byAgent.get(agent.id)!
      return {
        agentId: agent.id,
        agentName: agent.name || '(Untitled agent)',
        runner: agent.runner,
        runCount: t.runs,
        successRate: successRateOf(t),
        totalTokens: t.tokens,
        totalCostUsd: t.costRuns > 0 ? t.costUsd : null,
        avgDurationMs: ratio(t.durationMs, t.durationRuns),
      }
    })
    .sort((a, b) => b.runCount - a.runCount || a.agentName.localeCompare(b.agentName))
}

interface Bucketing {
  index: (shiftedMs: number) => number
  label: (index: number) => string
}

function isoDate(shiftedMs: number): string {
  return new Date(shiftedMs).toISOString().slice(0, 10)
}

// Weeks are indexed so that index 0 starts on the Monday 1969-12-29. The Unix
// epoch fell on a Thursday, so shifting the day count by 3 aligns week starts
// to Mondays.
const BUCKETINGS: Record<ReportGroupBy, Bucketing> = {
  day: {
    index: (shifted) => Math.floor(shifted / DAY_MS),
    label: (index) => isoDate(index * DAY_MS),
  },
  week: {
    index: (shifted) => Math.floor((Math.floor(shifted / DAY_MS) + 3) / 7),
    label: (index) => isoDate((index * 7 - 3) * DAY_MS),
  },
  month: {
    index: (shifted) => {
      const d = new Date(shifted)
      return d.getUTCFullYear() * 12 + d.getUTCMonth()
    },
    label: (index) => {
      const year = Math.floor(index / 12)
      const month = index - year * 12
      return `${year}-${String(month + 1).padStart(2, '0')}`
    },
  },
}

/**
 * Buckets runs by calendar period in the caller's UTC offset. Periods with no
 * runs are included as zero rows across the requested range, or across the
 * span of the runs when the query has no explicit bounds, so charts show gaps.
 */
export function bucketRuns(
  runs: ReportRun[],
  query: ReportQuery & { groupBy?: ReportGroupBy; utcOffsetMinutes?: number }
): TimeSeriesRow[] {
  const groupBy = query.groupBy ?? 'day'
  const bucketing = BUCKETINGS[groupBy]
  const offsetMs = (query.utcOffsetMinutes ?? 0) * 60_000
  const shift = (ms: number) => ms + offsetMs

  const lowMs = query.startMs ?? (runs.length > 0 ? Math.min(...runs.map((r) => r.startedAt)) : undefined)
  const highMs = query.endMs ?? (runs.length > 0 ? Math.max(...runs.map((r) => r.startedAt)) : undefined)
  if (lowMs === undefined || highMs === undefined) return []

  const byIndex = new Map<number, Totals>()
  for (const run of runs) {
    const index = bucketing.index(shift(run.startedAt))
    let totals = byIndex.get(index)
    if (!totals) {
      totals = emptyTotals()
      byIndex.set(index, totals)
    }
    addRun(totals, run)
  }

  const first = bucketing.index(shift(lowMs))
  const last = bucketing.index(shift(highMs))
  const rows: TimeSeriesRow[] = []
  for (let index = first; index <= last; index++) {
    const t = byIndex.get(index) ?? emptyTotals()
    rows.push({
      period: bucketing.label(index),
      runCount: t.runs,
      completedCount: t.completed,
      failedCount: t.failed,
      totalTokens: t.tokens,
    })
  }
  return rows
}
