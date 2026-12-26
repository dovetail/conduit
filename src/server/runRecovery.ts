/**
 * Startup orphan partition and recovered remote-run sinks.
 *
 * Local / missing-kind orphans fail immediately (unchanged restart message).
 * Remote/eks/fargate runs with a persisted workerId stay `running` for the
 * reconnect window; a matching RecoverRun reconstructs the runner pipeline
 * from the durable log cursor. Unadopted remotes fail once when the timer fires.
 */
import type { ExecutionRun, RunnerType, RunStatus } from '../shared/types'
import type { WorkerHandle } from '../shared/worker'
import type { RecoverableRunBinding, RecoverRunResult } from './workerControl'
import { peekWorkerControlPlane } from './workerControl'
import { getRun, getOrphanedRuns, getRunCredentialSources } from '../main/db/queries/runs'
import { getAgent } from '../main/db/queries/agents'
import { readHighestContiguousSequence } from './runDeliveryLog'
import {
  createRunOrchestration,
  failOrphanedRun,
  getActiveRunIds,
  setReconnectingRunLookup,
  startMcpAuthRefresh,
  startRepoTokenRefresh,
  type BroadcastFn,
  type RunOrchestration,
} from './runner'
import { reporter } from './observability'

export const DEFAULT_RECOVERABLE_KINDS = ['remote', 'eks', 'fargate'] as const

const LOCAL_RESTART_MESSAGE =
  '✗ Run did not finish — the Conduit process exited mid-run (deploy, crash, ' +
  'out-of-memory, or disk-pressure eviction). Marked failed on restart.'

const REMOTE_NO_WORKER_MESSAGE =
  '✗ Run did not finish — this remote run had no recorded worker identity when the Conduit server restarted. Marked failed on restart.'

const TERMINAL_STATUSES = new Set<RunStatus>(['completed', 'failed', 'stopped'])

export interface ReconcileOrphanedRunsOptions {
  reconnectTimeoutMs: number
  recoverableKinds?: readonly string[]
  broadcast: BroadcastFn
}

export interface OrphanReconcileHandle {
  stop(): void
  adopted(runId: string): void
}

type ExpiryClaim = 'pending' | 'adopting' | 'adopted' | 'expiring'

interface PendingExpiry {
  timer: NodeJS.Timeout | undefined
  claim: ExpiryClaim
  adoptingCount: number
  expiredWhileAdopting: boolean
  run: ExecutionRun
  reconnectTimeoutMs: number
  broadcast: BroadcastFn
}

interface PendingImmediateRetry {
  timer: NodeJS.Timeout | undefined
  run: ExecutionRun
  text: string
  broadcast: BroadcastFn
}

const recoveredBindings = new Map<string, RecoverableRunBinding>()
const pendingExpiry = new Map<string, PendingExpiry>()
const pendingImmediateRetries = new Map<string, PendingImmediateRetry>()
let activeReconcile: OrphanReconcileHandle | null = null

setReconnectingRunLookup((runId) => pendingExpiry.has(runId))

function recoverableKindSet(kinds?: readonly string[]): Set<string> {
  return new Set(kinds ?? DEFAULT_RECOVERABLE_KINDS)
}

function isRecoverableKind(kind: string | undefined, kinds: ReadonlySet<string>): boolean {
  return typeof kind === 'string' && kinds.has(kind)
}

function hasWorkerIdentity(run: ExecutionRun): boolean {
  return typeof run.workerId === 'string' && run.workerId.length > 0
}

function isRecoverable(run: ExecutionRun, kinds: ReadonlySet<string>): boolean {
  return run.status === 'running' && isRecoverableKind(run.workerKind, kinds) && hasWorkerIdentity(run)
}

function matchesRemoteWorker(run: ExecutionRun, workerId: string, kinds: ReadonlySet<string>): boolean {
  return isRecoverableKind(run.workerKind, kinds) && hasWorkerIdentity(run) && run.workerId === workerId
}

function immediateFailMessage(run: ExecutionRun, kinds: ReadonlySet<string>): string {
  if (isRecoverableKind(run.workerKind, kinds) && !hasWorkerIdentity(run)) {
    return REMOTE_NO_WORKER_MESSAGE
  }
  return LOCAL_RESTART_MESSAGE
}

function clearExpiry(runId: string): void {
  const pending = pendingExpiry.get(runId)
  if (!pending) return
  pending.claim = 'adopted'
  clearTimeout(pending.timer)
  pendingExpiry.delete(runId)
}

function beginAdoption(runId: string): boolean {
  const pending = pendingExpiry.get(runId)
  if (!pending) return true
  if (pending.claim === 'adopted' || pending.claim === 'expiring') return false
  pending.claim = 'adopting'
  pending.adoptingCount += 1
  return true
}

/** Live recovery stays `adopting` until onAdopted/onAbandoned. */
function abandonAdoption(runId: string): void {
  const pending = pendingExpiry.get(runId)
  if (!pending) return
  if (pending.claim === 'adopted' || pending.claim === 'expiring') return
  pending.adoptingCount = Math.max(0, pending.adoptingCount - 1)
  if (pending.adoptingCount > 0) return
  pending.claim = 'pending'
  if (!pending.expiredWhileAdopting) return
  void expireUnadopted(pending)
}

export function stopOrphanReconciliation(): void {
  activeReconcile?.stop()
  activeReconcile = null
}

function reconnectExpiryMessage(reconnectTimeoutMs: number): string {
  return `Run did not finish — remote worker did not reconnect within ${reconnectTimeoutMs}ms after the Conduit server restarted.`
}

/** Wait before failing an expired run again when the database refused the first try. */
const EXPIRY_RETRY_MS = 30_000

function armExpiry(pending: PendingExpiry, delayMs: number): void {
  clearTimeout(pending.timer)
  pending.timer = setTimeout(() => void expireUnadopted(pending), delayMs)
  pending.timer.unref()
}

/**
 * Fail a run whose worker did not return in time. The entry stays pending, with
 * a timer armed, until the run is adopted or its record is no longer `running`:
 * nothing else would ever close it.
 */
async function expireUnadopted(pending: PendingExpiry): Promise<void> {
  const { run, reconnectTimeoutMs, broadcast } = pending
  if (pendingExpiry.get(run.id) !== pending) return
  if (pending.claim === 'adopting' && !pending.expiredWhileAdopting) {
    // An adoption in progress decides the outcome, but one that dies partway
    // reports nothing, so it only gets one more window.
    pending.expiredWhileAdopting = true
    armExpiry(pending, reconnectTimeoutMs)
    return
  }
  if (pending.claim === 'adopted' || pending.claim === 'expiring') return
  pending.claim = 'expiring'
  pending.adoptingCount = 0

  try {
    const current = await getRun(run.id)
    if (pendingExpiry.get(run.id) !== pending) return
    if (current?.status === 'running' && !getActiveRunIds().has(run.id)) {
      const text = reconnectExpiryMessage(reconnectTimeoutMs)
      if (await failOrphanedRun(run, text, broadcast)) {
        reporter.captureMessage(text, 'warning', {
          tags: { component: 'server', op: 'orphanReconcile', runId: run.id },
          extra: { workerId: run.workerId, workerKind: run.workerKind, reconnectTimeoutMs },
        })
      }
    }
    if (pendingExpiry.get(run.id) === pending) pendingExpiry.delete(run.id)
    clearTimeout(pending.timer)
  } catch (err) {
    console.error(`[server] Could not fail unadopted run ${run.id}:`, err)
    reporter.captureException(err, { tags: { component: 'server', op: 'orphanReconcile', runId: run.id } })
    if (pendingExpiry.get(run.id) !== pending) return
    pending.claim = 'pending'
    pending.expiredWhileAdopting = false
    armExpiry(pending, EXPIRY_RETRY_MS)
  }
}

/**
 * Keep an adopted run's credentials current. The process that launched it took
 * its timers with it, and how old the worker's tokens are is unknown, so both
 * kinds are renewed immediately.
 */
async function resumeCredentialRefresh(
  runId: string,
  handle: WorkerHandle,
  orch: Pick<RunOrchestration, 'emitSystemMessage' | 'onFinalized'>
): Promise<void> {
  try {
    const sources = await getRunCredentialSources(runId)
    if (!sources) return
    if (sources.repo) void startRepoTokenRefresh(runId, sources.repo, handle, orch)()
    if (sources.mcpServers.length > 0) {
      // An empty value differs from every token, so each one is sent.
      const servers = sources.mcpServers.map((s) => ({ ...s, authorization: '' }))
      void startMcpAuthRefresh(runId, servers, handle, orch)()
    }
  } catch (err) {
    console.error(`[server] Could not resume credential refresh for run ${runId}:`, err)
    reporter.captureException(err, { tags: { component: 'server', op: 'resumeCredentialRefresh', runId } })
  }
}

async function bindRecoveredRun(
  run: ExecutionRun,
  broadcast: BroadcastFn
): Promise<RecoverableRunBinding> {
  const durableSequence = await readHighestContiguousSequence(run.logPath)
  const existing = recoveredBindings.get(run.id)
  if (existing && getActiveRunIds().has(run.id)) {
    const binding = { ...existing, durableSequence }
    recoveredBindings.set(run.id, binding)
    return binding
  }

  const agent = await getAgent(run.agentId)
  const runner: RunnerType = agent?.runner ?? 'claude'
  const orch = createRunOrchestration({ run, broadcast, runner })
  const workerId = run.workerId!
  const handle: WorkerHandle = {
    runId: run.id,
    workspacePath: run.workspacePath,
    ephemeral: false,
    workerId,
    cancel: async () => {
      peekWorkerControlPlane()?.requestCancel(run.id)
    },
    updateRepoToken: async (token) => {
      await peekWorkerControlPlane()?.handleFor(run.id)?.updateRepoToken?.(token)
    },
    updateMcpAuth: async (auth) => {
      await peekWorkerControlPlane()?.handleFor(run.id)?.updateMcpAuth?.(auth)
    },
  }
  let refreshing = false

  const sink = {
    ...orch.sink,
    onExit: (status: Parameters<typeof orch.sink.onExit>[0], exitCode: Parameters<typeof orch.sink.onExit>[1]) => {
      recoveredBindings.delete(run.id)
      return orch.sink.onExit(status, exitCode)
    },
  }

  const binding: RecoverableRunBinding = {
    runId: run.id,
    workerId,
    sink,
    handle,
    durableSequence,
    onAdopted: () => {
      orch.register(handle)
      recoveredBindings.set(run.id, binding)
      clearExpiry(run.id)
      if (refreshing) return
      refreshing = true
      void resumeCredentialRefresh(run.id, handle, orch)
    },
    onAbandoned: () => {
      orch.abort()
      recoveredBindings.delete(run.id)
      abandonAdoption(run.id)
    },
  }
  return binding
}

/**
 * Reconstruct a control-plane binding for a still-running remote/eks/fargate
 * run whose persisted workerId matches. Cursor is the contiguous prefix of the
 * persistent run log — never a DB field, never padded with marker rows.
 */
export async function recoverRemoteRun(
  runId: string,
  workerId: string,
  broadcast: BroadcastFn
): Promise<RecoverRunResult> {
  if (!beginAdoption(runId)) return undefined
  try {
    const run = await getRun(runId)
    const kinds = recoverableKindSet()
    if (!run || !matchesRemoteWorker(run, workerId, kinds)) {
      abandonAdoption(runId)
      return undefined
    }

    if (run.status !== 'running') {
      abandonAdoption(runId)
      if (!TERMINAL_STATUSES.has(run.status)) return undefined
      return {
        kind: 'terminal',
        runId: run.id,
        workerId,
        durableSequence: await readHighestContiguousSequence(run.logPath),
      }
    }

    // This process already owns the run and holds its outcome, which it is still
    // trying to save. A second owner would replay the exit over that outcome.
    if (getActiveRunIds().has(runId) && !recoveredBindings.has(runId)) {
      abandonAdoption(runId)
      return undefined
    }

    const binding = await bindRecoveredRun(run, broadcast)
    const latest = await getRun(runId)
    const pending = pendingExpiry.get(runId)
    if (!latest || latest.status !== 'running' || (pending && (pending.claim === 'expiring' || pending.claim === 'adopted'))) {
      binding.onAbandoned?.()
      return undefined
    }
    return binding
  } catch (err) {
    abandonAdoption(runId)
    throw err
  }
}

function clearImmediateRetry(runId: string): void {
  const entry = pendingImmediateRetries.get(runId)
  if (!entry) return
  clearTimeout(entry.timer)
  pendingImmediateRetries.delete(runId)
}

function armImmediateRetry(entry: PendingImmediateRetry): void {
  clearTimeout(entry.timer)
  entry.timer = setTimeout(() => void retryImmediateOrphan(entry), EXPIRY_RETRY_MS)
  entry.timer.unref()
}

async function retryImmediateOrphan(entry: PendingImmediateRetry): Promise<void> {
  if (pendingImmediateRetries.get(entry.run.id) !== entry) return
  try {
    await failOrphanedRun(entry.run, entry.text, entry.broadcast)
    if (pendingImmediateRetries.get(entry.run.id) === entry) {
      pendingImmediateRetries.delete(entry.run.id)
    }
    clearTimeout(entry.timer)
  } catch (err) {
    console.error(`[server] Could not fail orphaned run ${entry.run.id}:`, err)
    reporter.captureException(err, { tags: { component: 'server', op: 'orphanReconcile', runId: entry.run.id } })
    if (pendingImmediateRetries.get(entry.run.id) !== entry) return
    armImmediateRetry(entry)
  }
}

export async function reconcileOrphanedRuns(
  opts: ReconcileOrphanedRunsOptions
): Promise<OrphanReconcileHandle> {
  const recoverableKinds = recoverableKindSet(opts.recoverableKinds)
  const orphaned = await getOrphanedRuns()
  const immediate: ExecutionRun[] = []
  const pending: ExecutionRun[] = []
  for (const run of orphaned) {
    if (isRecoverable(run, recoverableKinds)) pending.push(run)
    else immediate.push(run)
  }

  const failedImmediate: ExecutionRun[] = []
  for (const run of immediate) {
    const text = immediateFailMessage(run, recoverableKinds)
    try {
      if (await failOrphanedRun(run, text, opts.broadcast)) {
        failedImmediate.push(run)
      }
    } catch (err) {
      console.error(`[server] Could not fail orphaned run ${run.id}:`, err)
      reporter.captureException(err, { tags: { component: 'server', op: 'orphanReconcile', runId: run.id } })
      const entry: PendingImmediateRetry = { timer: undefined, run, text, broadcast: opts.broadcast }
      pendingImmediateRetries.set(run.id, entry)
      armImmediateRetry(entry)
    }
  }
  if (failedImmediate.length > 0) {
    console.log(`[server] Marked ${failedImmediate.length} orphaned run(s) as failed`)
    reporter.captureMessage(
      `Marked ${failedImmediate.length} orphaned run(s) as failed on startup — the previous Conduit ` +
        `process exited mid-run (deploy, crash, OOM, or disk-pressure eviction).`,
      'warning',
      {
        tags: { component: 'server', op: 'orphanReconcile' },
        extra: { count: failedImmediate.length, runIds: failedImmediate.map((r) => r.id) },
      }
    )
  }

  const handle: OrphanReconcileHandle = {
    stop() {
      for (const runId of [...pendingExpiry.keys()]) clearExpiry(runId)
      for (const runId of [...pendingImmediateRetries.keys()]) clearImmediateRetry(runId)
      if (activeReconcile === handle) activeReconcile = null
    },
    adopted(runId: string) {
      clearExpiry(runId)
    },
  }

  for (const run of pending) {
    const entry: PendingExpiry = {
      timer: undefined,
      claim: 'pending',
      adoptingCount: 0,
      expiredWhileAdopting: false,
      run,
      reconnectTimeoutMs: opts.reconnectTimeoutMs,
      broadcast: opts.broadcast,
    }
    pendingExpiry.set(run.id, entry)
    armExpiry(entry, opts.reconnectTimeoutMs)
  }

  activeReconcile = handle
  return handle
}
