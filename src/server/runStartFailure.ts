import type { WorkerFactory } from '../shared/worker'

/**
 * Factories that create compute for one run and confirm it has stopped before
 * reporting a failed start, so nothing is left that could still launch the CLI.
 * A pooled worker outlives the run, and EKS deletes Jobs in the background
 * without confirming pod termination.
 */
const DISPOSABLE_WORKER_KINDS: ReadonlySet<WorkerFactory['kind']> = new Set(['fargate'])

const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENOTFOUND',
  'UND_ERR_CONNECT_TIMEOUT',
])

const THROTTLED_NAMES = new Set(['ThrottlingException', 'TooManyRequestsException', 'RequestLimitExceeded'])

/** Whether AWS or Kubernetes marked a refused launch as temporary. */
function isTransientPlatformError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false
  const e = err as { name?: unknown; code?: unknown; $fault?: unknown; $retryable?: unknown }
  if (e.$fault === 'server' || e.$retryable) return true
  if (typeof e.name === 'string' && THROTTLED_NAMES.has(e.name)) return true
  if (typeof e.code === 'number') return e.code === 429 || e.code >= 500
  return typeof e.code === 'string' && TRANSIENT_NETWORK_CODES.has(e.code)
}

/**
 * Whether a run whose worker failed to start may be started again.
 *
 * A factory that knows better sets a boolean `retryable` on the error. Without
 * one, an error carrying a `cause` means the platform refused to launch the
 * worker, which a retry only fixes when the platform calls it temporary. Any
 * other error means a worker was launched and did not begin the run in time.
 */
export function isRetryableStartFailure(err: unknown, kind: WorkerFactory['kind']): boolean {
  const verdict = (err as { retryable?: unknown } | null | undefined)?.retryable
  if (typeof verdict === 'boolean') return verdict
  if (!DISPOSABLE_WORKER_KINDS.has(kind)) return false
  const cause = err instanceof Error ? err.cause : undefined
  return cause === undefined || isTransientPlatformError(cause)
}
