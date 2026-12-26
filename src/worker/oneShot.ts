/**
 * One-shot worker lifecycle — accept a single assigned run, then exit.
 * Honors `CONDUIT_WORKER_ONE_SHOT` (true/1/yes). Unset/false keeps the
 * reconnecting pooled behavior used by remote workers.
 *
 * Disconnect never abandons unacked delivery: one-shot workers reconnect
 * like pooled workers and only exit after pending reliable delivery is done.
 */
import { clampTimerDelayMs } from '../shared/workerControl'

export type WorkerDisconnectPlan = 'reconnect' | 'exit'
export type WorkerRunEndPlan = 'idle' | 'exit'

/**
 * Default limit a one-shot worker waits from process start for its run:assign
 * (15 min — comfortably above the server's 10 min connect wait plus dispatch).
 * Bounds orphaned tasks that connect with no waiter or can never connect at all.
 */
export const DEFAULT_WORKER_IDLE_TIMEOUT_MS = 15 * 60_000

export function isWorkerOneShot(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.CONDUIT_WORKER_ONE_SHOT?.trim().toLowerCase()
  return raw === 'true' || raw === '1' || raw === 'yes'
}

export function resolveWorkerIdleTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.CONDUIT_WORKER_IDLE_TIMEOUT_MS)
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_WORKER_IDLE_TIMEOUT_MS
  return clampTimerDelayMs(n)
}

export interface OneShotIdleWatchdog {
  /** Disarm once an assignment arrives so active/pending runs are never cut short. */
  noteAssigned(): void
  /** Disarm on shutdown. */
  cancel(): void
}

export function startOneShotIdleWatchdog(opts: {
  env?: NodeJS.ProcessEnv
  onTimeout: (timeoutMs: number) => void
  clock?: {
    setTimeout(callback: () => void, ms: number): unknown
    clearTimeout(id: unknown): void
  }
}): OneShotIdleWatchdog {
  const env = opts.env ?? process.env
  if (!isWorkerOneShot(env)) {
    return { noteAssigned() {}, cancel() {} }
  }
  const clock = opts.clock ?? {
    setTimeout: (cb, ms) => setTimeout(cb, ms),
    clearTimeout: (id) => clearTimeout(id as NodeJS.Timeout),
  }
  const timeoutMs = resolveWorkerIdleTimeoutMs(env)
  let timer: unknown = clock.setTimeout(() => {
    timer = null
    opts.onTimeout(timeoutMs)
  }, timeoutMs)

  const disarm = (): void => {
    if (timer !== null) {
      clock.clearTimeout(timer)
      timer = null
    }
  }

  return {
    noteAssigned: disarm,
    cancel: disarm,
  }
}

export function planAfterDisconnect(_env: NodeJS.ProcessEnv = process.env): WorkerDisconnectPlan {
  return 'reconnect'
}

export function planAfterRunExit(
  env: NodeJS.ProcessEnv = process.env,
  opts?: { hasPendingDelivery?: boolean }
): WorkerRunEndPlan {
  if (!isWorkerOneShot(env)) return 'idle'
  if (opts?.hasPendingDelivery) return 'idle'
  return 'exit'
}
