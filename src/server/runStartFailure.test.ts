import { describe, it, expect } from 'vitest'
import { isRetryableStartFailure } from './runStartFailure'

const launch = (cause: unknown): Error => new Error('Failed to start Fargate task', { cause })
const aws = (over: object): Error => Object.assign(new Error('aws'), over)

describe('isRetryableStartFailure', () => {
  it('retries a worker that was launched for the run and then never started it', () => {
    const err = new Error('Worker fargate-1 did not start run r1 within 120000ms')
    expect(isRetryableStartFailure(err, 'fargate')).toBe(true)
    expect(isRetryableStartFailure(err, 'eks')).toBe(true)
  })

  it('does not retry where a worker outlives its run', () => {
    expect(isRetryableStartFailure(new Error('x'), 'remote')).toBe(false)
    expect(isRetryableStartFailure(new Error('x'), 'local')).toBe(false)
  })

  it('follows an explicit verdict from the factory', () => {
    expect(isRetryableStartFailure(Object.assign(new Error('x'), { retryable: false }), 'fargate')).toBe(false)
    expect(isRetryableStartFailure(Object.assign(launch(new Error('x')), { retryable: true }), 'fargate')).toBe(true)
  })

  it('retries a refused launch only when the platform says it was temporary', () => {
    expect(isRetryableStartFailure(launch(aws({ $fault: 'server' })), 'fargate')).toBe(true)
    expect(isRetryableStartFailure(launch(aws({ $fault: 'client', $retryable: { throttling: true } })), 'fargate')).toBe(true)
    expect(isRetryableStartFailure(launch(aws({ $fault: 'client', name: 'ThrottlingException' })), 'fargate')).toBe(true)
    expect(isRetryableStartFailure(launch(aws({ code: 'ECONNRESET' })), 'fargate')).toBe(true)
    expect(isRetryableStartFailure(launch(aws({ code: 503 })), 'eks')).toBe(true)
    expect(isRetryableStartFailure(launch(aws({ code: 429 })), 'eks')).toBe(true)

    expect(isRetryableStartFailure(launch(aws({ $fault: 'client', name: 'InvalidParameterException' })), 'fargate')).toBe(false)
    expect(isRetryableStartFailure(launch(aws({ code: 403 })), 'eks')).toBe(false)
    expect(isRetryableStartFailure(launch(new Error('Fargate worker memory must be 4096–16384 MiB')), 'fargate')).toBe(false)
  })
})
