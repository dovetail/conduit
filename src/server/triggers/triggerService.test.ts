import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { Trigger, AgentConfig } from '../../shared/types'

// node-cron: record every scheduled expression; return a stoppable fake task.
const scheduled: string[] = []
vi.mock('node-cron', () => ({
  default: {
    schedule: (expression: string) => {
      scheduled.push(expression)
      return { stop: () => {} }
    },
  },
}))

// Enabled triggers loaded at startup — one for a live agent, one for a deleted agent.
let enabledTriggers: Trigger[] = []
let storedTrigger: Trigger | null = null
const updateTrigger = vi.fn(async () => {})
vi.mock('../../main/db/queries/triggers', () => ({
  listAllEnabledTriggers: async () => enabledTriggers,
  getTrigger: async () => storedTrigger,
  updateTrigger: () => updateTrigger(),
}))

// getAgent returns null for soft-deleted agents (mirrors the real query filter).
const liveAgentIds = new Set<string>()
vi.mock('../../main/db/queries/agents', () => ({
  getAgent: async (id: string): Promise<AgentConfig | null> =>
    liveAgentIds.has(id) ? ({ id } as AgentConfig) : null,
}))

const startRunServer = vi.fn()
const stopRunRetries = vi.fn(async () => {})
vi.mock('../runner', () => ({
  startRunServer: (...args: unknown[]) => startRunServer(...args),
  stopRunRetries: () => stopRunRetries(),
}))
const captureException = vi.fn()
const captureMessage = vi.fn()
vi.mock('../observability', () => ({
  reporter: {
    captureException: (...args: unknown[]) => captureException(...args),
    captureMessage: (...args: unknown[]) => captureMessage(...args),
  },
}))

import { AgentBusyError, DEFAULT_RUN_OVERDUE_MS, type RunOwner } from '../agentBusy'
import { TriggerService } from './triggerService'

function cronTrigger(id: string, agentId: string): Trigger {
  return {
    id,
    agentId,
    name: `trigger-${id}`,
    type: 'cron',
    config: { expression: '* * * * *' } as Trigger['config'],
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
  }
}

beforeEach(() => {
  scheduled.length = 0
  liveAgentIds.clear()
  enabledTriggers = []
  storedTrigger = null
  vi.clearAllMocks()
  startRunServer.mockResolvedValue({ id: 'run1' })
})

describe('TriggerService.start', () => {
  it('skips cron triggers whose agent has been soft-deleted', async () => {
    liveAgentIds.add('live-agent')
    enabledTriggers = [
      cronTrigger('t-live', 'live-agent'),
      cronTrigger('t-deleted', 'deleted-agent'),
    ]

    const service = new TriggerService(() => {})
    await service.start()

    // Only the live agent's cron should have been registered.
    expect(scheduled).toEqual(['* * * * *'])
  })

  it('registers cron triggers for live agents', async () => {
    liveAgentIds.add('live-agent')
    enabledTriggers = [cronTrigger('t-live', 'live-agent')]

    const service = new TriggerService(() => {})
    await service.start()

    expect(scheduled).toHaveLength(1)
  })
})

describe('TriggerService.executeTrigger', () => {
  function busy(owner: RunOwner, ageMs = 60_000): AgentBusyError {
    return new AgentBusyError('web-app', { runId: 'run-live', startedAt: Date.now() - ageMs, owner })
  }

  function fire(type: Trigger['type'] = 'cron') {
    storedTrigger = { ...cronTrigger('t1', 'agent-1'), type }
    return new TriggerService(() => {}).executeTrigger('t1')
  }

  it('does not wait for the worker, which can take minutes to attach', async () => {
    expect(await fire()).toEqual({ status: 'started', run: { id: 'run1' } })
    expect(startRunServer).toHaveBeenCalledWith(
      'agent-1',
      expect.any(Function),
      { triggerId: 't1', triggerType: 'cron' },
      undefined,
      { awaitWorker: false }
    )
  })

  it('treats a schedule that meets a live run as a logged skip, not an error', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const err = busy('executing')
    startRunServer.mockRejectedValue(err)

    expect(await fire()).toEqual({ status: 'busy', error: err })

    expect(warn.mock.calls.flat().join(' ')).toContain('run-live')
    expect(captureException).not.toHaveBeenCalled()
    expect(captureMessage).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it.each([
    ['nothing owns the running run', busy('none')],
    ['the running run is implausibly old', busy('executing', DEFAULT_RUN_OVERDUE_MS + 60_000)],
  ])('still reports an error when %s', async (_name, err) => {
    startRunServer.mockRejectedValue(err)
    await fire()
    expect(captureException).toHaveBeenCalledWith(
      err,
      expect.objectContaining({
        tags: expect.objectContaining({ component: 'triggers', triggerId: 't1', agentId: 'agent-1' }),
        extra: expect.objectContaining({ runId: 'run-live' }),
      })
    )
  })

  it.each(['slack', 'webhook'] as const)('warns that a %s event was dropped, since it carried input', async (type) => {
    startRunServer.mockRejectedValue(busy('executing'))
    await fire(type)
    expect(captureException).not.toHaveBeenCalled()
    expect(captureMessage).toHaveBeenCalledWith(
      expect.stringContaining('dropped'),
      'warning',
      expect.objectContaining({ tags: expect.objectContaining({ triggerType: type }) })
    )
  })

  it('reports any other refusal as an error', async () => {
    const err = new Error('Repository repo-1 not found')
    startRunServer.mockRejectedValue(err)
    expect(await fire()).toEqual({ status: 'failed' })
    expect(captureException).toHaveBeenCalledWith(err, expect.anything())
  })

  it('does not call a started run failed because its trigger could not be stamped', async () => {
    updateTrigger.mockRejectedValueOnce(new Error('database is unavailable'))
    expect(await fire()).toMatchObject({ status: 'started' })
    expect(captureException).toHaveBeenCalledOnce()
  })
})

describe('TriggerService.stop', () => {
  it('returns the stopRunRetries promise so shutdown can await retry notices', async () => {
    let finishRetries!: () => void
    stopRunRetries.mockReturnValueOnce(new Promise<void>((resolve) => { finishRetries = resolve }))

    const service = new TriggerService(() => {})
    let settled = false
    const stopP = Promise.resolve(service.stop()).then(() => { settled = true })
    await new Promise((r) => setTimeout(r, 20))
    expect(settled).toBe(false)

    finishRetries()
    await stopP
    expect(settled).toBe(true)
  })
})
