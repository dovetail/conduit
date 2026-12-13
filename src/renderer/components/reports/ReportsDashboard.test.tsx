/**
 * @vitest-environment jsdom
 */
import React from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ReportsDashboard } from './ReportsDashboard'
import { AgentReports } from './AgentReports'
import { useUIStore } from '@renderer/store/ui'
import { DAY_MS } from './dateRange'

const { stats, timeseries, leaderboard, onRunStatusChange } = vi.hoisted(() => ({
  stats: vi.fn(),
  timeseries: vi.fn(),
  leaderboard: vi.fn(),
  onRunStatusChange: vi.fn(),
}))

vi.mock('@renderer/lib/ipc', () => ({
  api: {
    reports: { stats, timeseries, leaderboard },
    onRunStatusChange,
  },
}))

const summary = {
  totalRuns: 5,
  completedRuns: 3,
  failedRuns: 1,
  successRate: 0.75,
  totalTokens: 12000,
  avgTokensPerRun: 2400,
  totalCostUsd: 1.5,
  avgDurationMs: 65000,
}

function renderDashboard() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <ReportsDashboard />
    </QueryClientProvider>
  )
}

beforeEach(() => {
  stats.mockReset().mockResolvedValue(summary)
  timeseries.mockReset().mockResolvedValue([])
  leaderboard.mockReset().mockResolvedValue([
    {
      agentId: 'agent-alpha',
      agentName: 'Alpha',
      runner: 'claude',
      runCount: 5,
      successRate: 0.75,
      totalTokens: 12000,
      totalCostUsd: 1.5,
      avgDurationMs: 65000,
    },
  ])
  onRunStatusChange.mockReset().mockReturnValue(() => {})
  useUIStore.setState({ selectedAgentId: null })
})

afterEach(() => {
  cleanup()
})

describe('ReportsDashboard', () => {
  it('shows summary cards and the agent leaderboard for the default 30 day window', async () => {
    renderDashboard()

    await waitFor(() => expect(screen.getByText('Alpha')).toBeTruthy())
    expect(screen.getAllByText('1m 5s').length).toBeGreaterThan(0)
    expect(screen.getAllByText('$1.50').length).toBeGreaterThan(0)
    expect(screen.getAllByText('75%').length).toBeGreaterThan(0)

    const [args] = stats.mock.calls[0]
    expect(args.endMs).toBeUndefined()
    expect(Date.now() - args.startMs).toBeGreaterThanOrEqual(30 * DAY_MS - 1000)
  })

  it('re-queries with a 7 day window when that preset is picked', async () => {
    renderDashboard()
    await waitFor(() => expect(stats).toHaveBeenCalled())

    fireEvent.click(screen.getByRole('button', { name: '7d' }))

    await waitFor(() => {
      const last = stats.mock.calls[stats.mock.calls.length - 1][0]
      expect(Date.now() - last.startMs).toBeLessThan(8 * DAY_MS)
      expect(Date.now() - last.startMs).toBeGreaterThanOrEqual(7 * DAY_MS - 1000)
    })
  })

  it('opens the agent when its leaderboard row is clicked', async () => {
    renderDashboard()
    fireEvent.click(await screen.findByText('Alpha'))
    expect(useUIStore.getState().selectedAgentId).toBe('agent-alpha')
  })
})

describe('AgentReports', () => {
  it('scopes stats and the time series to the agent being viewed', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <AgentReports agentId="agent-alpha" />
      </QueryClientProvider>
    )

    await waitFor(() => expect(stats).toHaveBeenCalled())
    expect(stats.mock.calls[0][0]).toMatchObject({ agentId: 'agent-alpha' })
    expect(timeseries.mock.calls[0][0]).toMatchObject({ agentId: 'agent-alpha', groupBy: 'day' })
    expect(await screen.findByText('Runs over time')).toBeTruthy()
  })
})
