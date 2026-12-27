import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRedrain } from './redrain'
import { createReliableDeliveryQueue } from './reliableDelivery'

describe('createRedrain', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  it('resends a terminal frame whose write timed out, with nothing else to trigger a send', async () => {
    const queue = createReliableDeliveryQueue()
    queue.enqueue({ type: 'run:exit', runId: 'r', status: 'completed', exitCode: 0 })
    const sent: number[] = []
    let failures = 2
    const send = async (frame: { sequence: number }): Promise<void> => {
      if (failures-- > 0) {
        redrain.schedule()
        throw new Error('WebSocket send timed out')
      }
      sent.push(frame.sequence)
    }
    const redrain = createRedrain({
      delayMs: 1_000,
      socket: () => ({ readyState: 1, bufferedAmount: 0 }),
      drain: () => void queue.drain(send).catch(() => {}),
    })

    await queue.drain(send).catch(() => {})
    expect(sent).toEqual([])
    await vi.advanceTimersByTimeAsync(2_000)
    expect(sent).toEqual([1])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('waits for the socket to empty instead of piling copies onto a congested one', () => {
    const drain = vi.fn()
    const socket = { readyState: 1, bufferedAmount: 5_000 }
    const redrain = createRedrain({ delayMs: 1_000, socket: () => socket, drain })
    redrain.schedule()
    redrain.schedule()
    vi.advanceTimersByTime(3_000)
    expect(drain).not.toHaveBeenCalled()
    socket.bufferedAmount = 0
    vi.advanceTimersByTime(1_000)
    expect(drain).toHaveBeenCalledTimes(1)
  })

  it('leaves recovery to run:resume once the socket is gone', () => {
    const drain = vi.fn()
    let socket: { readyState: number; bufferedAmount: number } | null = { readyState: 1, bufferedAmount: 0 }
    const redrain = createRedrain({ delayMs: 1_000, socket: () => socket, drain })
    redrain.schedule()
    socket = null
    vi.advanceTimersByTime(5_000)
    expect(drain).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })
})
