import { beforeEach, describe, expect, it, vi } from 'vitest'

const listAgents = vi.fn()
const canAccessEntity = vi.fn()
const listRunsForReports = vi.fn()

vi.mock('../main/db/queries/agents', () => ({ listAgents: (...args: unknown[]) => listAgents(...args) }))
vi.mock('../main/db/queries/access', () => ({ canAccessEntity: (...args: unknown[]) => canAccessEntity(...args) }))
vi.mock('../main/db/queries/reports', () => ({ listRunsForReports: (...args: unknown[]) => listRunsForReports(...args) }))

import { getReportLeaderboard, getReportStats, getReportTimeSeries } from './reports'
import { ClientError } from './errors'

const viewer = { userId: 'user-1', userGroupIds: ['g-1'] }

beforeEach(() => {
  listAgents.mockReset().mockResolvedValue([
    { id: 'agent-1', name: 'Alpha', runner: 'claude' },
    { id: 'agent-2', name: 'Beta', runner: 'cursor' },
  ])
  canAccessEntity.mockReset().mockResolvedValue(true)
  listRunsForReports.mockReset().mockResolvedValue([])
})

describe('getReportStats', () => {
  it('aggregates across every agent the viewer can see when no agent is named', async () => {
    await getReportStats({}, viewer)
    expect(listRunsForReports).toHaveBeenCalledWith(['agent-1', 'agent-2'], {
      startMs: undefined,
      endMs: undefined,
    })
  })

  it('refuses a named agent the viewer cannot access', async () => {
    canAccessEntity.mockResolvedValue(false)
    await expect(getReportStats({ agentId: 'agent-9' }, viewer)).rejects.toBeInstanceOf(ClientError)
    expect(listRunsForReports).not.toHaveBeenCalled()
  })

  it('drops non-numeric range bounds instead of passing them to the database', async () => {
    await getReportStats({ startMs: Number.NaN, endMs: '2026-12-01' as unknown as number }, viewer)
    expect(listRunsForReports).toHaveBeenCalledWith(['agent-1', 'agent-2'], {
      startMs: undefined,
      endMs: undefined,
    })
  })
})

describe('getReportTimeSeries', () => {
  it('falls back to day buckets for an unknown grouping and clamps the UTC offset', async () => {
    const rows = await getReportTimeSeries(
      { groupBy: 'hour' as never, utcOffsetMinutes: 99_999, startMs: 0, endMs: 0 },
      viewer
    )
    expect(rows).toHaveLength(1)
    expect(rows[0].period).toBe('1970-01-01')
  })
})

describe('getReportLeaderboard', () => {
  it('ranks only visible agents that have runs in the window', async () => {
    listRunsForReports.mockResolvedValue([
      { agentId: 'agent-2', status: 'completed', startedAt: 1 },
    ])
    const rows = await getReportLeaderboard({}, viewer)
    expect(rows.map((r) => r.agentId)).toEqual(['agent-2'])
    expect(listAgents).toHaveBeenCalledWith('user-1', ['g-1'])
  })
})
