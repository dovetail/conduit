import { describe, expect, it } from 'vitest'
import { bucketRuns, buildLeaderboard, summarizeRuns, type ReportRun } from './reports'

const DAY = 86_400_000
const at = (iso: string) => Date.parse(iso)

function run(overrides: Partial<ReportRun> & Pick<ReportRun, 'agentId' | 'status' | 'startedAt'>): ReportRun {
  return { ...overrides }
}

describe('summarizeRuns', () => {
  it('returns zeros and nulls for an empty set rather than zero averages', () => {
    expect(summarizeRuns([])).toEqual({
      totalRuns: 0,
      completedRuns: 0,
      failedRuns: 0,
      successRate: null,
      totalTokens: 0,
      avgTokensPerRun: null,
      totalCostUsd: null,
      avgDurationMs: null,
    })
  })

  it('computes success rate over finished runs only', () => {
    const stats = summarizeRuns([
      run({ agentId: 'a', status: 'completed', startedAt: 1 }),
      run({ agentId: 'a', status: 'completed', startedAt: 2 }),
      run({ agentId: 'a', status: 'failed', startedAt: 3 }),
      run({ agentId: 'a', status: 'stopped', startedAt: 4 }),
      run({ agentId: 'a', status: 'running', startedAt: 5 }),
    ])
    expect(stats.totalRuns).toBe(5)
    expect(stats.completedRuns).toBe(2)
    expect(stats.failedRuns).toBe(1)
    expect(stats.successRate).toBeCloseTo(2 / 3)
  })

  it('sums input and output tokens, leaving prompt-cache reads out', () => {
    const stats = summarizeRuns([
      run({ agentId: 'a', status: 'completed', startedAt: 1, usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 9999 } }),
      run({ agentId: 'a', status: 'completed', startedAt: 2, usage: { outputTokens: 25 } }),
      run({ agentId: 'a', status: 'completed', startedAt: 3 }),
    ])
    expect(stats.totalTokens).toBe(175)
    expect(stats.avgTokensPerRun).toBe(87.5)
  })

  it('reports cost only when some run carried one', () => {
    const withCost = summarizeRuns([
      run({ agentId: 'a', status: 'completed', startedAt: 1, usage: { costUsd: 1.25 } }),
      run({ agentId: 'a', status: 'completed', startedAt: 2, usage: { costUsd: 0.75 } }),
    ])
    expect(withCost.totalCostUsd).toBeCloseTo(2)

    const withoutCost = summarizeRuns([run({ agentId: 'a', status: 'completed', startedAt: 1, usage: { inputTokens: 5 } })])
    expect(withoutCost.totalCostUsd).toBeNull()
  })

  it('averages duration over runs that recorded one', () => {
    const stats = summarizeRuns([
      run({ agentId: 'a', status: 'completed', startedAt: 1, durationMs: 1000 }),
      run({ agentId: 'a', status: 'running', startedAt: 2 }),
      run({ agentId: 'a', status: 'failed', startedAt: 3, durationMs: 3000 }),
    ])
    expect(stats.avgDurationMs).toBe(2000)
  })
})

describe('buildLeaderboard', () => {
  const agents = [
    { id: 'a', name: 'Alpha', runner: 'claude' },
    { id: 'b', name: '', runner: 'cursor' },
    { id: 'c', name: 'Idle', runner: 'amp' },
  ]

  it('omits agents with no runs and sorts by run count', () => {
    const rows = buildLeaderboard(
      [
        run({ agentId: 'b', status: 'completed', startedAt: 1 }),
        run({ agentId: 'a', status: 'completed', startedAt: 2 }),
        run({ agentId: 'a', status: 'failed', startedAt: 3 }),
      ],
      agents
    )
    expect(rows.map((r) => r.agentId)).toEqual(['a', 'b'])
    expect(rows[0]).toMatchObject({ agentName: 'Alpha', runCount: 2, successRate: 0.5 })
    expect(rows[1].agentName).toBe('(Untitled agent)')
  })
})

describe('bucketRuns', () => {
  it('fills empty days across the requested range', () => {
    const rows = bucketRuns(
      [run({ agentId: 'a', status: 'completed', startedAt: at('2026-12-01T10:00:00Z') })],
      { startMs: at('2026-11-30T00:00:00Z'), endMs: at('2026-12-02T23:00:00Z'), groupBy: 'day' }
    )
    expect(rows.map((r) => r.period)).toEqual(['2026-11-30', '2026-12-01', '2026-12-02'])
    expect(rows.map((r) => r.runCount)).toEqual([0, 1, 0])
  })

  it('places runs in the caller calendar day using the UTC offset', () => {
    // 2026-12-01 20:00 UTC is 2026-12-02 07:00 in Sydney (UTC+11).
    const rows = bucketRuns(
      [run({ agentId: 'a', status: 'completed', startedAt: at('2026-12-01T20:00:00Z') })],
      { groupBy: 'day', utcOffsetMinutes: 660 }
    )
    expect(rows).toEqual([
      { period: '2026-12-02', runCount: 1, completedCount: 1, failedCount: 0, totalTokens: 0 },
    ])
  })

  it('groups weeks starting on Monday', () => {
    // 2026-12-13 is a Sunday, 2026-12-14 a Monday.
    const rows = bucketRuns(
      [
        run({ agentId: 'a', status: 'completed', startedAt: at('2026-12-13T12:00:00Z') }),
        run({ agentId: 'a', status: 'failed', startedAt: at('2026-12-14T12:00:00Z') }),
      ],
      { groupBy: 'week' }
    )
    expect(rows.map((r) => [r.period, r.runCount])).toEqual([
      ['2026-12-07', 1],
      ['2026-12-14', 1],
    ])
  })

  it('groups by month and fills gaps between months', () => {
    const rows = bucketRuns(
      [
        run({ agentId: 'a', status: 'completed', startedAt: at('2026-10-15T00:00:00Z') }),
        run({ agentId: 'a', status: 'completed', startedAt: at('2026-12-01T00:00:00Z') }),
      ],
      { groupBy: 'month' }
    )
    expect(rows.map((r) => r.period)).toEqual(['2026-10', '2026-11', '2026-12'])
    expect(rows.map((r) => r.runCount)).toEqual([1, 0, 1])
  })

  it('returns nothing when there are no runs and no bounds', () => {
    expect(bucketRuns([], { groupBy: 'day' })).toEqual([])
  })

  it('does not drop the last day of a range that ends mid-day', () => {
    const rows = bucketRuns([], {
      startMs: at('2026-12-01T00:00:00Z'),
      endMs: at('2026-12-01T00:00:00Z') + DAY / 2,
      groupBy: 'day',
    })
    expect(rows.map((r) => r.period)).toEqual(['2026-12-01'])
  })
})
