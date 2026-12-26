/**
 * conduit-worker — the standalone execution agent.
 *
 * Connects outbound to the Conduit server's secure WebSocket control plane
 * (/ws/worker) with a Bearer token, advertises which runner CLIs it has, and
 * executes RunSpecs via the same LocalWorkerFactory the server uses for
 * in-process runs. Run events stream back over the socket; the worker sweeps
 * its own workspaces and per-run configs when runs end.
 *
 * Required env:
 *   CONDUIT_SERVER_URL    ws(s)://<conduit-host>/ws/worker
 *   CONDUIT_WORKER_TOKEN  shared secret matching the server's token
 * Optional env:
 *   CONDUIT_WORKER_ID               stable identity (default: <hostname>-<pid>)
 *   CONDUIT_WORKER_ONE_SHOT         true/1/yes — accept one assigned run, then exit
 *                                   (Fargate). Unset/false keeps pooled reconnect.
 *   CONDUIT_WORKER_IDLE_TIMEOUT_MS  one-shot only: exit non-zero if no run:assign
 *                                   arrives within this window from process start
 *                                   (default: 900000 / 15m).
 *
 * Workers are trusted execution environments: RunSpecs carry resolved secrets
 * (API keys, git tokens, MCP OAuth headers), so the channel must be TLS
 * (wss://) outside localhost and the host must be dedicated to Conduit runs.
 */
import { WebSocket } from 'ws'
import * as os from 'os'
import * as fs from 'fs'
import * as path from 'path'
import { execFileSync } from 'child_process'
import type { RunnerType } from '../shared/types'
import type { RunSpec, WorkerEventSink, WorkerExitStatus, WorkerHandle } from '../shared/worker'
import type {
  ServerToWorkerMessage,
  WorkerCapabilities,
  WorkerToServerMessage,
} from '../shared/workerControl'
import {
  resolveWorkerReconnectTimeoutMs,
  WORKER_HEARTBEAT_INTERVAL_MS,
} from '../shared/workerControl'
import { LocalWorkerFactory } from '../server/workers/localWorker'
import { startRunMemoryWatch } from '../server/memoryPressure'
import { deleteMcpConfig } from '../main/utils/mcpConfigFile'
import { deleteClaudeConfig } from '../main/utils/claudeConfig'
import { deleteWorkspace } from '../main/execution/workspace'
import { redactCredentials, removeWorktree } from '../server/gitOps'
import { redactFailureLastLine } from '../server/runFailure'
import { isWorkerOneShot, startOneShotIdleWatchdog } from './oneShot'
import { createEventFlushQueue } from './eventFlush'
import { createReliableDeliveryQueue, type ReliableDeliveryQueue } from './reliableDelivery'
import {
  createReconnectPolicy,
  createRejectedRunLedger,
  expireDeliveryRecovery,
  hasPendingDelivery,
  holdAllSends,
  installUnlessRejected,
  pendingRunIds,
  recordLocalExit,
  rejectAssignedRun,
  replayFromCursor,
  applyDeliveryAck,
  shouldShutdownAfterDelivery,
  shutdownExitCode,
} from './reconnectPolicy'
import { createRedrain } from './redrain'
import { createIdempotentShutdown, sendWsJson } from './wsSend'
import {
  beginPing,
  createWorkerSocketLiveness,
  notePong,
  onPongTimeout,
  WORKER_PONG_TIMEOUT_MS,
} from './liveness'

const SERVER_URL = process.env.CONDUIT_SERVER_URL?.trim()
const TOKEN = process.env.CONDUIT_WORKER_TOKEN?.trim()
const WORKER_ID = process.env.CONDUIT_WORKER_ID?.trim() || `${os.hostname()}-${process.pid}`
/** Bumped when the control-plane protocol changes; reported in worker:hello.
 *  2 = sequenced/resumable delivery (run:ack, run:resume, run:reject). */
const PROTOCOL_VERSION = '2'

if (!SERVER_URL || !TOKEN) {
  console.error(
    '[worker] CONDUIT_SERVER_URL (ws(s)://<host>/ws/worker) and CONDUIT_WORKER_TOKEN are required.'
  )
  process.exit(1)
}

/** Delay before removing a finished run's workspace, so executables it spawned
 *  can exit and release file handles first (mirrors the server's cleanup). */
const WORKSPACE_CLEANUP_DELAY_MS = 30_000

/** Keeps a start error's frame small; git can print a lot before it fails. */
const START_ERROR_MAX_CHARS = 2_000

/** Delay before resending frames whose write failed on a live connection. */
const REDRAIN_DELAY_MS = 1_000

/** Grace for the startup sweep of leftover workspaces from a crashed worker. */
const STALE_WORKSPACE_GRACE_MS = 6 * 60 * 60 * 1000 // 6h

const factory = new LocalWorkerFactory()
const handles = new Map<string, WorkerHandle>()
/** Accepted runs whose CLI is not up yet (cloning, writing configs), with how to
 *  cancel each: there is no handle to cancel until the CLI is spawned. */
const preparing = new Map<string, () => void>()
const deliveryQueues = new Map<string, ReliableDeliveryQueue>()
const memoryWatches = new Map<string, () => void>()
const rejectedRuns = createRejectedRunLedger()
const policy = createReconnectPolicy({
  timeoutMs: resolveWorkerReconnectTimeoutMs(),
  // The window must also expire while connected: a server that never resumes
  // or rejects a reported run would otherwise leave the worker waiting forever.
  onExpired: () => {
    void expireRecovery()
  },
})

let ws: WebSocket | null = null
let heartbeat: NodeJS.Timeout | null = null
let shuttingDown = false
/** Set on the first run:assign. One-shot workers still reconnect until terminal
 *  delivery is acknowledged; they do not exit on a dropped control plane. */
let acceptedAssignment = false

const idleWatchdog = startOneShotIdleWatchdog({
  onTimeout: (timeoutMs) => {
    if (
      shuttingDown ||
      acceptedAssignment ||
      handles.size > 0 ||
      preparing.size > 0 ||
      deliveryQueues.size > 0
    ) {
      return
    }
    console.error(
      `[worker] One-shot worker did not receive an assignment within ${timeoutMs}ms — exiting`
    )
    void shutdown(1)
  },
})

function send(msg: WorkerToServerMessage, timeoutMs?: number): Promise<void> {
  return sendWsJson(ws, msg, timeoutMs)
}

const redrain = createRedrain({
  delayMs: REDRAIN_DELAY_MS,
  socket: () => ws,
  drain: () => {
    for (const delivery of deliveryQueues.values()) void drainOrDefer(delivery)
  },
})

async function sendFrame(frame: WorkerToServerMessage): Promise<void> {
  try {
    await send(frame)
  } catch (err) {
    redrain.schedule()
    throw err
  }
}

/** Sent on an interval as the lease, and at once when a run is accepted so the
 *  server knows its assignment arrived and a long clone is not a dead worker. */
function sendHeartbeat(): Promise<void> {
  return send({
    type: 'worker:heartbeat',
    workerId: WORKER_ID,
    activeRunIds: [...handles.keys()],
    preparingRunIds: [...preparing.keys()],
  })
}

function commandExists(binary: string): boolean {
  try {
    execFileSync(binary, ['--version'], { stdio: 'ignore', timeout: 5000 })
    return true
  } catch {
    return false
  }
}

let capabilities: WorkerCapabilities | null = null

/**
 * Which runner CLIs are on PATH. Not probed again while runs are in flight: the
 * probes block the process, for many seconds on a machine busy cloning, and
 * would hold up the hello that lets the server re-adopt those runs.
 */
function detectCapabilities(): WorkerCapabilities {
  if (capabilities && deliveryQueues.size > 0) return capabilities
  const runners: RunnerType[] = []
  if (commandExists('claude')) runners.push('claude')
  if (commandExists('amp')) runners.push('amp')
  if (commandExists('cursor-agent')) runners.push('cursor')
  capabilities = { runners, version: PROTOCOL_VERSION }
  return capabilities
}

/**
 * Post-run cleanup of everything this worker created for the run — the
 * counterpart of the server's cleanupRun, for worker-local artifacts. MCP and
 * Claude configs carry tokens → removed immediately; the workspace is removed
 * after a short delay.
 */
function cleanupAfterRun(runId: string, handle: WorkerHandle): void {
  deleteMcpConfig(runId)
  deleteClaudeConfig(runId)
  const workspacePath = handle.workspacePath
  if (!workspacePath || (!handle.worktreeClonePath && !handle.ephemeral)) return
  setTimeout(() => {
    void (async () => {
      try {
        if (handle.worktreeClonePath) await removeWorktree(handle.worktreeClonePath, workspacePath)
        else deleteWorkspace(workspacePath)
      } catch (err) {
        console.error(`[worker] Workspace cleanup failed for run ${runId}:`, err)
      }
    })()
  }, WORKSPACE_CLEANUP_DELAY_MS)
}

/** Reap workspaces/configs a previous incarnation of this worker left behind
 *  (crash, kill -9). Runs older than the grace window and not currently active
 *  are safe to delete. */
function sweepStaleArtifacts(): void {
  const cutoff = Date.now() - STALE_WORKSPACE_GRACE_MS
  const activeRunIds = new Set([...handles.keys(), ...preparing.keys()])
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(os.tmpdir(), { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    // conduit-<runId|agentId>-XXXX (workspaces), conduit-mcp-<runId>.json,
    // conduit-claude-<runId> (config dirs)
    const match = entry.name.match(/^conduit-(?:mcp-|claude-)?([0-9a-f-]{36})/)
    if (!match) continue
    if (activeRunIds.has(match[1])) continue
    const full = path.join(os.tmpdir(), entry.name)
    try {
      if (fs.statSync(full).mtimeMs > cutoff) continue
      fs.rmSync(full, { recursive: true, force: true })
      console.log(`[worker] Swept stale artifact: ${entry.name}`)
    } catch {
      // best-effort
    }
  }
}

function maybeExitAfterDelivery(deliveryExpired = false): void {
  if (
    !shouldShutdownAfterDelivery({
      shuttingDown,
      hasPendingDelivery: hasPendingDelivery(deliveryQueues),
      env: process.env,
    })
  ) {
    return
  }
  void shutdown(shutdownExitCode({ deliveryExpired }))
}

async function drainOrDefer(delivery: ReliableDeliveryQueue): Promise<void> {
  try {
    await delivery.drain(sendFrame)
  } catch {
    // Socket write failed: sendFrame scheduled a retry, and run:resume after a
    // reconnect replays whatever is still unwritten.
  }
}

async function execute(spec: RunSpec, assignId?: string): Promise<void> {
  const runId = spec.runId
  console.log(`[worker] Starting run ${runId} (${spec.runner}, workspace: ${spec.workspace.kind})`)

  const delivery = createReliableDeliveryQueue()
  deliveryQueues.set(runId, delivery)

  const events = createEventFlushQueue({
    runId,
    send: sendFrame,
    delivery,
  })

  let ended = false
  let stopMemoryWatch: () => void = () => {}
  const stopWatch = (): void => {
    ended = true
    if (memoryWatches.get(runId) === stopWatch) memoryWatches.delete(runId)
    stopMemoryWatch()
  }

  /** Deliver the run's one terminal frame. A later end (a cancelled clone that
   *  still finishes, a CLI killed after its cancel) has nothing left to report. */
  const end = async (
    status: WorkerExitStatus,
    exitCode: number | null | undefined,
    error?: string
  ): Promise<void> => {
    if (ended) return
    stopWatch()
    if (deliveryQueues.get(runId) !== delivery) return
    const handle = handles.get(runId)
    handles.delete(runId)
    await recordLocalExit(events, delivery, { type: 'run:exit', runId, status, exitCode, error })
    await drainOrDefer(delivery)
    console.log(`[worker] Run ${runId} exited: ${status} (code ${exitCode ?? 'n/a'})`)
    if (handle) cleanupAfterRun(runId, handle)
    maybeExitAfterDelivery()
  }

  const sink: WorkerEventSink = {
    onEvent: (ev) => {
      if (!ended) events.push(ev)
    },
    onError: (err) => {
      sink.onEvent({ kind: 'raw', stream: 'system', text: `\n[Error: ${err.message}]\n` })
    },
    onExit: (status, exitCode) => {
      void end(status, exitCode)
    },
  }

  stopMemoryWatch = startRunMemoryWatch((text) => {
    sink.onEvent({ kind: 'raw', stream: 'system', text })
  })
  memoryWatches.get(runId)?.()
  memoryWatches.set(runId, stopWatch)

  // A clone cannot be interrupted, so a cancel reports the run as stopped right
  // away and whatever the clone leads to is discarded below.
  let cancelled = false
  preparing.set(runId, () => {
    cancelled = true
    preparing.delete(runId)
    void end('stopped', null)
  })
  void sendHeartbeat().catch(() => {
    // The interval heartbeat repeats this; the reconnect hello does if the socket is gone.
  })

  try {
    const handle = await factory.startRun(spec, sink)
    if (cancelled || shuttingDown) {
      stopWatch()
      await handle.cancel()
      cleanupAfterRun(runId, handle)
      return
    }
    preparing.delete(runId)
    // A run:reject can land while the CLI was still being spawned; installing
    // through the ledger cancels such a handle instead of leaking the process.
    const installed = await installUnlessRejected(
      rejectedRuns,
      runId,
      handle,
      handles,
      memoryWatches
    )
    if (!installed) {
      stopWatch()
      deliveryQueues.delete(runId)
      cleanupAfterRun(runId, handle)
      maybeExitAfterDelivery(true)
      return
    }
    delivery.enqueue({ type: 'run:started', runId, workspacePath: handle.workspacePath, assignId })
    await drainOrDefer(delivery)
  } catch (err) {
    // Prep failed (clone, config write, spawn args) — the factory rolled back
    // its partial work; tell the server so the run is marked failed.
    const reason = err instanceof Error ? err.message : String(err)
    const redacted = redactFailureLastLine(redactCredentials(reason)).slice(0, START_ERROR_MAX_CHARS)
    console.error(`[worker] Failed to start run ${runId}: ${redacted}`)
    if (cancelled) {
      stopWatch()
      return
    }
    preparing.delete(runId)
    await end('failed', null, redacted)
  }
}

function applyAck(runId: string, sequence: number): void {
  const delivery = deliveryQueues.get(runId)
  if (!delivery) return
  const kind = applyDeliveryAck(delivery, sequence)
  if (kind === 'terminal') {
    policy.noteHandled(runId)
    deliveryQueues.delete(runId)
    maybeExitAfterDelivery()
  }
}

function applyResume(runId: string, sequence: number): void {
  const delivery = deliveryQueues.get(runId)
  if (!delivery) return
  void replayFromCursor(delivery, sequence, sendFrame)
    .then((accepted) => {
      // Only an accepted cursor means the server adopted this run's delivery,
      // so only then may the outage deadline stop counting.
      if (accepted) policy.noteHandled(runId)
    })
    .catch(() => {
      // Disconnect during replay; the next resume retries from the durable cursor.
    })
}

async function applyReject(runId: string, reason: string): Promise<void> {
  console.warn(`[worker] run:reject ${runId}: ${reason}`)
  rejectedRuns.reject(runId)
  preparing.delete(runId)
  const result = await rejectAssignedRun({ runId, handles, deliveryQueues, memoryWatches })
  if (result.handle) {
    rejectedRuns.clear(runId)
    cleanupAfterRun(runId, result.handle)
  }
  policy.noteHandled(runId)
  // A rejected run never delivered: a one-shot worker must exit visibly
  // non-zero so the orchestrator does not read it as a clean run.
  maybeExitAfterDelivery(true)
}

async function expireRecovery(): Promise<void> {
  shuttingDown = true
  idleWatchdog.cancel()
  policy.cancel()
  const pending = pendingRunIds(handles.keys(), deliveryQueues)
  console.error(
    `[worker] Delivery recovery expired — giving up on run(s): ${pending.join(', ') || '(none)'}`
  )
  const result = await expireDeliveryRecovery({
    handles,
    pendingRunIds: pending,
    memoryWatches,
  })
  handles.clear()
  try {
    ws?.close(1001, 'delivery recovery expired')
  } catch {
    // best-effort
  }
  await shutdown(result.exitCode)
}

function terminateSocket(sock: WebSocket): void {
  try {
    sock.terminate()
  } catch {
    try {
      sock.close()
    } catch {
      // already closed
    }
  }
}

function connect(): void {
  if (shuttingDown) return
  const sock = new WebSocket(SERVER_URL!, {
    headers: { Authorization: `Bearer ${TOKEN}` },
  })
  ws = sock
  const liveness = createWorkerSocketLiveness()
  let pongTimer: NodeJS.Timeout | null = null

  const clearPongTimer = (): void => {
    if (pongTimer) clearTimeout(pongTimer)
    pongTimer = null
  }

  const dropDeadSocket = (why: string): void => {
    console.warn(`[worker] ${why} — reconnecting`)
    clearPongTimer()
    terminateSocket(sock)
  }

  sock.on('pong', () => {
    notePong(liveness)
    clearPongTimer()
  })

  sock.on('open', () => {
    policy.noteOpen()
    const caps = detectCapabilities()
    const activeRunIds = [...handles.keys()]
    const pending = pendingRunIds(activeRunIds, deliveryQueues)
    console.log(`[worker] Connected to ${SERVER_URL} as ${WORKER_ID} (runners: ${caps.runners.join(', ') || 'none'})`)
    void send({
      type: 'worker:hello',
      workerId: WORKER_ID,
      capabilities: caps,
      activeRunIds,
      pendingRunIds: pending,
      preparingRunIds: [...preparing.keys()],
    }).catch((err) => {
      console.error('[worker] hello failed:', err)
      dropDeadSocket('Hello failed')
    })
    if (pending.length === 0) policy.resetBackoff()
    heartbeat = setInterval(() => {
      if (beginPing(liveness) === 'dead') {
        dropDeadSocket('Control-plane ping unanswered')
        return
      }
      try {
        sock.ping()
      } catch {
        dropDeadSocket('Control-plane ping failed')
        return
      }
      clearPongTimer()
      pongTimer = setTimeout(() => {
        if (onPongTimeout(liveness) === 'dead') dropDeadSocket('Control-plane pong timed out')
      }, WORKER_PONG_TIMEOUT_MS)
      void sendHeartbeat().catch(() => {
        // A send timeout means the socket is not delivering. Swallowing it
        // left the worker silent until the server lease failed the run.
        dropDeadSocket('Heartbeat failed')
      })
    }, WORKER_HEARTBEAT_INTERVAL_MS)
  })

  sock.on('message', (data) => {
    let msg: ServerToWorkerMessage
    try {
      msg = JSON.parse(data.toString()) as ServerToWorkerMessage
    } catch {
      return
    }
    if (msg.type === 'run:assign') {
      if (isWorkerOneShot() && acceptedAssignment) {
        console.warn(
          `[worker] Ignoring additional run:assign ${msg.spec.runId} — one-shot already assigned`
        )
        return
      }
      acceptedAssignment = true
      idleWatchdog.noteAssigned()
      if (typeof msg.reconnectTimeoutMs === 'number') {
        policy.setTimeoutMs(msg.reconnectTimeoutMs)
      }
      void execute(msg.spec, msg.assignId)
    } else if (msg.type === 'run:cancel') {
      console.log(`[worker] Cancel requested for run ${msg.runId}`)
      const cancelPreparation = preparing.get(msg.runId)
      if (cancelPreparation) cancelPreparation()
      else void handles.get(msg.runId)?.cancel()
    } else if (msg.type === 'run:credentials') {
      handles.get(msg.runId)?.updateRepoToken?.(msg.repoToken).catch((err) => {
        console.error(`[worker] Failed to refresh credentials for run ${msg.runId}:`, err)
      })
    } else if (msg.type === 'run:mcpAuth') {
      handles.get(msg.runId)?.updateMcpAuth?.(msg.auth).catch((err) => {
        console.error(`[worker] Failed to refresh MCP credentials for run ${msg.runId}:`, err)
      })
    } else if (msg.type === 'run:ack') {
      applyAck(msg.runId, msg.sequence)
    } else if (msg.type === 'run:resume') {
      applyResume(msg.runId, msg.sequence)
    } else if (msg.type === 'run:reject') {
      void applyReject(msg.runId, msg.reason)
    }
  })

  sock.on('close', (code, reason) => {
    if (heartbeat) clearInterval(heartbeat)
    heartbeat = null
    clearPongTimer()
    if (ws === sock) ws = null
    if (shuttingDown) return
    const recovering = handles.size > 0 || deliveryQueues.size > 0
    if (recovering) {
      holdAllSends(deliveryQueues)
      policy.noteDisconnect(pendingRunIds(handles.keys(), deliveryQueues))
    }
    console.warn(`[worker] Disconnected (${code} ${reason}) — reconnecting`)
    policy.scheduleReconnect(connect, () => {
      void expireRecovery()
    })
  })

  sock.on('error', (err) => {
    console.error('[worker] WebSocket error:', err.message)
  })
}

const shutdown = createIdempotentShutdown(async (exitCode) => {
  shuttingDown = true
  idleWatchdog.cancel()
  policy.cancel()
  for (const stop of [...memoryWatches.values()]) stop()
  memoryWatches.clear()
  if (heartbeat) clearInterval(heartbeat)
  heartbeat = null
  console.log(`[worker] Shutting down — cancelling ${handles.size} active run(s)`)
  await factory.shutdown()
  handles.clear()
  try {
    if (ws?.readyState === WebSocket.OPEN) ws.close(1001, 'worker shutting down')
    else ws?.terminate()
  } catch {
    // best-effort
  }
  // Give the close frame a moment to flush before exiting.
  await new Promise<void>((resolve) => setTimeout(resolve, 500))
  process.exit(exitCode)
})

// Node exits on an unhandled rejection by default, which would throw away an
// hour-long run over one stray promise.
process.on('unhandledRejection', (reason) => {
  console.error('[worker] Unhandled rejection:', reason)
})

process.on('SIGINT', () => void shutdown())
process.on('SIGTERM', () => void shutdown())

sweepStaleArtifacts()
connect()
