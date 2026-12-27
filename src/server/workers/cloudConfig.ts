/**
 * Shared helpers for the Job/Task-per-run worker factories (EKS, Fargate).
 */

/** Largest delay setTimeout honors; beyond it the timer fires at once. */
const MAX_TIMER_DELAY_MS = 2_147_483_647

/**
 * Mark a start failure as non-retryable without mutating the original error.
 * Used when the factory could not confirm its launched compute stopped, so a
 * retry could leave two workers running the same agent.
 */
export function markNotRetryable(err: unknown): Error {
  const base = err instanceof Error ? err : new Error(String(err))
  return Object.assign(new Error(base.message, { cause: base }), { retryable: false as const })
}

/**
 * Decides when a finished run's compute may be torn down: once its terminal
 * state is recorded. If recording fails, the control plane asks the worker to
 * resend its exit frame, so the worker has to outlive that attempt. `release`
 * runs once, at the first recorded exit or `deadlineMs` after the first exit.
 *
 * Call the returned function with every `onExit` result.
 */
export function createFinalizeGate(
  release: () => void,
  deadlineMs: number
): (result: void | Promise<void>) => void {
  let released = false
  let timer: NodeJS.Timeout | undefined
  const open = (): void => {
    if (released) return
    released = true
    if (timer) clearTimeout(timer)
    release()
  }
  return (result) => {
    if (released) return
    if (!timer) {
      timer = setTimeout(open, Math.min(deadlineMs, MAX_TIMER_DELAY_MS))
      timer.unref()
    }
    void Promise.resolve(result).then(open, () => {})
  }
}

/**
 * The WebSocket URL workers dial to reach this server's control plane.
 * Explicit `CONDUIT_SERVER_URL` wins; otherwise derived from CONDUIT_BASE_URL
 * (http→ws, https→wss). Required for remote factories — there is no sensible
 * default outside localhost dev.
 */
export function resolveWorkerServerUrl(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.CONDUIT_SERVER_URL?.trim()
  if (explicit) return explicit
  const base = env.CONDUIT_BASE_URL?.trim()
  if (base) {
    return base.replace(/^http/, 'ws').replace(/\/$/, '') + '/ws/worker'
  }
  throw new Error(
    'CONDUIT_SERVER_URL (or CONDUIT_BASE_URL to derive it from) is required for remote ' +
      'worker factories — workers need a URL to reach this server\'s /ws/worker endpoint.'
  )
}
