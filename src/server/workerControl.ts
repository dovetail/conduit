/**
 * Worker control plane — the server side of the /ws/worker secure WebSocket.
 *
 * conduit-worker processes (and EKS/Fargate tasks, later) connect outbound to
 * this endpoint with a Bearer token, advertise their runner capabilities, and
 * heartbeat a lease. The RemoteWorkerFactory dispatches RunSpecs to connected
 * workers here; run events stream back and are fed into each run's
 * WorkerEventSink so the orchestrator's log/broadcast/finalize pipeline is
 * identical to local execution.
 *
 * Isolation: worker sockets live in this module's own registry — never in the
 * browser `clients` broadcast set — so run logs can't leak to workers and
 * workers can't invoke browser RPC channels.
 */
import { WebSocketServer, WebSocket } from 'ws'
import type { IncomingMessage } from 'http'
import type { Duplex } from 'stream'
import * as path from 'path'
import type { RunSpec, WorkerEventSink, WorkerHandle, WorkerExitStatus } from '../shared/worker'
import type { RunEventInit } from '../shared/types'
import type { ServerToWorkerMessage, WorkerCapabilities, WorkerRunExitMessage } from '../shared/workerControl'
import {
  WORKER_LEASE_MS,
  WORKER_MAX_MESSAGE_BYTES,
  clampTimerDelayMs,
  parseWorkerToServerMessage,
  resolveWorkerReconnectTimeoutMs,
} from '../shared/workerControl'
import { reporter } from './observability'
import { redactCredentials } from './gitOps'
import { redactFailureLastLine } from './runFailure'
import { LOGS_DIR } from '../main/utils/paths'
import {
  openDeliveryLog,
  resolveRunLogMaxBytes,
  type DeliveryLogWriter,
  type OpenDeliveryLog,
} from './runDeliveryLog'

const DEFAULT_ASSIGN_TIMEOUT_MS = 120_000
const DEFAULT_CONNECT_TIMEOUT_MS = 600_000
/**
 * Preparation is mostly one git clone, which git itself gets ten minutes for.
 * This leaves room for a clone that timed out and was retried.
 */
const DEFAULT_PREPARE_TIMEOUT_MS = 30 * 60_000

/**
 * Reason sent with `run:reject`. Deliberately generic: a worker that reported a
 * run it cannot own must learn to stop retrying without learning why (whether
 * the run exists, belongs to someone else, or is already terminal).
 */
const REJECT_REASON = 'run is not recoverable on this server'

/** First delay before re-driving a terminal frame whose finalization failed. */
const DEFAULT_EXIT_RETRY_INITIAL_DELAY_MS = 500
/** Ceiling for the exponential backoff between those re-drives. */
const DEFAULT_EXIT_RETRY_MAX_DELAY_MS = 15_000
/**
 * Maximum time termination, close, lease-expiry, or reconnect-expiry waits for
 * already-received frames on the socket chain and per-run lock to finish
 * before failing a run, so a wedged log append cannot block failure forever.
 */
const DEFAULT_FRAME_DRAIN_TIMEOUT_MS = 5_000
/** How many cancelled-before-assignment run ids to remember. */
const MAX_EARLY_CANCELS = 1_000

/**
 * How long to wait for a WebSocket pong when probing whether a socket that still
 * holds assignments is alive. A half-open peer never answers; a live `ws` client
 * pongs immediately. Kept short so a reconnecting worker can take over well
 * inside `WORKER_LEASE_MS`. Tests may override via `socketProbeTimeoutMs`.
 */
const DEFAULT_SOCKET_PROBE_TIMEOUT_MS = 300

function parsePositiveMs(raw: string | undefined, fallback: number): number {
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? clampTimerDelayMs(n) : fallback
}

function startFailure(workerId: string, msg: WorkerRunExitMessage): Error {
  const detail = msg.error ? `: ${redactFailureLastLine(redactCredentials(msg.error))}` : ''
  return new Error(`Worker ${workerId} failed to start run ${msg.runId} (status: ${msg.status})${detail}`)
}

/**
 * How long a run:assign waits for the worker to start the run, or to report
 * that it is preparing it (see `resolvePrepareTimeoutMs`), before failing.
 */
export function resolveAssignTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  return parsePositiveMs(env.CONDUIT_WORKER_ASSIGN_TIMEOUT_MS, DEFAULT_ASSIGN_TIMEOUT_MS)
}

/** Longest a worker may keep reporting a run as preparing, measured from run:assign. */
export function resolvePrepareTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  return parsePositiveMs(env.CONDUIT_WORKER_PREPARE_TIMEOUT_MS, DEFAULT_PREPARE_TIMEOUT_MS)
}

/** Default wait for a named worker to connect (Job/Task-per-run factories:
 *  pod/task startup + image pull can take minutes). */
export function resolveConnectTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  return parsePositiveMs(env.CONDUIT_WORKER_CONNECT_TIMEOUT_MS, DEFAULT_CONNECT_TIMEOUT_MS)
}

/** Import-time default from process.env — factories that don't pass waitMs. */
export const WORKER_CONNECT_TIMEOUT_MS = resolveConnectTimeoutMs()

/** Optional constructor injection for timeouts and frame limits. */
export interface WorkerControlPlaneOptions {
  assignTimeoutMs?: number
  /** Total preparation budget once the worker reports the run as preparing. */
  prepareTimeoutMs?: number
  connectTimeoutMs?: number
  maxMessageBytes?: number
  /** Lease window; tests inject a short value. Default `WORKER_LEASE_MS`. */
  leaseMs?: number
  /** Detach window after an ordinary socket close. Tests inject a short value. */
  reconnectTimeoutMs?: number
  /** Directory for sequenced run logs (`<runId>.jsonl`). */
  logsDir?: string
  /** Per-run on-disk log cap for durable appends. `0` disables it. */
  runLogMaxBytes?: number
  /** First backoff step before re-driving a failed terminal frame (default 500). */
  exitRetryInitialDelayMs?: number
  /** Ceiling for that backoff (default 15000). */
  exitRetryMaxDelayMs?: number
  /** Bound on draining queued frames/run locks before failing a run (default 5000). */
  frameDrainTimeoutMs?: number
  /**
   * Ping/pong wait when deciding whether a duplicate-identity hello may take
   * over a socket that still holds assignments. Tests inject a short value.
   */
  socketProbeTimeoutMs?: number
  /** Reconstruct a binding when a reconnecting worker reports a run this process does not hold. */
  recoverRun?: RecoverRun
  /** Tests inject a gated writer to prove per-run serialize-during-fsync. */
  openDeliveryLog?: OpenDeliveryLog
}

export interface RecoverableRunBinding {
  runId: string
  workerId: string
  sink: WorkerEventSink
  handle: WorkerHandle
  durableSequence: number
  /** Invoked only after this binding is installed on a still-live worker socket. */
  onAdopted?: () => void
  /** Invoked when recovery completed but the socket died before install. */
  onAbandoned?: () => void
}

/** Matching remote run already terminal in the DB — ACK replay without a live sink. */
export interface RecoveredTerminalRun {
  kind: 'terminal'
  runId: string
  workerId: string
  durableSequence: number
}

export type RecoverRunResult = RecoverableRunBinding | RecoveredTerminalRun | undefined

export type RecoverRun = (runId: string, workerId: string) => Promise<RecoverRunResult>

export function isRecoveredTerminalRun(result: RecoverRunResult): result is RecoveredTerminalRun {
  return !!result && 'kind' in result && result.kind === 'terminal'
}

interface ConnectedWorker {
  workerId: string
  ws: WebSocket
  capabilities: WorkerCapabilities
  lastHeartbeat: number
  /** Run ids this worker reported in its latest heartbeat/hello. */
  reportedRunIds: Set<string>
}

/**
 * Frames for one run are either all sequenced (resumable delivery) or all
 * legacy/unsequenced. Mixing the two would let an unsequenced frame bypass the
 * durable cursor after resumable delivery is established, so the first frame
 * fixes the mode and the other kind is dropped from then on.
 */
type DeliveryMode = 'unset' | 'sequenced' | 'legacy'

interface Assignment {
  spec: RunSpec
  sink: WorkerEventSink
  workerId: string
  /** Socket currently bound to this run; null while detached for reconnect. */
  ws: WebSocket | null
  /** Monotonic id so a timed-out assignment's late run:started cannot settle a retry. */
  generation: number
  /** Token sent on run:assign and required on run:started after a retry. */
  assignId: string
  /** Rebuilt after a server replacement — the worker still echoes the original
   *  assignId, which this process never issued, so assignId is not checked. */
  recovered: boolean
  mode: DeliveryMode
  workspacePath?: string
  started: boolean
  /** The worker reported it accepted this run and is preparing its workspace. */
  preparing: boolean
  assignedAt: number
  /** Kept so a cancel sent while the worker is away reaches it on reconnect. */
  cancelRequested?: boolean
  /**
   * Highest contiguous sequence durably applied. Tracks the delivery log's
   * cursor for event frames and additionally advances past the terminal frame,
   * whose durable record is the run's DB status rather than a log row.
   */
  durableSequence: number
  log: DeliveryLogWriter
  reconnectTimer?: NodeJS.Timeout
  /** Why the run lost its socket, when it was not an ordinary close. */
  detachCause?: string
  /** The worker's terminal result, held until it is saved. */
  receivedExit?: { status: WorkerExitStatus; exitCode?: number | null; sequence: number }
  /** The worker cannot resend: a result that failed to save is retried from memory. */
  workerGone?: boolean
  /** True while sequenced onExit is awaiting durable finalization. */
  exitInFlight?: boolean
  /** Armed re-drive of a terminal frame whose finalization failed. */
  exitRetryTimer?: NodeJS.Timeout
  /** Next backoff step for that re-drive. */
  exitRetryDelayMs?: number
  /** Absolute deadline for re-driving, one delivery window from the first failure. */
  exitRetryDeadline?: number
  settle: (handle: WorkerHandle) => void
  fail: (err: Error) => void
  timeout: NodeJS.Timeout
}

/** Outcome of trying to (re)bind one run a reconnecting worker reported. */
type AdoptionOutcome = 'bound' | 'declined' | 'skipped'

interface StartedSuppression {
  runId: string
  generation: number
  ws: WebSocket
}

export class WorkerControlPlane {
  private wss = new WebSocketServer({ noServer: true })
  private workers = new Map<string, ConnectedWorker>()
  private runs = new Map<string, Assignment>()
  /** Named workers that Job/Task-per-run factories are waiting to connect. */
  private waiters = new Map<
    string,
    {
      runId: string
      resolve: (worker: ConnectedWorker) => void
      reject: (err: Error) => void
      timer: NodeJS.Timeout
    }
  >()
  /** Runs picked up for a worker but not sent yet: their delivery log is opening. */
  private dispatching = new Set<{ workerId: string; runId: string; abort: (err: Error) => void }>()
  private leaseTimer: NodeJS.Timeout
  private readonly assignTimeoutMs: number
  private readonly prepareTimeoutMs: number
  private readonly connectTimeoutMs: number
  private readonly maxMessageBytes: number
  private readonly leaseMs: number
  private readonly reconnectTimeoutMs: number
  private readonly logsDir: string
  private readonly runLogMaxBytes: number
  private readonly exitRetryInitialDelayMs: number
  private readonly exitRetryMaxDelayMs: number
  private readonly frameDrainTimeoutMs: number
  private readonly socketProbeTimeoutMs: number
  private readonly recoverRun?: RecoverRun
  private readonly openLog: OpenDeliveryLog
  private nextAssignmentGeneration = 1
  /** Runs cancelled while their compute was still launching, before any assign. */
  private cancelledEarly = new Set<string>()
  private stopped = false
  /** Timed-out assignment identities; a retry on a new generation is not suppressed. */
  private ignoreNextStarted = new Set<StartedSuppression>()
  /** Terminal sequences already applied; lost-ACK replay is acknowledged without re-finalizing. */
  private finalAcks = new Map<string, { workerId: string; sequence: number }>()
  /** Runs over for this server whose worker may still send frames: recovered as
   *  terminal, or given up on before they started. ACKed without a live sink. */
  private terminalRuns = new Map<string, { workerId: string; durableSequence: number }>()
  /** Per-run serialize of decision+append/sink/cursor/ACK across sockets. */
  private runLocks = new Map<string, Promise<void>>()
  /** Active message-processing chain per socket (present only while frames are queued/in-flight). */
  private socketChains = new Map<WebSocket, Promise<void>>()

  constructor(options?: WorkerControlPlaneOptions) {
    this.assignTimeoutMs = options?.assignTimeoutMs ?? resolveAssignTimeoutMs()
    this.prepareTimeoutMs = options?.prepareTimeoutMs ?? resolvePrepareTimeoutMs()
    this.connectTimeoutMs = options?.connectTimeoutMs ?? resolveConnectTimeoutMs()
    this.maxMessageBytes = options?.maxMessageBytes ?? WORKER_MAX_MESSAGE_BYTES
    this.leaseMs = options?.leaseMs ?? WORKER_LEASE_MS
    this.reconnectTimeoutMs = options?.reconnectTimeoutMs ?? resolveWorkerReconnectTimeoutMs()
    this.logsDir = options?.logsDir ?? LOGS_DIR
    this.runLogMaxBytes = options?.runLogMaxBytes ?? resolveRunLogMaxBytes()
    this.exitRetryInitialDelayMs =
      options?.exitRetryInitialDelayMs ?? DEFAULT_EXIT_RETRY_INITIAL_DELAY_MS
    this.exitRetryMaxDelayMs = options?.exitRetryMaxDelayMs ?? DEFAULT_EXIT_RETRY_MAX_DELAY_MS
    this.frameDrainTimeoutMs = options?.frameDrainTimeoutMs ?? DEFAULT_FRAME_DRAIN_TIMEOUT_MS
    this.socketProbeTimeoutMs = options?.socketProbeTimeoutMs ?? DEFAULT_SOCKET_PROBE_TIMEOUT_MS
    this.recoverRun = options?.recoverRun
    this.openLog = options?.openDeliveryLog ?? openDeliveryLog
    this.wss.on('connection', (ws) => this.onConnection(ws))
    this.leaseTimer = setInterval(() => this.checkLeases(), this.leaseMs / 3)
    this.leaseTimer.unref()
  }

  /** The shared secret workers must present. Unset = endpoint refuses all upgrades. */
  static token(): string | undefined {
    return process.env.CONDUIT_WORKER_TOKEN?.trim() || undefined
  }

  /** Upgrade entry point for /ws/worker (called from the server's upgrade handler). */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const token = WorkerControlPlane.token()
    const presented = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '')
    if (!token || presented !== token) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
      socket.destroy()
      return
    }
    if (this.stopped) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n')
      socket.destroy()
      return
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.wss.emit('connection', ws, req)
    })
  }

  /** Connected worker count (observability + tests). */
  get connectedWorkerCount(): number {
    return this.workers.size
  }

  /** Assignments this process still holds — zero once every run is settled. */
  get activeAssignmentCount(): number {
    return this.runs.size
  }

  private refuseAssign(runId: string): Error | undefined {
    if (this.stopped) return new Error('Worker control plane is shutting down')
    if (this.cancelledEarly.delete(runId)) return new Error(`Run ${runId} was cancelled`)
    return undefined
  }

  /**
   * Dispatch a RunSpec to the least-loaded connected worker that supports the
   * runner. Resolves with the run's handle once the worker reports execution
   * is live (run:started); rejects if prep fails on the worker, no suitable
   * worker is connected, or the assignment times out.
   */
  assign(spec: RunSpec, sink: WorkerEventSink): Promise<WorkerHandle> {
    const refusal = this.refuseAssign(spec.runId)
    if (refusal) return Promise.reject(refusal)
    const worker = this.pickWorker(spec.runner)
    if (!worker) {
      return Promise.reject(
        new Error(
          `No connected worker supports runner "${spec.runner}" ` +
            `(${this.workers.size} worker(s) connected).`
        )
      )
    }

    return this.assignToConnected(worker, spec, sink)
  }

  /**
   * Dispatch a RunSpec to a specific named worker, waiting for it to connect
   * if necessary. Used by Job/Task-per-run factories (EKS/Fargate), which
   * create infrastructure that then dials in with a known workerId.
   */
  assignTo(
    workerId: string,
    spec: RunSpec,
    sink: WorkerEventSink,
    waitMs?: number
  ): Promise<WorkerHandle> {
    const refusal = this.refuseAssign(spec.runId)
    if (refusal) return Promise.reject(refusal)
    const timeoutMs = waitMs ?? this.connectTimeoutMs
    const existing = this.workers.get(workerId)
    if (existing && this.isLiveSocket(existing.ws)) {
      return this.assignToConnected(existing, spec, sink, Date.now() + timeoutMs)
    }
    const deadline = Date.now() + timeoutMs
    return new Promise<WorkerHandle>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(workerId)
        reject(new Error(`Worker ${workerId} did not connect within ${timeoutMs}ms`))
      }, timeoutMs)
      this.waiters.set(workerId, {
        runId: spec.runId,
        resolve: (worker) => {
          clearTimeout(timer)
          this.waiters.delete(workerId)
          resolve(this.assignToConnected(worker, spec, sink, deadline))
        },
        reject: (err) => {
          clearTimeout(timer)
          this.waiters.delete(workerId)
          reject(err)
        },
        timer,
      })
    })
  }

  /**
   * Drop a pending assignTo waiter (and any unstarted assignment) for this
   * worker so a late hello cannot dispatch a RunSpec the caller already failed.
   */
  cancelAssignTo(workerId: string, err: Error): void {
    this.waiters.get(workerId)?.reject(err)
    this.abortDispatches(err, workerId)
    for (const a of [...this.runs.values()]) {
      if (a.workerId !== workerId || a.started) continue
      this.giveUpUnstarted(a, err)
    }
  }

  /**
   * The infrastructure confirmed this worker's compute is gone, so nothing it
   * was doing can finish and waiting for it to connect or reconnect is
   * pointless. Fails each unsettled run once, with `reason` in the error. A
   * result the worker already delivered stands: the run did end that way.
   */
  workerTerminated(workerId: string, reason: string): void {
    const what = `terminated: ${reason}`
    const err = new Error(`Worker ${workerId} ${what}`)
    this.waiters.get(workerId)?.reject(err)
    this.abortDispatches(err, workerId)
    const workerWs = this.workers.get(workerId)?.ws ?? null
    for (const a of [...this.runs.values()]) {
      if (a.workerId !== workerId) continue
      if (a.receivedExit) {
        this.markWorkerGoneOnReceivedExit(a)
        continue
      }
      const ws = a.ws ?? workerWs
      if (!this.pendingSocketChain(ws) && !this.runLocks.has(a.spec.runId)) {
        this.applyWorkerTerminated(a, what)
        continue
      }
      // Serialize behind any already-received frame (e.g. run:exit queued behind
      // a slow log append) so a completed result is never overtaken by termination.
      void this.drainBeforeSettlement(ws, a.spec.runId).then(() => {
        if (this.stopped) return
        this.applyWorkerTerminated(a, what)
      })
    }
  }

  private applyWorkerTerminated(a: Assignment, what: string): void {
    if (this.runs.get(a.spec.runId) !== a) return
    if (!a.receivedExit) {
      this.failDetachedAssignment(a, what)
      return
    }
    this.markWorkerGoneOnReceivedExit(a)
  }

  private markWorkerGoneOnReceivedExit(a: Assignment): void {
    const alreadyGone = a.workerGone
    a.workerGone = true
    if (a.exitInFlight || alreadyGone) return
    this.clearReconnectTimer(a)
    this.clearExitRedrive(a)
    this.scheduleExitRedrive(a)
  }

  private abortDispatches(err: Error, workerId?: string): void {
    for (const d of [...this.dispatching]) {
      if (workerId === undefined || d.workerId === workerId) d.abort(err)
    }
  }

  /**
   * Send a run to a connected worker. The connection can go away while the
   * delivery log opens; until the run is sent, a named worker (`deadline` set)
   * can simply be waited for again.
   */
  private async assignToConnected(
    picked: ConnectedWorker,
    spec: RunSpec,
    sink: WorkerEventSink,
    deadline?: number
  ): Promise<WorkerHandle> {
    const runId = spec.runId
    const workerId = picked.workerId
    let abort!: (err: Error) => void
    const aborted = new Promise<never>((_, reject) => (abort = reject))
    const dispatch = { workerId, runId, abort }
    this.dispatching.add(dispatch)
    let log: DeliveryLogWriter
    try {
      // A brand-new assignment starts at cursor 0, so the writer is opened with a
      // known cursor and never scans the log. Done before run:assign is sent, so
      // no frame can arrive before the assignment is registered.
      log = await Promise.race([this.openDeliveryLogFor(runId, 0), aborted])
    } finally {
      this.dispatching.delete(dispatch)
    }
    if (this.stopped) throw new Error('Worker control plane is shutting down')
    const worker = this.workers.get(workerId)
    if (!worker || !this.isLiveSocket(worker.ws)) {
      if (deadline === undefined) throw new Error(`Worker ${workerId} disconnected`)
      return this.assignTo(workerId, spec, sink, Math.max(0, deadline - Date.now()))
    }
    return new Promise<WorkerHandle>((resolve, reject) => {
      const generation = this.nextAssignmentGeneration++
      const assignId = `${generation}`
      const assignment: Assignment = {
        spec,
        sink,
        workerId: worker.workerId,
        ws: worker.ws,
        generation,
        assignId,
        recovered: false,
        mode: 'unset',
        started: false,
        preparing: false,
        assignedAt: Date.now(),
        durableSequence: log.cursor,
        log,
        settle: (handle) => {
          assignment.started = true
          clearTimeout(assignment.timeout)
          resolve(handle)
        },
        fail: (err) => {
          clearTimeout(assignment.timeout)
          this.clearReconnectTimer(assignment)
          if (this.runs.get(runId) === assignment) this.runs.delete(runId)
          reject(err)
        },
        timeout: setTimeout(
          () => this.expireUnstarted(assignment, `did not start run ${runId} within ${this.assignTimeoutMs}ms`),
          this.assignTimeoutMs
        ),
      }
      this.runs.set(runId, assignment)
      this.terminalRuns.delete(runId)
      this.finalAcks.delete(runId)
      this.sendOn(worker.ws, {
        type: 'run:assign',
        spec,
        assignId,
        reconnectTimeoutMs: this.reconnectTimeoutMs,
      })
    })
  }

  /** Give up on a run whose worker never got it started, and tell the worker to drop it. */
  private expireUnstarted(a: Assignment, reason: string): void {
    const runId = a.spec.runId
    if (this.runs.get(runId) !== a || a.started) return
    if (a.ws) this.ignoreNextStarted.add({ runId, generation: a.generation, ws: a.ws })
    this.giveUpUnstarted(a, new Error(`Worker ${a.workerId} ${reason}`))
  }

  /**
   * Fail a run that never started and have its worker drop it. The worker still
   * reports how the run ended, and a one-shot worker exits only once that is
   * acknowledged, so its frames must keep being answered.
   */
  private giveUpUnstarted(a: Assignment, err: Error): void {
    const runId = a.spec.runId
    if (this.isLiveSocket(a.ws)) {
      this.terminalRuns.set(runId, { workerId: a.workerId, durableSequence: a.durableSequence })
      this.sendOn(a.ws, { type: 'run:cancel', runId })
    }
    a.fail(err)
  }

  /**
   * The worker says it has these runs and is preparing their workspaces, so the
   * assign timeout (which catches workers that never picked the run up) no
   * longer applies. Lease expiry covers a worker that then goes silent; the
   * preparation budget covers one that stays alive but never finishes.
   */
  private notePreparing(ws: WebSocket, runIds: string[]): void {
    for (const runId of runIds) {
      const a = this.ownedAssignment(runId, ws)
      if (!a || a.started || a.preparing) continue
      a.preparing = true
      clearTimeout(a.timeout)
      const budgetMs = Math.max(this.prepareTimeoutMs, this.assignTimeoutMs)
      a.timeout = setTimeout(
        () => this.expireUnstarted(a, `did not finish preparing run ${runId} within ${budgetMs}ms`),
        Math.max(0, a.assignedAt + budgetMs - Date.now())
      )
    }
  }

  /** Open a run's durable delivery log. `cursor` omitted ⇒ derive it by scan. */
  private openDeliveryLogFor(runId: string, cursor?: number): Promise<DeliveryLogWriter> {
    return this.openLog(path.join(this.logsDir, `${runId}.jsonl`), {
      maxBytes: this.runLogMaxBytes,
      cursor,
    })
  }

  /** Least-loaded connected worker advertising the runner CLI. */
  private pickWorker(runner: string): ConnectedWorker | undefined {
    let best: ConnectedWorker | undefined
    let bestLoad = Infinity
    for (const w of this.workers.values()) {
      if (!w.capabilities.runners.includes(runner as WorkerCapabilities['runners'][number])) continue
      let load = 0
      for (const a of this.runs.values()) if (a.workerId === w.workerId) load++
      if (load < bestLoad) {
        best = w
        bestLoad = load
      }
    }
    return best
  }

  private sendOn(ws: WebSocket | null | undefined, msg: ServerToWorkerMessage): void {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg))
    }
  }

  /**
   * Cancel a run: reject any pending waiter or in-flight dispatch so it is
   * never assigned, or send run:cancel to its worker (now, or on reconnect).
   * A run whose compute is still launching is refused once it asks to be assigned.
   */
  requestCancel(runId: string): void {
    const err = new Error(`Run ${runId} was cancelled`)
    let pending = false
    for (const waiter of [...this.waiters.values()]) {
      if (waiter.runId !== runId) continue
      waiter.reject(err)
      pending = true
    }
    for (const d of [...this.dispatching]) {
      if (d.runId !== runId) continue
      d.abort(err)
      pending = true
    }
    const a = this.runs.get(runId)
    if (!a) {
      if (!pending) this.rememberEarlyCancel(runId)
      return
    }
    a.cancelRequested = true
    this.sendOn(a.ws, { type: 'run:cancel', runId })
  }

  private rememberEarlyCancel(runId: string): void {
    this.cancelledEarly.add(runId)
    if (this.cancelledEarly.size <= MAX_EARLY_CANCELS) return
    const [oldest] = this.cancelledEarly
    this.cancelledEarly.delete(oldest!)
  }

  /** Handle for a run this process holds, including one adopted after a restart. */
  handleFor(runId: string): WorkerHandle | undefined {
    const a = this.runs.get(runId)
    return a && this.buildHandle(runId, a)
  }

  private buildHandle(runId: string, assignment: Assignment): WorkerHandle {
    return {
      runId,
      workspacePath: assignment.workspacePath,
      // Remote workspaces live on the worker's disk — the worker sweeps them;
      // the server's cleanup must not try to delete paths it can't see.
      worktreeClonePath: undefined,
      ephemeral: false,
      workerId: assignment.workerId,
      cancel: async () => {
        this.requestCancel(runId)
      },
      // Best effort: a detached run misses this refresh and gets the next one.
      updateRepoToken: async (token) => {
        const a = this.runs.get(runId)
        if (a) this.sendOn(a.ws, { type: 'run:credentials', runId, repoToken: token })
      },
      updateMcpAuth: async (auth) => {
        const a = this.runs.get(runId)
        if (a) this.sendOn(a.ws, { type: 'run:mcpAuth', runId, auth })
      },
    }
  }

  private onConnection(ws: WebSocket): void {
    let workerId: string | undefined
    let socketClosed = false
    let protocolClose = false
    let pending = 0
    let chain = Promise.resolve()

    const rejectSocket = (code: number, reason: string): void => {
      if (protocolClose) return
      socketClosed = true
      protocolClose = true
      try {
        ws.close(code, reason)
      } catch {
        // already closing
      }
    }

    ws.on('message', (data) => {
      // Renewed on receipt: frames queue behind slow log and database writes, and
      // that backlog is this server's delay, not the worker's silence.
      const sender = workerId ? this.workers.get(workerId) : undefined
      if (sender?.ws === ws) sender.lastHeartbeat = Date.now()
      pending++
      const next = chain
        .then(() => this.handleSocketMessage(ws, data, {
          get workerId() {
            return workerId
          },
          set workerId(id: string | undefined) {
            workerId = id
          },
          socketClosed: () => socketClosed,
          protocolClosed: () => protocolClose,
          rejectSocket,
        }))
        .catch((err) => {
          reporter.captureException(err, {
            tags: { component: 'worker-control', workerId: workerId ?? 'unknown' },
          })
        })
        .finally(() => {
          pending--
          if (pending === 0 && this.socketChains.get(ws) === next) {
            this.socketChains.delete(ws)
          }
        })
      chain = next
      this.socketChains.set(ws, next)
    })

    // `ws` emits this for an invalid frame and closes the socket itself; without
    // a listener it would take down the whole server.
    ws.on('error', (err) => {
      console.warn(`[worker-control] Socket error from ${workerId ?? 'unidentified worker'}: ${err.message}`)
    })

    ws.on('close', () => {
      socketClosed = true
      if (!workerId) return
      const w = this.workers.get(workerId)
      if (w?.ws === ws) {
        this.workers.delete(workerId)
        if (protocolClose) {
          this.failRunsOfWorker(workerId, 'protocol violation', { systemEvent: false, ws })
        } else {
          console.warn(`[worker-control] Worker disconnected: ${workerId}`)
          this.detachWorkerSocket(workerId, ws)
        }
      }
    })
  }

  private async handleSocketMessage(
    ws: WebSocket,
    data: Buffer | ArrayBuffer | Buffer[] | string,
    ctx: {
      workerId: string | undefined
      socketClosed: () => boolean
      protocolClosed: () => boolean
      rejectSocket: (code: number, reason: string) => void
    }
  ): Promise<void> {
    if (ctx.protocolClosed()) return
    if (this.stopped) {
      // Its runs belong to the replacement server now: adopting them here, or
      // declining them as unknown, would cost a healthy worker its run.
      ws.close(1001, 'server shutting down')
      return
    }
    if (rawMessageBytes(data) > this.maxMessageBytes) {
      ctx.rejectSocket(1009, 'message too large')
      return
    }
    const parsed = parseWorkerToServerMessage(data.toString())
    if (!parsed.ok) {
      ctx.rejectSocket(parsed.error === 'oversized-batch' ? 1009 : 1008, parsed.error)
      return
    }
    const msg = parsed.message
    if (!ctx.workerId && msg.type !== 'worker:hello') {
      ctx.rejectSocket(1008, 'hello required')
      return
    }

    switch (msg.type) {
      case 'worker:hello': {
        if (ctx.socketClosed()) break
        if (ctx.workerId && msg.workerId !== ctx.workerId) {
          console.warn(
            `[worker-control] Ignoring identity change on socket ${ctx.workerId} → ${msg.workerId}`
          )
          break
        }
        if (ctx.workerId && msg.workerId === ctx.workerId) {
          const current = this.workers.get(ctx.workerId)
          if (current && current.ws === ws) {
            current.capabilities = msg.capabilities
            current.reportedRunIds = new Set(msg.activeRunIds)
            this.notePreparing(ws, msg.preparingRunIds ?? [])
          }
          break
        }
        const existing = this.workers.get(msg.workerId)
        if (existing && existing.ws !== ws) {
          if (this.hasAssignmentsOn(existing.ws)) {
            const claimed = [...msg.activeRunIds, ...(msg.pendingRunIds ?? [])]
            const mayTakeOver = this.claimsIntersectWorkerAssignments(msg.workerId, claimed)
            if (!mayTakeOver) {
              ctx.rejectSocket(4002, 'duplicate identity with active assignment')
              break
            }
            const oldWs = existing.ws
            const alive = await this.probeSocketAlive(oldWs)
            if (ctx.socketClosed() || this.stopped) break
            // Re-read after the probe await — another hello may have moved the binding.
            const current = this.workers.get(msg.workerId)
            if (current?.ws === ws) {
              // Already bound to this socket (racing hello completed); refresh below.
            } else if (
              alive &&
              oldWs.readyState === WebSocket.OPEN &&
              current?.ws === oldWs
            ) {
              ctx.rejectSocket(4002, 'duplicate identity with active assignment')
              break
            } else if (current?.ws === oldWs || !current) {
              // Half-open / dead peer: move the identity onto this socket. Do not
              // failRunsOfWorker — the reconnecting worker still owns the runs.
              this.seizeWorkerSocket(msg.workerId, oldWs, ws, new Set(claimed))
              console.warn(
                `[worker-control] Worker ${msg.workerId} reclaimed half-open socket ` +
                  `(claimed ${claimed.length} run id(s))`
              )
            } else {
              // A different live socket already holds this identity.
              ctx.rejectSocket(4002, 'duplicate identity with active assignment')
              break
            }
          } else {
            existing.ws.close(4000, 'replaced by new connection')
          }
        }
        ctx.workerId = msg.workerId
        this.workers.set(msg.workerId, {
          workerId: msg.workerId,
          ws,
          capabilities: msg.capabilities,
          lastHeartbeat: Date.now(),
          reportedRunIds: new Set(msg.activeRunIds),
        })
        console.log(
          `[worker-control] Worker connected: ${msg.workerId} ` +
            `(runners: ${msg.capabilities.runners.join(', ') || 'none'}, v${msg.capabilities.version})`
        )
        this.waiters.get(msg.workerId)?.resolve(this.workers.get(msg.workerId)!)
        if (ws.readyState !== WebSocket.OPEN || ctx.socketClosed()) {
          this.workers.delete(msg.workerId)
          this.detachOrFailRuns(msg.workerId, ws)
          break
        }
        await this.adoptPendingRuns(msg.workerId, ws, msg.pendingRunIds ?? [])
        this.notePreparing(ws, msg.preparingRunIds ?? [])
        for (const runId of [...msg.activeRunIds, ...(msg.preparingRunIds ?? [])]) {
          if (this.isOverFor(msg.workerId, runId)) this.sendOn(ws, { type: 'run:cancel', runId })
        }
        break
      }
      case 'worker:heartbeat': {
        const w = ctx.workerId ? this.workers.get(ctx.workerId) : undefined
        if (w && w.ws === ws) {
          w.reportedRunIds = new Set(msg.activeRunIds)
        }
        if (ctx.workerId) this.notePreparing(ws, msg.preparingRunIds ?? [])
        break
      }
      case 'run:started': {
        await this.enqueueRunWork(msg.runId, () => this.handleRunStarted(ws, ctx.workerId, msg))
        break
      }
      case 'run:event': {
        await this.enqueueRunWork(msg.runId, () => this.handleRunEvent(ws, ctx.workerId, msg))
        break
      }
      case 'run:exit': {
        await this.enqueueRunWork(msg.runId, () => this.handleRunExit(ws, ctx.workerId, msg))
        break
      }
    }
  }

  private enqueueRunWork<T>(runId: string, work: () => Promise<T>): Promise<T> {
    const prev = this.runLocks.get(runId) ?? Promise.resolve()
    const next = prev.then(work, work)
    const tail = next.then(
      () => undefined,
      () => undefined
    )
    this.runLocks.set(runId, tail)
    void tail.finally(() => {
      if (this.runLocks.get(runId) === tail) this.runLocks.delete(runId)
    })
    return next
  }

  private pendingSocketChain(ws: WebSocket | null | undefined): Promise<void> | undefined {
    return ws ? this.socketChains.get(ws) : undefined
  }

  /** Wait for `promise` to settle, returning false if `timeoutMs` elapsed first. */
  private waitBounded(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
    if (timeoutMs <= 0) return Promise.resolve(false)
    return new Promise<boolean>((resolve) => {
      let settled = false
      const finish = (completed: boolean): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(completed)
      }
      const timer = setTimeout(() => finish(false), timeoutMs)
      timer.unref?.()
      promise.then(
        () => finish(true),
        () => finish(true)
      )
    })
  }

  /**
   * Wait for queued frames on `ws` and in-flight work on `runId`'s lock,
   * bounded so a wedged log append cannot delay failure indefinitely.
   */
  private async drainBeforeSettlement(ws: WebSocket | null, runId: string): Promise<void> {
    const deadline = Date.now() + this.frameDrainTimeoutMs
    for (;;) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      const targets: Promise<unknown>[] = []
      const chain = this.pendingSocketChain(ws)
      if (chain) targets.push(chain)
      const lock = this.runLocks.get(runId)
      if (lock) targets.push(lock)
      if (targets.length === 0) break
      const completed = await this.waitBounded(Promise.allSettled(targets), remaining)
      if (!completed) break
    }
  }

  /** Drain `ws`'s frame chain and every run lock belonging to runs on it, bounded. */
  private async drainWorkerSocket(workerId: string, ws: WebSocket): Promise<void> {
    const deadline = Date.now() + this.frameDrainTimeoutMs
    for (;;) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      const targets: Promise<unknown>[] = []
      const chain = this.pendingSocketChain(ws)
      if (chain) targets.push(chain)
      for (const a of this.runs.values()) {
        if (a.workerId !== workerId) continue
        if (a.ws && a.ws !== ws) continue
        const lock = this.runLocks.get(a.spec.runId)
        if (lock) targets.push(lock)
      }
      if (targets.length === 0) break
      const completed = await this.waitBounded(Promise.allSettled(targets), remaining)
      if (!completed) break
    }
  }

  /** Detach a lost socket after letting any already-received frames finish (bounded). */
  private detachWorkerSocket(workerId: string, ws: WebSocket, cause?: string): void {
    const hasPendingLock = [...this.runs.values()].some(
      (a) => a.workerId === workerId && (!a.ws || a.ws === ws) && this.runLocks.has(a.spec.runId)
    )
    if (!this.pendingSocketChain(ws) && !hasPendingLock) {
      this.detachOrFailRuns(workerId, ws, cause)
      return
    }
    void this.drainWorkerSocket(workerId, ws).then(() => {
      if (this.stopped) return
      this.detachOrFailRuns(workerId, ws, cause)
    })
  }

  private liveAckSocket(runId: string): WebSocket | null {
    return this.runs.get(runId)?.ws ?? null
  }

  private notifySinkEvent(sink: WorkerEventSink, ev: RunEventInit, durable: boolean): void {
    if (durable && sink.onDurableEvent) sink.onDurableEvent(ev)
    else sink.onEvent(ev)
  }

  private socketStillBound(workerId: string, ws: WebSocket): boolean {
    return ws.readyState === WebSocket.OPEN && this.workers.get(workerId)?.ws === ws
  }

  /**
   * Accept the frame's delivery mode, or drop it. The first frame decides; a
   * later frame of the other kind is refused so an unsequenced frame can never
   * bypass the durable cursor of a run already using resumable delivery.
   */
  private acceptMode(a: Assignment, sequenced: boolean): boolean {
    const mode: DeliveryMode = sequenced ? 'sequenced' : 'legacy'
    if (a.mode === 'unset') {
      a.mode = mode
      return true
    }
    if (a.mode === mode) return true
    console.warn(
      `[worker-control] Dropping ${mode} frame for run ${a.spec.runId} — ` +
        `assignment is in ${a.mode} delivery mode`
    )
    return false
  }

  private async handleRunStarted(
    ws: WebSocket,
    workerId: string | undefined,
    msg: { runId: string; sequence?: number; workspacePath?: string; assignId?: string }
  ): Promise<void> {
    const acked =
      this.ackIfFinalized(ws, workerId, msg.runId, msg.sequence) ||
      this.ackIfTerminalRecovery(ws, workerId, msg.runId, msg.sequence)
    if (acked) {
      // Older workers ignore a cancel that arrives before their CLI is up.
      if (this.isOverFor(workerId, msg.runId)) {
        this.sendOn(ws, { type: 'run:cancel', runId: msg.runId })
      }
      return
    }
    const a = this.ownedAssignment(msg.runId, ws)
    if (!a) return
    if (!a.recovered && msg.assignId && msg.assignId !== a.assignId) return
    if (!msg.assignId && this.hasStaleSuppression(msg.runId, ws, a.generation)) return
    if (this.consumeIgnoredStarted(msg.runId, ws, a.generation)) return
    if (!this.acceptMode(a, msg.sequence !== undefined)) return
    if (msg.sequence === undefined) {
      if (a.started) return
      a.workspacePath = msg.workspacePath
      a.settle(this.buildHandle(msg.runId, a))
      return
    }
    const decision = this.sequenceDecision(a, msg.sequence)
    if (decision === 'gap') return
    if (decision === 'duplicate') {
      this.sendAck(this.liveAckSocket(msg.runId), msg.runId, msg.sequence)
      return
    }
    const persist = await a.log.append([], msg.sequence)
    if (persist === 'rejected' || this.runs.get(msg.runId) !== a) return
    if (!a.started) {
      a.workspacePath = msg.workspacePath
      a.settle(this.buildHandle(msg.runId, a))
    }
    a.durableSequence = msg.sequence
    this.sendAck(this.liveAckSocket(msg.runId), msg.runId, msg.sequence)
  }

  private async handleRunEvent(
    ws: WebSocket,
    workerId: string | undefined,
    msg: { runId: string; sequence?: number; events: RunEventInit[] }
  ): Promise<void> {
    if (this.ackIfFinalized(ws, workerId, msg.runId, msg.sequence)) return
    if (this.ackIfTerminalRecovery(ws, workerId, msg.runId, msg.sequence)) return
    const a = this.ownedAssignment(msg.runId, ws)
    if (!a) return
    if (!this.acceptMode(a, msg.sequence !== undefined)) return
    if (msg.sequence === undefined) {
      for (const ev of msg.events) a.sink.onEvent(ev)
      return
    }
    const decision = this.sequenceDecision(a, msg.sequence)
    if (decision === 'gap') return
    if (decision === 'duplicate') {
      this.sendAck(this.liveAckSocket(msg.runId), msg.runId, msg.sequence)
      return
    }
    const persist = await a.log.append(msg.events, msg.sequence)
    if (persist === 'rejected' || this.runs.get(msg.runId) !== a) return
    // `capped` means the cursor advanced durably but the events were not
    // written (log at its byte cap) — still stream them live, still ACK.
    if (persist === 'appended' || persist === 'capped') {
      for (const ev of msg.events) this.notifySinkEvent(a.sink, ev, true)
    }
    a.durableSequence = msg.sequence
    this.sendAck(this.liveAckSocket(msg.runId), msg.runId, msg.sequence)
  }

  private async handleRunExit(
    ws: WebSocket,
    workerId: string | undefined,
    msg: WorkerRunExitMessage
  ): Promise<void> {
    if (this.ackIfFinalized(ws, workerId, msg.runId, msg.sequence)) return
    if (this.ackIfTerminalRecovery(ws, workerId, msg.runId, msg.sequence)) return
    const a = this.ownedAssignment(msg.runId, ws)
    if (!a) return
    if (!this.acceptMode(a, msg.sequence !== undefined)) return
    if (msg.sequence === undefined) {
      if (!a.started) {
        a.fail(startFailure(a.workerId, msg))
      } else {
        clearTimeout(a.timeout)
        this.clearReconnectTimer(a)
        this.runs.delete(msg.runId)
        await Promise.resolve(a.sink.onExit(msg.status, msg.exitCode))
      }
      return
    }
    const decision = this.sequenceDecision(a, msg.sequence)
    if (decision === 'gap') return
    if (decision === 'duplicate') {
      this.sendAck(this.liveAckSocket(msg.runId) ?? ws, msg.runId, msg.sequence)
      return
    }
    if (!a.started) {
      a.fail(startFailure(a.workerId, msg))
      a.durableSequence = msg.sequence
      this.finalAcks.set(msg.runId, { workerId: a.workerId, sequence: msg.sequence })
      this.sendAck(ws, msg.runId, msg.sequence)
      return
    }
    a.receivedExit = { status: msg.status, exitCode: msg.exitCode, sequence: msg.sequence }
    await this.finalizeReceivedExit(a, a.receivedExit, ws)
  }

  /** Save a terminal result and acknowledge it, or arrange for another attempt. */
  private async finalizeReceivedExit(
    a: Assignment,
    exit: NonNullable<Assignment['receivedExit']>,
    ws: WebSocket | null
  ): Promise<void> {
    const runId = a.spec.runId
    a.exitInFlight = true
    try {
      await Promise.resolve(a.sink.onExit(exit.status, exit.exitCode))
    } catch (err) {
      // Terminal state was not persisted. Do not record a final ACK and do not
      // acknowledge, so the worker keeps the frame spooled — but the worker has
      // no reason to resend on its own (its cursor covers the frame and the
      // socket is fine), so the server must ask for it again.
      a.exitInFlight = false
      reporter.captureException(err instanceof Error ? err : new Error(String(err)), {
        tags: { component: 'worker-control', op: 'runExit', workerId: a.workerId, runId },
      })
      console.error(
        `[worker-control] Terminal finalization failed for run ${runId} — ` +
          `leaving the frame unacknowledged for replay:`,
        err
      )
      if (this.stopped) return
      if (a.workerGone || this.isLiveSocket(a.ws)) {
        this.scheduleExitRedrive(a)
      } else {
        // A socket that died mid-finalize skipped arming the detach timer, and
        // its reconnect resume will re-deliver the frame anyway.
        this.armReconnectTimerIfDetached(a)
      }
      return
    }
    a.exitInFlight = false
    a.durableSequence = exit.sequence
    this.finalAcks.set(runId, { workerId: a.workerId, sequence: exit.sequence })
    const ackWs = this.liveAckSocket(runId) ?? ws
    clearTimeout(a.timeout)
    this.clearReconnectTimer(a)
    this.clearExitRedrive(a)
    this.runs.delete(runId)
    this.sendAck(ackWs, runId, exit.sequence)
  }

  private isLiveSocket(ws: WebSocket | null | undefined): ws is WebSocket {
    return !!ws && ws.readyState === WebSocket.OPEN
  }

  /**
   * Arm the next re-drive of a terminal frame the server could not persist.
   *
   * Backs off exponentially and is bounded by one delivery window from the first
   * failure on this socket — the same window a disconnected worker gets — so a
   * wedged database cannot keep a one-shot task (and its bill) alive
   * indefinitely. Only one timer is ever armed, so repeated failures cannot
   * become a hot loop.
   */
  private scheduleExitRedrive(a: Assignment): void {
    if (a.exitRetryTimer) return
    const now = Date.now()
    if (a.exitRetryDeadline === undefined) a.exitRetryDeadline = now + this.reconnectTimeoutMs
    const remaining = a.exitRetryDeadline - now
    if (remaining <= 0 && !a.exitInFlight) {
      this.abandonTerminalDelivery(a)
      return
    }
    const step = a.exitRetryDelayMs ?? this.exitRetryInitialDelayMs
    a.exitRetryDelayMs = Math.min(step * 2, this.exitRetryMaxDelayMs)
    a.exitRetryTimer = setTimeout(() => {
      a.exitRetryTimer = undefined
      this.redriveTerminalFrame(a)
    }, remaining > 0 ? Math.min(step, remaining) : step)
  }

  /** Ask the worker to rewind to the durable cursor and resend the terminal frame. */
  private redriveTerminalFrame(a: Assignment): void {
    const runId = a.spec.runId
    if (this.runs.get(runId) !== a) return
    if (!a.workerGone && !this.isLiveSocket(a.ws)) {
      // Disconnected in the meantime: reconnect resume owns recovery now, under
      // the detach deadline, so a stale retry must not shadow it.
      this.clearExitRedrive(a)
      this.armReconnectTimerIfDetached(a)
      return
    }
    if (a.exitInFlight) {
      // A resend is already being finalized, so that attempt owns the outcome:
      // asking again would queue a duplicate behind it, and giving up on the
      // window would reject a frame the finalize may be about to ACK. Checked
      // before the deadline for exactly that reason.
      this.scheduleExitRedrive(a)
      return
    }
    const now = Date.now()
    const deadline = a.exitRetryDeadline ?? 0
    const step = a.exitRetryDelayMs ?? this.exitRetryInitialDelayMs
    // The follow-up timer waits this long for the resent frame. Asking when
    // less than that remains clamps the timer to a few milliseconds and rejects
    // the delivery before the frame is read, so the worker's answer is dropped.
    // Give up instead of requesting a frame this window can no longer accept.
    if (!(now < deadline && deadline - now >= step)) {
      this.abandonTerminalDelivery(a)
      return
    }
    if (a.workerGone && a.receivedExit) {
      const exit = a.receivedExit
      void this.enqueueRunWork(runId, async () => {
        if (this.runs.get(runId) === a) await this.finalizeReceivedExit(a, exit, null)
      })
    } else {
      this.sendOn(a.ws, { type: 'run:resume', runId, sequence: a.durableSequence })
    }
    // Arm the next attempt now: the worker may resend and fail again, or never
    // answer at all, and both cases must stay bounded.
    this.scheduleExitRedrive(a)
  }

  /**
   * Give up on a terminal frame that never became durable. The worker is told
   * so it stops retrying and exits visibly non-zero rather than idling for the
   * lifetime of its task. Because the terminal result was already passed to the
   * sink (and the runner retries persisting that true status itself), we drop
   * the assignment instead of synthesizing a 'failed' outcome.
   */
  private abandonTerminalDelivery(a: Assignment): void {
    const runId = a.spec.runId
    if (this.runs.get(runId) !== a) return
    const windowMs = this.reconnectTimeoutMs
    console.error(
      `[worker-control] Could not persist the terminal result for run ${runId} ` +
        `within ${windowMs}ms — rejecting the delivery`
    )
    if (this.isLiveSocket(a.ws)) {
      this.sendOn(a.ws, { type: 'run:reject', runId, reason: REJECT_REASON })
    }
    if (a.receivedExit) {
      this.dropReceivedExit(a)
      return
    }
    this.failDetachedAssignment(
      a,
      `terminal result could not be persisted within ${windowMs}ms`
    )
  }

  /**
   * Drop an assignment whose terminal outcome was already handed to the sink.
   * The runner retries saving the true status on its own; synthesizing a
   * failure here would overwrite a completed run with 'failed'.
   */
  private dropReceivedExit(a: Assignment): void {
    const runId = a.spec.runId
    if (this.runs.get(runId) !== a) return
    this.clearReconnectTimer(a)
    this.clearExitRedrive(a)
    clearTimeout(a.timeout)
    this.runs.delete(runId)
  }

  private clearExitRedrive(a: Assignment): void {
    if (a.exitRetryTimer) {
      clearTimeout(a.exitRetryTimer)
      a.exitRetryTimer = undefined
    }
    a.exitRetryDelayMs = undefined
    a.exitRetryDeadline = undefined
  }

  private sequenceDecision(a: Assignment, sequence: number): 'apply' | 'duplicate' | 'gap' {
    if (sequence <= a.durableSequence) return 'duplicate'
    if (sequence === a.durableSequence + 1) return 'apply'
    return 'gap'
  }

  private sendAck(ws: WebSocket | null | undefined, runId: string, sequence: number): void {
    this.sendOn(ws, { type: 'run:ack', runId, sequence })
  }

  private ackIfFinalized(
    ws: WebSocket,
    workerId: string | undefined,
    runId: string,
    sequence: number | undefined
  ): boolean {
    if (sequence === undefined || !workerId) return false
    const done = this.finalAcks.get(runId)
    if (!done || done.workerId !== workerId || sequence > done.sequence) return false
    this.sendAck(ws, runId, sequence)
    return true
  }

  private ackIfTerminalRecovery(
    ws: WebSocket,
    workerId: string | undefined,
    runId: string,
    sequence: number | undefined
  ): boolean {
    if (sequence === undefined || !workerId) return false
    const term = this.terminalRuns.get(runId)
    if (!term || term.workerId !== workerId) return false
    const prev = this.finalAcks.get(runId)?.sequence ?? term.durableSequence
    this.finalAcks.set(runId, { workerId, sequence: Math.max(prev, sequence) })
    this.sendAck(ws, runId, sequence)
    return true
  }

  /** The run is over here even if the worker has yet to notice. */
  private isOverFor(workerId: string | undefined, runId: string): boolean {
    return workerId !== undefined && this.terminalRuns.get(runId)?.workerId === workerId
  }

  private notifyRecoveryOutcome(
    recovered: RecoverRunResult,
    adopted: boolean
  ): void {
    if (!recovered || isRecoveredTerminalRun(recovered)) return
    if (adopted) recovered.onAdopted?.()
    else recovered.onAbandoned?.()
  }

  /**
   * Bind every run a reconnecting worker reported, and tell it explicitly when
   * a run cannot be bound. Without that `run:reject` the worker would keep the
   * frames spooled and retry until its delivery window expired — a guaranteed
   * stall for a run this process will never adopt.
   */
  private async adoptPendingRuns(workerId: string, ws: WebSocket, pendingRunIds: string[]): Promise<void> {
    for (const runId of pendingRunIds) {
      const outcome = await this.adoptPendingRun(workerId, ws, runId)
      if (outcome !== 'declined') continue
      console.warn(`[worker-control] Rejecting run ${runId} reported by worker ${workerId}`)
      this.sendOn(ws, { type: 'run:reject', runId, reason: REJECT_REASON })
    }
  }

  private async adoptPendingRun(
    workerId: string,
    ws: WebSocket,
    runId: string
  ): Promise<AdoptionOutcome> {
    const done = this.finalAcks.get(runId)
    if (done && done.workerId === workerId) {
      this.sendAck(ws, runId, done.sequence)
      // The worker ignores an ACK for a frame whose write it saw time out, and
      // sends nothing until resumed. Asking for the last frame again covers
      // that; a worker the ACK already satisfied has dropped the run.
      this.sendOn(ws, { type: 'run:resume', runId, sequence: Math.max(0, done.sequence - 1) })
      return 'bound'
    }
    const existing = this.runs.get(runId)
    if (existing) {
      if (existing.workerId !== workerId) return 'declined'
      // Held by another live socket of the same identity: the duplicate-identity
      // guard owns that case; never tell a healthy holder to drop its run.
      if (existing.ws && existing.ws !== ws && existing.ws.readyState === WebSocket.OPEN) {
        return 'skipped'
      }
      this.rebindAssignment(existing, ws)
      return 'bound'
    }
    const recovered = await this.recoverRun?.(runId, workerId)
    if (!this.socketStillBound(workerId, ws)) {
      this.notifyRecoveryOutcome(recovered, false)
      return 'skipped'
    }
    if (!recovered || recovered.workerId !== workerId) {
      this.notifyRecoveryOutcome(recovered, false)
      return 'declined'
    }
    if (isRecoveredTerminalRun(recovered)) {
      this.installTerminalRecovery(recovered, ws)
      return 'bound'
    }
    const existingAfter = this.runs.get(runId)
    if (existingAfter) {
      if (existingAfter.workerId !== workerId) {
        this.notifyRecoveryOutcome(recovered, false)
        return 'declined'
      }
      this.rebindAssignment(existingAfter, ws)
      this.notifyRecoveryOutcome(recovered, true)
      return 'bound'
    }
    const installed = await this.installRecoveredBinding(recovered, ws)
    this.notifyRecoveryOutcome(recovered, installed)
    return installed ? 'bound' : 'skipped'
  }

  private rebindAssignment(assignment: Assignment, ws: WebSocket): void {
    this.clearReconnectTimer(assignment)
    // This resume supersedes any terminal re-drive armed for the old socket.
    this.clearExitRedrive(assignment)
    assignment.detachCause = undefined
    assignment.workerGone = false
    assignment.ws = ws
    this.sendOn(ws, {
      type: 'run:resume',
      runId: assignment.spec.runId,
      sequence: assignment.durableSequence,
    })
    if (assignment.cancelRequested) {
      this.sendOn(ws, { type: 'run:cancel', runId: assignment.spec.runId })
    }
  }

  private installTerminalRecovery(recovered: RecoveredTerminalRun, ws: WebSocket): void {
    this.terminalRuns.set(recovered.runId, {
      workerId: recovered.workerId,
      durableSequence: recovered.durableSequence,
    })
    this.finalAcks.set(recovered.runId, {
      workerId: recovered.workerId,
      sequence: recovered.durableSequence,
    })
    this.sendOn(ws, {
      type: 'run:resume',
      runId: recovered.runId,
      sequence: recovered.durableSequence,
    })
  }

  private async installRecoveredBinding(binding: RecoverableRunBinding, ws: WebSocket): Promise<boolean> {
    if (!this.socketStillBound(binding.workerId, ws)) return false
    const runId = binding.runId
    // The log this process will append to is the authority for the cursor —
    // never a number handed in, which could sit above the durable prefix and
    // silently skip a frame the worker would then never resend.
    const log = await this.openDeliveryLogFor(runId)
    if (!this.socketStillBound(binding.workerId, ws)) return false
    if (this.runs.has(runId)) {
      const existing = this.runs.get(runId)
      return existing?.workerId === binding.workerId
    }
    const assignment: Assignment = {
      spec: {
        runId,
        agentId: '',
        runner: 'claude',
        prompt: '',
        env: {},
        workspace: { kind: 'ephemeral' },
      },
      sink: binding.sink,
      workerId: binding.workerId,
      ws,
      generation: this.nextAssignmentGeneration++,
      assignId: 'recovered',
      recovered: true,
      mode: 'sequenced',
      workspacePath: binding.handle.workspacePath,
      started: true,
      preparing: false,
      assignedAt: Date.now(),
      durableSequence: log.cursor,
      log,
      settle: () => {},
      fail: () => {},
      timeout: setTimeout(() => {}, 0),
    }
    clearTimeout(assignment.timeout)
    this.runs.set(runId, assignment)
    this.sendOn(ws, { type: 'run:resume', runId, sequence: log.cursor })
    return true
  }

  /**
   * The socket is gone but its worker may not be: hold its runs for one
   * reconnect window. `cause` is set when the loss was not an ordinary close.
   */
  private detachOrFailRuns(workerId: string, ws: WebSocket, cause?: string): void {
    for (const a of [...this.runs.values()]) {
      if (a.workerId !== workerId) continue
      if (a.ws && a.ws !== ws) continue
      if (a.exitInFlight || a.workerGone) {
        a.ws = null
        continue
      }
      if (!a.started && !a.preparing) {
        // Nothing says the worker ever received this run, so there is nothing to wait for.
        a.fail(new Error(`Worker ${workerId} ${cause ?? 'disconnected'}`))
        continue
      }
      if (!a.ws && a.reconnectTimer) continue
      this.clearReconnectTimer(a)
      // A pending terminal re-drive belongs to the socket that just went away;
      // the reconnect resume replaces it under the detach deadline.
      this.clearExitRedrive(a)
      a.ws = null
      a.detachCause = cause
      this.armReconnectTimer(a)
    }
  }

  /** Arm the detach deadline for an assignment left without a live socket. */
  private armReconnectTimerIfDetached(a: Assignment): void {
    if (a.reconnectTimer) return
    if (a.ws && a.ws.readyState === WebSocket.OPEN) return
    a.ws = null
    this.armReconnectTimer(a)
  }

  private armReconnectTimer(a: Assignment): void {
    a.reconnectTimer = setTimeout(() => {
      a.reconnectTimer = undefined
      const lapsed = `did not reconnect within ${this.reconnectTimeoutMs}ms`
      const reason = a.detachCause ? `${a.detachCause} and ${lapsed}` : lapsed
      const workerWs = this.workers.get(a.workerId)?.ws ?? null
      if (!this.pendingSocketChain(workerWs) && !this.runLocks.has(a.spec.runId)) {
        this.expireDetachedAssignment(a, reason)
        return
      }
      void this.drainBeforeSettlement(workerWs, a.spec.runId).then(() => {
        if (this.stopped) return
        this.expireDetachedAssignment(a, reason)
      })
    }, this.reconnectTimeoutMs)
  }

  private expireDetachedAssignment(a: Assignment, reason: string): void {
    if (this.runs.get(a.spec.runId) !== a) return
    if (a.ws !== null) return
    this.failDetachedAssignment(a, reason)
  }

  private failDetachedAssignment(a: Assignment, reason: string): void {
    const runId = a.spec.runId
    if (this.runs.get(runId) !== a) return
    if (a.receivedExit) {
      this.dropReceivedExit(a)
      return
    }
    this.clearReconnectTimer(a)
    this.clearExitRedrive(a)
    clearTimeout(a.timeout)
    const err = new Error(`Worker ${a.workerId} ${reason}`)
    if (!a.started) {
      // The caller is still awaiting the start and reports its rejection.
      a.fail(err)
      return
    }
    this.runs.delete(runId)
    reporter.captureMessage(err.message, 'warning', {
      tags: { component: 'worker-control', workerId: a.workerId, runId },
    })
    a.sink.onEvent({
      kind: 'raw',
      stream: 'system',
      text: `[Conduit: worker ${a.workerId} ${reason} — failing this run.]`,
    })
    this.failSink(a, runId)
  }

  /**
   * Synthesize a terminal failure into a sink. `onExit` can reject (the runner
   * propagates a failed status write so a live delivery stays retryable), and on
   * these give-up paths there is nothing left to retry with — so the rejection
   * is reported rather than left to crash the process.
   */
  private failSink(a: Assignment, runId: string): void {
    void Promise.resolve()
      .then(() => a.sink.onExit('failed', null))
      .catch((err: unknown) => {
        reporter.captureException(err instanceof Error ? err : new Error(String(err)), {
          tags: {
            component: 'worker-control',
            op: 'failSink',
            workerId: a.workerId,
            runId,
          },
        })
        console.error(`[worker-control] Failed to record the failure of run ${runId}:`, err)
      })
  }

  private clearReconnectTimer(a: Assignment): void {
    if (a.reconnectTimer) {
      clearTimeout(a.reconnectTimer)
      a.reconnectTimer = undefined
    }
  }

  /** Assignment exists and was dispatched on this exact socket. */
  private ownedAssignment(runId: string, socket: WebSocket): Assignment | undefined {
    const a = this.runs.get(runId)
    if (!a || a.ws !== socket) return undefined
    return a
  }

  private hasAssignmentsOn(ws: WebSocket): boolean {
    for (const a of this.runs.values()) {
      if (a.ws === ws) return true
    }
    return false
  }

  /** True when any claimed run id is currently assigned to this workerId. */
  private claimsIntersectWorkerAssignments(workerId: string, claimed: string[]): boolean {
    if (claimed.length === 0) return false
    const assigned = new Set<string>()
    for (const a of this.runs.values()) {
      if (a.workerId === workerId) assigned.add(a.spec.runId)
    }
    for (const id of claimed) {
      if (assigned.has(id)) return true
    }
    return false
  }

  /**
   * Ping the peer and wait briefly for a pong. Half-open TCP leaves readyState
   * OPEN but never answers; live Node `ws` clients auto-pong.
   */
  private probeSocketAlive(ws: WebSocket): Promise<boolean> {
    if (ws.readyState !== WebSocket.OPEN) return Promise.resolve(false)
    return new Promise((resolve) => {
      let settled = false
      const finish = (alive: boolean): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        ws.off('pong', onPong)
        resolve(alive)
      }
      const onPong = (): void => finish(true)
      const timer = setTimeout(() => finish(false), this.socketProbeTimeoutMs)
      ws.once('pong', onPong)
      try {
        ws.ping()
      } catch {
        finish(false)
      }
    })
  }

  /**
   * Bind a reconnecting socket over a dead/half-open peer that still owns this
   * workerId's assignments. Updates the registry before tearing down the old
   * socket so its `close` handler does not detach or fail the runs. A run the
   * reconnecting worker did not claim is detached instead: bound to a healthy
   * socket that knows nothing about it, it would stay running forever.
   */
  private seizeWorkerSocket(
    workerId: string,
    oldWs: WebSocket,
    newWs: WebSocket,
    claimed: Set<string>
  ): void {
    for (const a of this.runs.values()) {
      if (a.workerId !== workerId || !claimed.has(a.spec.runId)) continue
      this.clearReconnectTimer(a)
      a.detachCause = undefined
      a.ws = newWs
    }
    this.detachWorkerSocket(workerId, oldWs)
    const worker = this.workers.get(workerId)
    if (worker && worker.ws === oldWs) {
      worker.ws = newWs
      worker.lastHeartbeat = Date.now()
    }
    try {
      // terminate: a half-open peer may never complete a clean close handshake.
      oldWs.terminate()
    } catch {
      // already destroyed
    }
  }

  /** True when a prior attempt on this socket timed out (different generation). */
  private hasStaleSuppression(runId: string, ws: WebSocket, generation: number): boolean {
    for (const entry of this.ignoreNextStarted) {
      if (entry.runId === runId && entry.ws === ws && entry.generation !== generation) return true
    }
    return false
  }

  /** True when this frame belongs to a timed-out assignment generation on this socket. */
  private consumeIgnoredStarted(runId: string, ws: WebSocket, generation?: number): boolean {
    for (const entry of this.ignoreNextStarted) {
      if (entry.runId === runId && entry.ws === ws && entry.generation === generation) {
        this.ignoreNextStarted.delete(entry)
        return true
      }
    }
    return false
  }

  /**
   * Lease enforcement. Silence past the lease means the connection is useless,
   * not that the worker is dead: a starved container or a stalled network path
   * looks the same and recovers. So drop the socket and let the runs wait out
   * the reconnect window, like any other lost connection.
   */
  private checkLeases(): void {
    const now = Date.now()
    for (const w of [...this.workers.values()]) {
      if (now - w.lastHeartbeat <= this.leaseMs) continue
      this.workers.delete(w.workerId)
      try {
        w.ws.close(4001, 'lease expired')
        // A silent peer will not complete the close handshake.
        w.ws.terminate()
      } catch {
        // already closing
      }
      console.warn(`[worker-control] Worker lease expired: ${w.workerId}`)
      this.detachWorkerSocket(w.workerId, w.ws, 'lost contact (lease expired)')
    }
  }

  /**
   * Synthesize failures for every run a refused worker was executing so the
   * orchestrator finalizes them (log, broadcast, publish, cleanup) instead of
   * leaving them "running" forever. Pending assignments reject instead.
   */
  private failRunsOfWorker(
    workerId: string,
    reason: string,
    opts: { systemEvent?: boolean; ws?: WebSocket } = {}
  ): void {
    const systemEvent = opts.systemEvent !== false
    for (const [runId, a] of [...this.runs.entries()]) {
      if (a.workerId !== workerId) continue
      if (opts.ws && a.ws !== opts.ws) continue
      if (a.exitInFlight) continue
      if (a.receivedExit) {
        this.dropReceivedExit(a)
        continue
      }
      const err = new Error(`Worker ${workerId} ${reason}`)
      reporter.captureMessage(err.message, 'warning', {
        tags: { component: 'worker-control', workerId, runId },
      })
      this.clearReconnectTimer(a)
      this.clearExitRedrive(a)
      if (!a.started) {
        a.fail(err)
      } else {
        clearTimeout(a.timeout)
        this.runs.delete(runId)
        if (systemEvent) {
          a.sink.onEvent({
            kind: 'raw',
            stream: 'system',
            text: `[Conduit: worker ${workerId} ${reason} — failing this run.]`,
          })
        }
        this.failSink(a, runId)
      }
    }
  }

  /**
   * Server shutdown. Runs not yet started fail. Started runs are left
   * `running` in the database without touching their sinks: their workers
   * reconnect to the replacement server, which adopts them from the durable
   * cursor (or fails them once the reconnect window lapses).
   */
  stop(): void {
    this.stopped = true
    clearInterval(this.leaseTimer)
    for (const waiter of [...this.waiters.values()]) {
      waiter.reject(new Error('Worker control plane is shutting down'))
    }
    this.waiters.clear()
    this.abortDispatches(new Error('Worker control plane is shutting down'))
    for (const a of [...this.runs.values()]) {
      this.clearReconnectTimer(a)
      this.clearExitRedrive(a)
      if (a.exitInFlight) continue
      if (!a.started) {
        a.fail(new Error('Worker control plane is shutting down'))
      } else {
        clearTimeout(a.timeout)
        this.runs.delete(a.spec.runId)
        console.log(
          `[worker-control] Leaving run ${a.spec.runId} on worker ${a.workerId} for the replacement server`
        )
      }
    }
    // Includes sockets that have not said hello yet.
    for (const ws of this.wss.clients) {
      try {
        ws.close(1001, 'server shutting down')
      } catch {
        // best-effort
      }
    }
    this.workers.clear()
    this.ignoreNextStarted.clear()
    this.finalAcks.clear()
    this.terminalRuns.clear()
    this.cancelledEarly.clear()
  }
}

function rawMessageBytes(data: Buffer | ArrayBuffer | Buffer[] | string): number {
  if (typeof data === 'string') return Buffer.byteLength(data)
  if (Buffer.isBuffer(data)) return data.length
  if (Array.isArray(data)) return data.reduce((n, chunk) => n + chunk.length, 0)
  return data.byteLength
}

let controlPlane: WorkerControlPlane | null = null

/** Process-wide control plane, created lazily so importing modules at startup
 *  doesn't open the endpoint before the upgrade handler is wired. Pass options
 *  on the first call (recoverRun must be installed before worker upgrades). */
export function getWorkerControlPlane(options?: WorkerControlPlaneOptions): WorkerControlPlane {
  if (!controlPlane) controlPlane = new WorkerControlPlane(options)
  return controlPlane
}

/** The singleton if it has already been constructed; never creates one. */
export function peekWorkerControlPlane(): WorkerControlPlane | null {
  return controlPlane
}

/** Best-effort teardown of the process-wide plane (no-op if never created). */
export function stopWorkerControlPlane(): void {
  controlPlane?.stop()
}
