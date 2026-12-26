import { afterEach, describe, it, expect, vi } from 'vitest'
import { MAX_TIMER_DELAY_MS } from '../shared/workerControl'
import {
  DEFAULT_WORKER_IDLE_TIMEOUT_MS,
  isWorkerOneShot,
  planAfterDisconnect,
  planAfterRunExit,
  resolveWorkerIdleTimeoutMs,
  startOneShotIdleWatchdog,
} from './oneShot'

afterEach(() => {
  vi.useRealTimers()
})

describe('isWorkerOneShot', () => {
  it('is off when CONDUIT_WORKER_ONE_SHOT is unset', () => {
    expect(isWorkerOneShot({})).toBe(false)
  })

  it('is on for true/1/yes, case/whitespace-tolerant', () => {
    expect(isWorkerOneShot({ CONDUIT_WORKER_ONE_SHOT: 'true' })).toBe(true)
    expect(isWorkerOneShot({ CONDUIT_WORKER_ONE_SHOT: ' TRUE ' })).toBe(true)
    expect(isWorkerOneShot({ CONDUIT_WORKER_ONE_SHOT: '1' })).toBe(true)
    expect(isWorkerOneShot({ CONDUIT_WORKER_ONE_SHOT: 'yes' })).toBe(true)
  })

  it('is off for false/0/empty/other values', () => {
    expect(isWorkerOneShot({ CONDUIT_WORKER_ONE_SHOT: 'false' })).toBe(false)
    expect(isWorkerOneShot({ CONDUIT_WORKER_ONE_SHOT: '0' })).toBe(false)
    expect(isWorkerOneShot({ CONDUIT_WORKER_ONE_SHOT: '' })).toBe(false)
    expect(isWorkerOneShot({ CONDUIT_WORKER_ONE_SHOT: 'maybe' })).toBe(false)
  })
})

describe('one-shot lifecycle plans', () => {
  const oneShot = { CONDUIT_WORKER_ONE_SHOT: 'true' }

  it('pooled workers reconnect after disconnect and stay idle after a run', () => {
    expect(planAfterDisconnect({})).toBe('reconnect')
    expect(planAfterRunExit({})).toBe('idle')
  })

  it('one-shot workers reconnect after disconnect so unacked frames are not abandoned', () => {
    expect(planAfterDisconnect(oneShot)).toBe('reconnect')
  })

  it('one-shot workers wait to exit while any assigned run still has pending reliable delivery', () => {
    expect(planAfterRunExit(oneShot, { hasPendingDelivery: true })).toBe('idle')
  })

  it('one-shot workers exit only after pending reliable delivery is acknowledged', () => {
    expect(planAfterRunExit(oneShot, { hasPendingDelivery: false })).toBe('exit')
  })
})

describe('one-shot idle limit', () => {
  it('defaults to 15 minutes and accepts positive env overrides clamped to max timer delay', () => {
    expect(DEFAULT_WORKER_IDLE_TIMEOUT_MS).toBe(15 * 60_000)
    expect(resolveWorkerIdleTimeoutMs({})).toBe(DEFAULT_WORKER_IDLE_TIMEOUT_MS)
    expect(resolveWorkerIdleTimeoutMs({ CONDUIT_WORKER_IDLE_TIMEOUT_MS: '0' })).toBe(
      DEFAULT_WORKER_IDLE_TIMEOUT_MS
    )
    expect(resolveWorkerIdleTimeoutMs({ CONDUIT_WORKER_IDLE_TIMEOUT_MS: '-5' })).toBe(
      DEFAULT_WORKER_IDLE_TIMEOUT_MS
    )
    expect(resolveWorkerIdleTimeoutMs({ CONDUIT_WORKER_IDLE_TIMEOUT_MS: 'abc' })).toBe(
      DEFAULT_WORKER_IDLE_TIMEOUT_MS
    )
    expect(resolveWorkerIdleTimeoutMs({ CONDUIT_WORKER_IDLE_TIMEOUT_MS: '45000' })).toBe(45_000)
    expect(
      resolveWorkerIdleTimeoutMs({ CONDUIT_WORKER_IDLE_TIMEOUT_MS: String(Number.MAX_SAFE_INTEGER) })
    ).toBe(MAX_TIMER_DELAY_MS)
  })

  it('fires for one-shot workers when no assignment arrives in time', () => {
    vi.useFakeTimers()
    const fired: number[] = []
    startOneShotIdleWatchdog({
      env: { CONDUIT_WORKER_ONE_SHOT: 'true', CONDUIT_WORKER_IDLE_TIMEOUT_MS: '5000' },
      onTimeout: (ms) => fired.push(ms),
      clock: { setTimeout, clearTimeout },
    })
    vi.advanceTimersByTime(4_999)
    expect(fired).toEqual([])
    vi.advanceTimersByTime(1)
    expect(fired).toEqual([5_000])
  })

  it('disarms once an assignment arrives or on cancel, and is a no-op for pooled workers', () => {
    vi.useFakeTimers()
    const fired: number[] = []
    const assigned = startOneShotIdleWatchdog({
      env: { CONDUIT_WORKER_ONE_SHOT: 'true', CONDUIT_WORKER_IDLE_TIMEOUT_MS: '5000' },
      onTimeout: (ms) => fired.push(ms),
      clock: { setTimeout, clearTimeout },
    })
    assigned.noteAssigned()

    const cancelled = startOneShotIdleWatchdog({
      env: { CONDUIT_WORKER_ONE_SHOT: 'true', CONDUIT_WORKER_IDLE_TIMEOUT_MS: '5000' },
      onTimeout: (ms) => fired.push(ms),
      clock: { setTimeout, clearTimeout },
    })
    cancelled.cancel()

    startOneShotIdleWatchdog({
      env: { CONDUIT_WORKER_ONE_SHOT: 'false', CONDUIT_WORKER_IDLE_TIMEOUT_MS: '5000' },
      onTimeout: (ms) => fired.push(ms),
      clock: { setTimeout, clearTimeout },
    })

    vi.advanceTimersByTime(60_000)
    expect(fired).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })
})
