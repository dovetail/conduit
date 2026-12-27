import { describe, it, expect, beforeEach, vi } from 'vitest'

const captureException = vi.fn()
vi.mock('./observability', () => ({
  reporter: { captureException: (...args: unknown[]) => captureException(...args) },
}))

import { AgentBusyError, DEFAULT_RUN_OVERDUE_MS, overlapProblem, reportAgentBusy, resolveRunOverdueMs } from './agentBusy'

const NOW = 100 * 60 * 60_000
const HOUR = 60 * 60_000

function busy(owner: AgentBusyError['owner'], ageMs: number): AgentBusyError {
  return new AgentBusyError('web-app', { runId: 'run-1', startedAt: NOW - ageMs, owner }, NOW)
}

describe('overlapProblem', () => {
  it('accepts an overlap with a run that is live and of a plausible age', () => {
    for (const owner of ['executing', 'starting', 'reconnecting'] as const) {
      expect(overlapProblem(busy(owner, HOUR))).toBeNull()
    }
  })

  it('flags a run with no live owner however young it is', () => {
    expect(overlapProblem(busy('none', 1000))).toBe('no_live_owner')
  })

  it('flags a live run once it passes the overdue age', () => {
    expect(overlapProblem(busy('executing', DEFAULT_RUN_OVERDUE_MS))).toBeNull()
    expect(overlapProblem(busy('executing', DEFAULT_RUN_OVERDUE_MS + 1))).toBe('overdue')
    expect(overlapProblem(busy('executing', 3 * HOUR), 2 * HOUR)).toBe('overdue')
  })
})

describe('resolveRunOverdueMs', () => {
  it('takes a positive override and ignores anything else', () => {
    expect(resolveRunOverdueMs({})).toBe(DEFAULT_RUN_OVERDUE_MS)
    expect(resolveRunOverdueMs({ CONDUIT_RUN_OVERDUE_MS: '3600000' })).toBe(HOUR)
    expect(resolveRunOverdueMs({ CONDUIT_RUN_OVERDUE_MS: '0' })).toBe(DEFAULT_RUN_OVERDUE_MS)
    expect(resolveRunOverdueMs({ CONDUIT_RUN_OVERDUE_MS: 'soon' })).toBe(DEFAULT_RUN_OVERDUE_MS)
  })
})

describe('reportAgentBusy', () => {
  beforeEach(() => captureException.mockClear())

  it('logs an expected overlap with the run it collided with, without reporting an error', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    reportAgentBusy(busy('executing', HOUR), { component: 'triggers' })
    expect(warn.mock.calls[0]![0]).toMatch(/run-1.*started .*Z.*60 min/)
    expect(captureException).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('reports a suspicious overlap as an error with the evidence attached', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const err = busy('none', HOUR)
    reportAgentBusy(err, { component: 'triggers', triggerId: 't1' })
    expect(captureException).toHaveBeenCalledWith(err, {
      tags: { component: 'triggers', triggerId: 't1', overlap: 'no_live_owner' },
      extra: { runId: 'run-1', startedAt: NOW - HOUR, ageMs: HOUR, owner: 'none' },
    })
    error.mockRestore()
  })
})
