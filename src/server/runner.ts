import * as fs from 'fs'
import * as path from 'path'
import type { AgentConfig, ExecutionRun, RunEvent, RunEventInit, RunUsage, TriggerContext, RunnerType, Repository } from '../shared/types'
import type { RunSpec, WorkspaceSpec, WorkerEventSink, WorkerHandle } from '../shared/worker'
import { summarizeEvent } from '../shared/runEvents'
import { formatRunMetering, mergeRunUsage } from '../shared/usage'
import {
  createRun,
  getRun,
  updateRun,
  updateRunIfRunning,
  getRunningRunForAgent,
  saveRunCredentialSources,
} from '../main/db/queries/runs'
import { getAgent } from '../main/db/queries/agents'
import { getRepository } from '../main/db/queries/repositories'
import { resolveRunnerCredential } from '../main/db/queries/agentCredentials'
import { getRunnerTimeout } from '../main/db/queries/runnerSettings'
import { resolveBgTaskTimeoutSeconds, bgTaskTimeoutEnvEntry } from './runnerTimeout'
import { resolveMemoryCapMb } from './runnerMemory'
import { deleteWorkspace } from '../main/execution/workspace'
import {
  buildRunMcpConfig,
  deleteMcpConfig,
  resolveRunMcpAuth,
  RUN_MCP_REFRESH_INTERVAL_MS,
  type RunMcpOAuthServer,
} from '../main/utils/mcp'
import { deleteClaudeConfig } from '../main/utils/claudeConfig'
import { DEV_USER_ID } from './auth/config'
import { LOGS_DIR } from '../main/utils/paths'
import { removeWorktree } from './gitOps'
import { buildRunFailureReport, failedStartLastLine, isDerivedWorkerControlFailure } from './runFailure'
import { planTransientRetry, type RunRetryPlan } from './runRetry'
import { isTransientGithubError, resolvePushCredential } from './githubApp'
import { repoCliEnvEntries, resolveRepoAuthSafe } from './repoAuth'
import { publishRunResult } from './publisher'
import { buildTriggeredPrompt } from './triggers/promptBuilder'
import { createRunEventHandlers } from './runEventSink'
import { resolveRunLogMaxBytes } from './runDeliveryLog'
import { reporter } from './observability'
import { AgentBusyError, reportAgentBusy, type RunOwner } from './agentBusy'
import { isRetryableStartFailure } from './runStartFailure'
import { getWorkerFactory } from './workers'
import { peekWorkerControlPlane } from './workerControl'

/**
 * Run orchestrator. Owns everything about a run EXCEPT execution: DB records,
 * log persistence, browser broadcasts, credential resolution, publishing, and
 * post-run cleanup. Execution (workspace materialization, process spawn,
 * event streaming, cancellation) is delegated to the configured WorkerFactory
 * (see src/server/workers/) via a fully-resolved, serializable RunSpec — so
 * the agent can run in-process (local), in a conduit-worker process (remote),
 * or on EKS/Fargate without this file changing.
 */

/** Function signature for broadcasting events to all connected WebSocket clients */
export type BroadcastFn = (channel: string, payload: unknown) => void

/** Environment variable each runner reads its API key/token from. */
const RUNNER_ENV_VAR: Record<string, string> = {
  claude: 'ANTHROPIC_API_KEY',
  amp: 'AMP_API_KEY',
  cursor: 'CURSOR_API_KEY',
}

/**
 * Build the RunSpec env overlay for a run: the agent's explicit envVars, then
 * the runner API key (the acting user's Settings key, or any user's most
 * recently saved key for that CLI), the resolved background-task timeout
 * injected as the runner's wait-ceiling env var, and the resolved repo
 * credential exposed as GH_TOKEN for the `gh` CLI. An explicit per-agent
 * envVar always wins over every injected value. The worker applies this
 * overlay on top of its own process env at spawn time.
 */
async function buildRunnerEnvOverlay(
  agent: { runner: string; envVars?: Record<string, string>; ownerId?: string; bgTaskTimeoutSeconds?: number },
  startedBy?: string,
  repoCli?: { authMethod: Repository['authMethod']; url: string; token?: string }
): Promise<Record<string, string>> {
  const env: Record<string, string> = { ...(agent.envVars ?? {}) }
  const ownerId = startedBy || agent.ownerId || DEV_USER_ID

  // Expose the repo's git credential to the host's CLI (GH_TOKEN for `gh`,
  // GITLAB_TOKEN/GITLAB_HOST for `glab`) so it authenticates as the same
  // identity `git push` uses. Only set when a token resolved; ssh/sshkey/none
  // and repo-less runs leave the CLIs unauthenticated.
  if (repoCli) Object.assign(env, repoCliEnvEntries(repoCli.authMethod, repoCli.url, repoCli.token, agent.envVars))

  const envVar = RUNNER_ENV_VAR[agent.runner]
  if (envVar && !(agent.envVars && envVar in agent.envVars)) {
    try {
      const cred = await resolveRunnerCredential(ownerId, agent.runner as 'claude' | 'amp' | 'cursor')
      if (cred) env[envVar] = cred
    } catch (err) {
      console.error(`[server/runner] Failed to load ${agent.runner} credential for ${ownerId}:`, err)
    }
  }

  // Background-task timeout: agent override → user's per-provider Settings value
  // → 0 (run indefinitely). Injected as the runner's wait-ceiling env var.
  try {
    const userSeconds = await getRunnerTimeout(ownerId, agent.runner as RunnerType)
    const effective = resolveBgTaskTimeoutSeconds(agent.bgTaskTimeoutSeconds, userSeconds)
    Object.assign(env, bgTaskTimeoutEnvEntry(agent.runner, effective, agent.envVars))
  } catch (err) {
    console.error(`[server/runner] Failed to resolve bg-task timeout for ${ownerId}:`, err)
  }

  return env
}

interface ActiveRun {
  handle: WorkerHandle
  /** Rejects when the terminal status could not be persisted — the run stays
   *  retryable and the caller must not treat it as finalized. */
  finalize: (status: 'completed' | 'failed' | 'stopped', exitCode?: number | null) => Promise<void>
  /** The run's workspace dir (git worktree or ephemeral tmp dir). Used by the
   *  data-dir sweeper to avoid deleting a running run's workspace. */
  workspacePath: string
  /** The agent this run belongs to — used to enforce one live run per agent. */
  agentId: string
  startedAt: number
}

// Active runs keyed by runId
const activeProcesses = new Map<string, ActiveRun>()

interface StartingRun {
  agentId: string
  startedAt: number
  broadcast: BroadcastFn
  /** Set when a user requested stop while the worker was still starting. */
  stoppedAt?: number
  /** True once stopRun persisted the `stopped` status for this starting run. */
  stoppedInDb?: boolean
}

/**
 * Longest a starting run that was stopped may keep blocking its agent while
 * its worker/start settles. Prevents overlapping starts during normal teardown
 * without letting a wedged factory lock out the agent indefinitely.
 */
export const STOPPED_START_BLOCK_MS = 60_000

/**
 * Runs accepted by `startRunServer` whose worker has not attached yet.
 * `stopRun` consults this for runs that are not in `activeProcesses` yet, and
 * `assertAgentIdle` keeps blocking the agent until the start settles (bounded
 * once stopped).
 */
const startingRuns = new Map<string, StartingRun>()

/** Runs stopped while their worker was still attaching; cancelled once it attaches. */
const stopRequestedWhileStarting = new Set<string>()

/** Runs from the previous server process whose remote worker may still reconnect.
 *  Set by runRecovery, which imports this module. */
let isRunReconnecting: (runId: string) => boolean = () => false
export function setReconnectingRunLookup(lookup: (runId: string) => boolean): void {
  isRunReconnecting = lookup
}

function runOwner(runId: string): RunOwner {
  if (activeProcesses.has(runId)) return 'executing'
  if (startingRuns.has(runId)) return 'starting'
  if (isRunReconnecting(runId)) return 'reconnecting'
  return 'none'
}

/** Agents with a start in flight that has no run record yet, mapped to when it began. */
const claimedAgents = new Map<string, number>()

/**
 * Reserve an agent for one start. Loading the repo and minting its token take
 * seconds between checking for a running run and recording the new one, long
 * enough for a second trigger to pass the same check. Claiming before the first
 * await closes that gap; once the run record exists it does the blocking.
 */
function claimAgent(agentId: string, agentName: string): () => void {
  const claimedAt = claimedAgents.get(agentId)
  if (claimedAt !== undefined) {
    throw new AgentBusyError(agentName, { startedAt: claimedAt, owner: 'starting' })
  }
  claimedAgents.set(agentId, Date.now())
  let released = false
  return () => {
    if (released) return
    released = true
    claimedAgents.delete(agentId)
  }
}

/**
 * One streaming run per agent at a time: a second concurrent run would double
 * the (multi-GB) worktree footprint and race the same workspace. Checked against
 * this process and the database, which also covers runs awaiting recovery.
 */
async function assertAgentIdle(agentId: string, agentName: string): Promise<void> {
  for (const [runId, active] of activeProcesses) {
    if (active.agentId !== agentId) continue
    throw new AgentBusyError(agentName, { runId, startedAt: active.startedAt, owner: 'executing' })
  }
  for (const [runId, starting] of startingRuns) {
    if (starting.agentId !== agentId) continue
    if (starting.stoppedAt !== undefined && Date.now() - starting.stoppedAt >= STOPPED_START_BLOCK_MS) {
      continue
    }
    throw new AgentBusyError(agentName, { runId, startedAt: starting.startedAt, owner: 'starting' })
  }
  let running = await getRunningRunForAgent(agentId)
  // The run may have finished between the read and the ownership check, which
  // would make a healthy run look abandoned.
  if (running && runOwner(running.id) === 'none') running = await getRunningRunForAgent(agentId)
  if (!running) return
  throw new AgentBusyError(agentName, {
    runId: running.id,
    startedAt: running.startedAt,
    owner: runOwner(running.id),
  })
}

/** Workspace dirs of runs currently executing on this pod. The data-dir sweeper
 *  treats these as protected — never sweeps a live run's worktree/workspace. */
export function getActiveWorkspacePaths(): Set<string> {
  return new Set(
    [...activeProcesses.values()].map((r) => r.workspacePath).filter((p): p is string => !!p)
  )
}

/** RunIds currently executing on this pod (used to protect per-run tmp files
 *  like MCP config, whose names embed the runId). */
export function getActiveRunIds(): Set<string> {
  return new Set(activeProcesses.keys())
}

// Hook invoked after each run reaches a terminal state and has been removed from
// the active set. The server wires this to the data-dir sweeper so disk is
// reclaimed promptly after every job finishes. Declared here (rather than
// importing the sweeper) to avoid a runner ↔ dataDirSweeper circular import.
let runFinalizedHook: (() => void) | null = null
export function setRunFinalizedHook(cb: (() => void) | null): void {
  runFinalizedHook = cb
}
export function notifyRunFinalized(): void {
  try {
    runFinalizedHook?.()
  } catch (err) {
    console.error('[server/runner] run-finalized hook threw:', err)
  }
}

type RunStarter = (
  agentId: string,
  broadcast: BroadcastFn,
  triggerContext?: TriggerContext,
  startedBy?: string
) => Promise<ExecutionRun>

let retryStarter: RunStarter | null = null
/** Replace how a retry is started (tests). Pass `null` to restore the default. */
export function setRunRetryStarterForTests(fn: RunStarter | null): void {
  retryStarter = fn
}

/** Deliver a finished run to its agent's publish targets and log each outcome. */
const inFlightPublishes = new Set<Promise<void>>()

/** Runs still in startup (prepare / worker attach) so shutdown can drain their failure notices. */
const pendingStarts = new Set<Promise<void>>()

/** Terminal status writes under way; each is followed by its run's notice. */
const inFlightFinalizes = new Set<Promise<void>>()

/**
 * Wait for unstarted runs (such as those failed by stopWorkerControlPlane), runs
 * whose final status is being saved, and any in-flight publish notices to finish
 * reporting before flushing observability.
 */
export async function drainRunNotices(): Promise<void> {
  while (pendingStarts.size > 0 || inFlightFinalizes.size > 0 || inFlightPublishes.size > 0) {
    await Promise.allSettled([...pendingStarts, ...inFlightFinalizes, ...inFlightPublishes])
  }
}

function publishRunOutcome(run: ExecutionRun, runner?: RunnerType): Promise<void> {
  const tags = { component: 'runner', op: 'publishRunResult', runId: run.id, ...(runner ? { runner } : {}) }
  const promise = (async () => {
    try {
      const outcomes = (await publishRunResult(run.agentId, run)) ?? []
      for (const outcome of outcomes) {
        if (outcome.ok) {
          appendRunLog(run.id, `Published to ${outcome.targetName}`, run.logPath)
          continue
        }
        appendRunLog(run.id, `⚠️  Publish to ${outcome.targetName} failed: ${outcome.error}`, run.logPath)
        reporter.captureException(new Error(`Publish to ${outcome.targetName} failed: ${outcome.error}`), { tags })
      }
    } catch (err) {
      console.error(`[server/runner] Publish failed for run ${run.id}:`, err)
      reporter.captureException(err instanceof Error ? err : new Error(String(err)), { tags })
    }
  })()
  inFlightPublishes.add(promise)
  void promise.finally(() => inFlightPublishes.delete(promise))
  return promise
}

/**
 * Fail a run left over from a previous server process, which has no
 * orchestration here to finalize it. Resolves false when the run had already
 * ended. The notice is sent in the background so that a slow target cannot
 * hold up startup.
 */
export async function failOrphanedRun(run: ExecutionRun, reason: string, broadcast: BroadcastFn): Promise<boolean> {
  const endedAt = Date.now()
  const durationMs = endedAt - run.startedAt
  const failed = await updateRunIfRunning(run.id, {
    status: 'failed',
    endedAt,
    durationMs,
    lastLine: reason.slice(0, 500),
  })
  if (!failed) return false
  appendRunLog(run.id, reason, run.logPath)
  broadcast('run:statusChange', { runId: run.id, status: 'failed', endedAt, durationMs })
  notifyRunFinalized()
  void publishRunOutcome({ ...failed, logPath: run.logPath })
  return true
}

/** Retries waiting out their backoff; calling one gives it up. */
const pendingRetries = new Set<() => Promise<void>>()
let retriesStopped = false

/**
 * Give up the retries this process will not live to make, announcing the
 * failures they were holding back. Failures from here on are announced directly.
 */
export async function stopRunRetries(): Promise<void> {
  retriesStopped = true
  await Promise.all([...pendingRetries].map((giveUp) => giveUp()))
}

/**
 * Start a failed run again after its backoff. The failure was not announced, on
 * the promise that the retry's outcome would be, so a retry that cannot start
 * announces it after all. The timer is unref'd so it never holds the process
 * open; a crash during the backoff leaves only the failure on record.
 */
function scheduleRunRetry(run: ExecutionRun, plan: RunRetryPlan, broadcast: BroadcastFn, runner: RunnerType): void {
  const base = run.triggerContext!
  const start: RunStarter =
    retryStarter ??
    ((agentId, send, context, startedBy) => startRunServer(agentId, send, context, startedBy, { awaitWorker: false }))
  const giveUp = async (): Promise<void> => {
    clearTimeout(timer)
    pendingRetries.delete(giveUp)
    appendRunLog(run.id, '⚠ Retry cancelled: the Conduit server is shutting down.', run.logPath)
    await publishRunOutcome(run, runner)
  }
  const timer = setTimeout(() => {
    pendingRetries.delete(giveUp)
    void (async () => {
      try {
        const retried = await start(run.agentId, broadcast, { ...base, retry: plan.retry }, run.startedBy)
        appendRunLog(run.id, `Retry started as run ${retried.id}.`, run.logPath)
        broadcast('trigger:fired', {
          triggerId: base.triggerId,
          agentId: run.agentId,
          runId: retried.id,
          triggerType: base.triggerType,
        })
      } catch (err) {
        const e = err instanceof Error ? err : new Error(String(err))
        appendRunLog(run.id, `⚠ Retry could not start: ${e.message}`, run.logPath)
        const tags = { component: 'runner', op: 'retryRun', runId: run.id, agentId: run.agentId }
        if (e instanceof AgentBusyError) reportAgentBusy(e, tags)
        else reporter.captureException(e, { tags })
        await publishRunOutcome(run, runner)
      }
    })()
  }, plan.delayMs)
  timer.unref?.()
  pendingRetries.add(giveUp)
}

/** First wait before saving a terminal status again; doubles up to the maximum. */
const FINALIZE_RETRY_INITIAL_MS = 5_000
const FINALIZE_RETRY_MAX_MS = 60_000

/** Delay before removing a run's workspace, so executables it spawned can exit
 *  and release file handles before we delete the directory. */
const WORKSPACE_CLEANUP_DELAY_MS = 30_000

/** Per-run cap on the on-disk log file (`logs/<runId>.jsonl`). A runaway run —
 *  e.g. one looping and spewing output — could otherwise write gigabytes that the
 *  data-dir sweeper never reclaims (run logs are history, not swept until they
 *  age out). Past the cap we stop persisting to disk (writing one truncation
 *  marker); live streaming to the UI and stdout log-forwarding continue. `0`
 *  disables the cap. The control plane's durable delivery log honors the same
 *  cap for sequenced remote frames (see runDeliveryLog.ts). */
const RUN_LOG_MAX_BYTES = resolveRunLogMaxBytes()

/** Append a system event to a run's log file (used after the log stream is
 *  closed, e.g. by the delayed cleanup). Also emits to stdout for log forwarding. */
export function appendRunLog(runId: string, text: string, logFilePath?: string): void {
  const event: RunEvent = { t: Date.now(), kind: 'raw', stream: 'system', text }
  const target = logFilePath ?? path.join(LOGS_DIR, `${runId}.jsonl`)
  try {
    fs.appendFileSync(target, JSON.stringify(event) + '\n')
  } catch (err) {
    console.error(`[runner] Failed to append cleanup log for run ${runId}: ${err}`)
  }
  process.stdout.write(JSON.stringify({ runId, ...event }) + '\n')
}

/**
 * Cleanup helper for a finished run. Removes the run's MCP config immediately
 * (it carries a token), then — after a short delay so spawned executables can
 * exit — removes the run's workspace (git worktree or ephemeral dir) and logs
 * the outcome to the run's log. A fixed `workingDir` is never deleted.
 */
function cleanupRun(
  runId: string,
  workspacePath: string | undefined,
  ephemeral: boolean,
  worktreeClonePath?: string
): void {
  deleteMcpConfig(runId)
  deleteClaudeConfig(runId)
  const removable = !!workspacePath && (!!worktreeClonePath || ephemeral)
  if (!removable) return

  setTimeout(() => {
    void (async () => {
      try {
        if (worktreeClonePath) {
          await removeWorktree(worktreeClonePath, workspacePath!)
        } else {
          deleteWorkspace(workspacePath!)
        }
      } catch (err) {
        console.error(`[runner] Workspace cleanup error for run ${runId}: ${err}`)
      }
      // removeWorktree/deleteWorkspace swallow errors internally, so verify by
      // checking the directory is actually gone.
      if (fs.existsSync(workspacePath!)) {
        appendRunLog(runId, `⚠ Failed to clean up run workspace — ${workspacePath} still present.`)
      } else {
        appendRunLog(runId, `✓ Cleaned up run workspace (${workspacePath}).`)
      }
    })()
  }, WORKSPACE_CLEANUP_DELAY_MS)
}

export interface RunOrchestration {
  sink: WorkerEventSink
  emitSystemMessage: (text: string) => void
  register: (handle: WorkerHandle) => void
  finalize: ActiveRun['finalize']
  /** Fail a run whose CLI never started. Never rejects: a status that cannot be
   *  saved is retried in the background. */
  failStart: (reason: string, opts: { retryable: boolean }) => Promise<void>
  abort: () => void
  /** Run `cb` once the run leaves the active set (terminal state or abort). */
  onFinalized: (cb: () => void) => void
}

/**
 * Shared log/broadcast/finalize pipeline for new runs and recovered remote runs.
 * Opens `run.logPath` in append mode and seeds `lastLine` from the run record.
 */
export function createRunOrchestration(opts: {
  run: ExecutionRun
  broadcast: BroadcastFn
  runner: RunnerType
}): RunOrchestration {
  const { run, broadcast, runner } = opts
  const runId = run.id
  const agentId = run.agentId
  const logStream = fs.createWriteStream(run.logPath, { flags: 'a', encoding: 'utf8' })
  // A stream error without a listener is an uncaught exception, so a full disk
  // would take the server and every other run down with this log.
  logStream.on('error', (err) => {
    console.error(`[server/runner] Could not write the log of run ${runId}:`, err)
  })

  let logBytesWritten = 0
  try {
    logBytesWritten = fs.statSync(run.logPath).size
  } catch {
    logBytesWritten = 0
  }
  let logCapped = RUN_LOG_MAX_BYTES > 0 && logBytesWritten >= RUN_LOG_MAX_BYTES
  let lastLine = run.lastLine ?? ''
  // One entry per result event. Merged on each arrival so a restart between
  // the result and the exit still has every session seen so far, and so the
  // last event cannot replace the earlier ones.
  const usageReports: RunUsage[] = run.usage ? [run.usage] : []
  let usage: RunUsage | undefined = mergeRunUsage(usageReports)

  const eventBuffer: RunEvent[] = []
  let flushScheduled = false
  function scheduleFlush(): void {
    if (flushScheduled) return
    flushScheduled = true
    setImmediate(() => {
      flushScheduled = false
      if (eventBuffer.length > 0) {
        const events = eventBuffer.splice(0)
        broadcast('run:events', { runId, events })
      }
    })
  }

  /** Append to the run's own jsonl, honoring the per-run byte cap. */
  function persistRunEvent(event: RunEvent): void {
    if (logCapped || logStream.writableEnded || logStream.destroyed) return
    const line = JSON.stringify(event)
    logStream.write(line + '\n')
    if (RUN_LOG_MAX_BYTES <= 0) return
    logBytesWritten += Buffer.byteLength(line) + 1
    if (logBytesWritten < RUN_LOG_MAX_BYTES) return
    logCapped = true
    logStream.write(
      JSON.stringify({
        t: Date.now(),
        kind: 'raw',
        stream: 'system',
        text: `[Conduit: run log truncated on disk — exceeded ${RUN_LOG_MAX_BYTES}-byte cap. Live output continues.]`,
      }) + '\n'
    )
  }

  /** Emit to the process log for external shipping. Runs for durable remote
   *  frames too — those skip `persistRunEvent`, not stdout forwarding. */
  function forwardRunEvent(event: RunEvent): void {
    process.stdout.write(JSON.stringify({ runId, agentId, ...event }) + '\n')
  }

  const eventHandlers = createRunEventHandlers({
    persist: persistRunEvent,
    forward: forwardRunEvent,
    live: (event) => {
      if (event.kind === 'result' && event.usage) {
        usageReports.push(event.usage)
        usage = mergeRunUsage(usageReports)
        // Persist as soon as the CLI reports it, so a server restart between the
        // result event and the exit frame does not lose the run's metering.
        void (async () => {
          try {
            await updateRun(runId, { usage })
          } catch (err) {
            console.error(`[server/runner] Failed to persist usage for run ${runId}:`, err)
          }
        })()
      }
      const summary = summarizeEvent(event)
      if (summary) lastLine = summary.slice(0, 500)
      eventBuffer.push(event)
      scheduleFlush()
    },
  })

  interface PendingOutcome {
    status: 'completed' | 'failed' | 'stopped'
    exitCode: number | null | undefined
    startFailure?: { retryable: boolean }
    endedAt: number
    lastLine: string | undefined
    usage: RunUsage | undefined
  }
  let durable = false
  let aborted = false
  let outcome: PendingOutcome | undefined
  let finalizeInFlight: Promise<void> | null = null
  /** The run has left this process: its terminal status is saved, or it was aborted. */
  let closed = false
  let workerProducedOutput = false
  let finalizeRetryTimer: NodeJS.Timeout | undefined
  let finalizeRetryDelayMs = FINALIZE_RETRY_INITIAL_MS
  const finalizers: Array<() => void> = []
  const close = (): void => {
    closed = true
    clearTimeout(finalizeRetryTimer)
    finalizeRetryTimer = undefined
    for (const cb of finalizers.splice(0)) cb()
  }
  let workspacePath: string | undefined = run.workspacePath
  let isEphemeral = false
  let worktreeClonePath: string | undefined = undefined

  /**
   * Terminal handling, ordered around the one durable step.
   *
   * The status write comes first and is the commit point. Concurrent callers
   * share the in-flight attempt so none of them sees success before the write
   * commits, and the first received terminal result (including a user stop that
   * arrived first) is locked across retries so a later synthesized failure
   * cannot replace it. Cleanup, the log-stream close, and the finalized hook
   * only run once the status is durable. A publish failure after that point is
   * reported but not rethrown — terminal state must not be applied twice.
   *
   * Only a sequenced exit is replayed by its sender. A lost lease, a failed
   * start, or a local exit is reported once, so an unsaved status is also
   * retried here; otherwise the run would block its agent until a restart.
   */
  function finalizeRun(
    status: 'completed' | 'failed' | 'stopped',
    exitCode: number | null | undefined,
    startFailure?: { retryable: boolean }
  ): Promise<void> {
    if (finalizeInFlight) return finalizeInFlight
    if (durable || aborted) return Promise.resolve()

    outcome ??= {
      status,
      exitCode,
      startFailure,
      endedAt: Date.now(),
      lastLine: lastLine || undefined,
      usage,
    }
    clearTimeout(finalizeRetryTimer)
    finalizeRetryTimer = undefined

    const target = outcome
    const durationMs = target.endedAt - run.startedAt

    const attempt = (async () => {
      let finalRun: ExecutionRun | null
      try {
        finalRun = await updateRunIfRunning(runId, {
          status: target.status,
          endedAt: target.endedAt,
          durationMs,
          exitCode: target.exitCode ?? undefined,
          lastLine: target.lastLine,
          usage: target.usage,
        })
      } catch (err) {
        finalizeInFlight = null
        finalizeRetryTimer = setTimeout(() => {
          finalizeRun(target.status, target.exitCode, target.startFailure).catch(() => {})
        }, finalizeRetryDelayMs)
        finalizeRetryTimer.unref?.()
        finalizeRetryDelayMs = Math.min(finalizeRetryDelayMs * 2, FINALIZE_RETRY_MAX_MS)
        console.error(`[server/runner] Terminal update failed for run ${runId}:`, err)
        reporter.captureException(err instanceof Error ? err : new Error(String(err)), {
          tags: { component: 'runner', op: 'finalizeRun', runId, runner },
        })
        throw err
      }

      durable = true
      activeProcesses.delete(runId)
      close()

      try {
        // Metering summary: goes through the normal event path so it lands in the
        // run's log, the process log (stdout), and the live broadcast as one
        // structured event that log shippers and API clients can read.
        if (finalRun) {
          eventHandlers.onEvent({
            kind: 'metering',
            runner,
            durationMs,
            usage: target.usage,
            text: `[Conduit metering] ${formatRunMetering(durationMs, target.usage)} (${target.status})`,
          })
        }

        if (eventBuffer.length > 0) {
          const events = eventBuffer.splice(0)
          broadcast('run:events', { runId, events })
        }

        await new Promise<void>((resolve) => {
          logStream.end(() => resolve())
        })

        cleanupRun(runId, workspacePath, isEphemeral, worktreeClonePath)

        try {
          if (finalRun) {
            broadcast('run:statusChange', {
              runId,
              status: target.status,
              exitCode: target.exitCode ?? undefined,
              endedAt: target.endedAt,
              durationMs,
              usage: target.usage,
            })
            // A transient provider failure on a triggered run is retried instead of
            // announced: the retry's own outcome is what the channel should hear about.
            const retryPlan =
              target.status === 'failed' && !retriesStopped
                ? planTransientRetry({
                    runId,
                    lastLine: target.lastLine,
                    exitCode: target.exitCode,
                    durationMs,
                    triggerContext: run.triggerContext,
                    startFailure: target.startFailure,
                  })
                : null
            if (retryPlan) {
              const mins = Math.round(retryPlan.delayMs / 60_000)
              appendRunLog(
                runId,
                `${target.startFailure ? 'Worker did not start' : 'Model provider unavailable'} — retrying in ${mins} minute${mins === 1 ? '' : 's'} ` +
                  `(retry ${retryPlan.attempt} of ${retryPlan.maxAttempts}).`,
                run.logPath
              )
              scheduleRunRetry({ ...run, ...finalRun, logPath: run.logPath }, retryPlan, broadcast, runner)
              return
            }
            await publishRunOutcome({ ...finalRun, logPath: run.logPath }, runner)
          }
        } finally {
          notifyRunFinalized()
        }
      } finally {
        finalizeInFlight = null
      }
    })()

    finalizeInFlight = attempt
    inFlightFinalizes.add(attempt)
    const settled = (): void => void inFlightFinalizes.delete(attempt)
    attempt.then(settled, settled)
    return attempt
  }

  /** Anything but Conduit's own notices came from the CLI, so the CLI ran. */
  function noteWorkerOutput(event: RunEventInit): void {
    if (event.kind !== 'raw' || event.stream !== 'system') workerProducedOutput = true
  }

  const sink: WorkerEventSink = {
    onEvent: (init) => {
      noteWorkerOutput(init)
      eventHandlers.onEvent(init)
    },
    onDurableEvent: (event) => {
      noteWorkerOutput(event)
      return eventHandlers.onDurableEvent(event)
    },
    onError: (err) => {
      console.error(`[server/runner] Spawn error for run ${runId}:`, err)
      reporter.captureException(err, {
        tags: { component: 'runner', runId, runner },
      })
      eventHandlers.onEvent({ kind: 'raw', stream: 'system', text: `\n[Error: ${err.message}]\n` })
      void finalizeRun('failed', undefined).catch((finalizeErr) => {
        console.error(`[server/runner] Failed to finalize run ${runId} after spawn error:`, finalizeErr)
      })
    },
    onExit: (status, exitCode) => {
      if (status === 'failed' && !outcome && !aborted && !isDerivedWorkerControlFailure(lastLine)) {
        const report = buildRunFailureReport({ runId, runner, exitCode, lastLine })
        reporter.captureMessage(report.message, report.level, report.ctx)
      }
      return finalizeRun(status, exitCode)
    },
  }

  return {
    sink,
    emitSystemMessage: (text) => {
      eventHandlers.onEvent({ kind: 'raw', stream: 'system', text })
    },
    finalize: finalizeRun,
    failStart: async (reason, { retryable }) => {
      eventHandlers.onEvent({ kind: 'raw', stream: 'system', text: reason })
      lastLine = reason.slice(0, 500)
      try {
        await finalizeRun('failed', undefined, { retryable: retryable && !workerProducedOutput })
      } catch {
        // Already reported, and being retried.
      }
    },
    register: (handle) => {
      if (closed) {
        cleanupRun(runId, handle.workspacePath, handle.ephemeral, handle.worktreeClonePath)
        return
      }
      workspacePath = handle.workspacePath
      isEphemeral = handle.ephemeral
      worktreeClonePath = handle.worktreeClonePath
      activeProcesses.set(runId, {
        handle,
        finalize: finalizeRun,
        workspacePath: workspacePath ?? '',
        agentId,
        startedAt: run.startedAt,
      })
    },
    abort: () => {
      aborted = true
      close()
      logStream.end()
    },
    onFinalized: (cb) => {
      if (closed) cb()
      else finalizers.push(cb)
    },
  }
}

/**
 * GitHub App installation tokens last an hour. A refresh is lost when the worker
 * is disconnected at that moment, so there is room for several per token.
 */
export const REPO_TOKEN_REFRESH_MS = 15 * 60_000

/**
 * Periodically mint a fresh repo token and hand it to the worker, so `git push`
 * and `gh` keep working in runs that outlive the token they started with.
 * Returns the refresh, for a caller that cannot wait for the first interval.
 */
export function startRepoTokenRefresh(
  runId: string,
  repo: Pick<Repository, 'id' | 'url' | 'authMethod'>,
  handle: WorkerHandle,
  orch: Pick<RunOrchestration, 'emitSystemMessage' | 'onFinalized'>,
  intervalMs = REPO_TOKEN_REFRESH_MS
): () => Promise<void> {
  const refresh = async (): Promise<void> => {
    try {
      const { token, error } = await resolvePushCredential(repo)
      if (error) throw error
      if (token) await handle.updateRepoToken?.(token)
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err))
      orch.emitSystemMessage(
        `⚠️  Could not refresh GitHub credentials: ${e.message}\n` +
          `   "git push" and "gh" will fail once the current token expires.\n`
      )
      reporter.captureException(e, {
        tags: { component: 'runner', op: 'refreshRepoToken', runId, repoId: repo.id },
      })
    }
  }
  const timer = setInterval(() => void refresh(), intervalMs)
  timer.unref?.()
  orch.onFinalized(() => clearInterval(timer))
  return refresh
}

/**
 * Keep a run's OAuth MCP bearers current: re-resolve them (renewing any near
 * expiry) and hand the worker only the values that changed. Returns the refresh.
 */
export function startMcpAuthRefresh(
  runId: string,
  servers: RunMcpOAuthServer[],
  handle: WorkerHandle,
  orch: Pick<RunOrchestration, 'emitSystemMessage' | 'onFinalized'>,
  intervalMs = RUN_MCP_REFRESH_INTERVAL_MS
): () => Promise<void> {
  const sent = new Map(servers.map((s) => [s.key, s.authorization]))
  let warned = false
  const refresh = async (): Promise<void> => {
    try {
      const auth = await resolveRunMcpAuth(servers)
      const changed = Object.fromEntries(Object.entries(auth).filter(([key, value]) => sent.get(key) !== value))
      if (Object.keys(changed).length === 0) return
      await handle.updateMcpAuth?.(changed)
      for (const [key, value] of Object.entries(changed)) sent.set(key, value)
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err))
      // Retried every interval; one log line per run is enough to explain later 401s.
      if (!warned) {
        warned = true
        orch.emitSystemMessage(
          `⚠️  Could not refresh MCP OAuth credentials: ${e.message}\n` +
            `   MCP servers will reject calls once their current token expires.\n`
        )
      }
      reporter.captureException(e, { tags: { component: 'runner', op: 'refreshMcpAuth', runId } })
    }
  }
  const timer = setInterval(() => void refresh(), intervalMs)
  timer.unref?.()
  orch.onFinalized(() => clearInterval(timer))
  return refresh
}

export interface StartRunOptions {
  /**
   * Defaults to true: the promise settles once the worker has attached. Pass
   * false to resolve as soon as the run record exists; the worker attaches in
   * the background and a start failure is recorded on the run.
   */
  awaitWorker?: boolean
}

/**
 * Start an agent run in server mode.
 *
 * Orchestrates the run (DB record, log stream, broadcasts, publish) and
 * delegates execution to the configured WorkerFactory with a fully-resolved
 * RunSpec. Events stream back through the WorkerEventSink.
 */
export async function startRunServer(
  agentId: string,
  broadcast: BroadcastFn,
  triggerContext?: TriggerContext,
  startedBy?: string,
  options: StartRunOptions = {}
): Promise<ExecutionRun> {
  // 1. Load agent
  const agent = await getAgent(agentId)
  if (!agent) throw new Error(`Agent ${agentId} not found`)

  const releaseAgent = claimAgent(agentId, agent.name || agentId)
  try {
    await assertAgentIdle(agentId, agent.name || agentId)
    return await startClaimedRun(agent, releaseAgent, broadcast, triggerContext, startedBy, options)
  } finally {
    releaseAgent()
  }
}

/** Start a run for an agent this call has claimed. */
async function startClaimedRun(
  agent: AgentConfig,
  releaseAgent: () => void,
  broadcast: BroadcastFn,
  triggerContext: TriggerContext | undefined,
  startedBy: string | undefined,
  options: StartRunOptions
): Promise<ExecutionRun> {
  const agentId = agent.id

  // 2. Determine the workspace spec: repo worktree (local factory, off the
  //    server-side bare clone) > repo clone (remote workers, fresh from the
  //    remote) > fixed workingDir (local only) > ephemeral. Materialization
  //    happens inside the worker factory.
  const factory = getWorkerFactory()
  let workspaceSpec: WorkspaceSpec
  // Set when push-credential resolution failed; surfaced into the run log once
  // the log stream is open (see below), so a broken git token is never invisible.
  let pushCredentialError: string | undefined
  // The resolved repo token (global PAT / minted GitHub-App installation token /
  // GitLab access token). Tokenizes the checkout's `origin` for `git push` AND
  // is handed to the host CLI (gh/glab) so it authenticates as the same identity.
  let pushToken: string | undefined
  let repoCli: { authMethod: Repository['authMethod']; url: string; token?: string } | undefined
  // Set for GitHub App repos, whose installation tokens expire mid-run.
  let refreshableRepo: Pick<Repository, 'id' | 'url' | 'authMethod'> | undefined
  // Set when the repository itself needs fixing, which starting again cannot do.
  let repoNeedsAttention = false

  if (agent.repositoryId) {
    const repo = await getRepository(agent.repositoryId)
    if (!repo) throw new Error(`Repository ${agent.repositoryId} not found`)
    if (repo.authMethod === 'githubapp') refreshableRepo = repo
    if (factory.kind === 'local' && repo.syncStatus !== 'ready') {
      // The local factory worktrees off the server-side bare clone, so it must
      // be synced; remote factories clone from the remote and don't use it.
      throw new Error(
        `Repository "${repo.name}" is not ready (status: ${repo.syncStatus}).` +
        (repo.syncError ? ` Error: ${repo.syncError}` : ' Please wait for sync to complete.')
      )
    }
    if (repo.authMethod === 'sshkey' && !repo.sshKnownHosts?.trim()) {
      // The host key is pinned by the first successful server-side sync. A
      // remote worker cloning before then would trust whatever host answers,
      // and couldn't record what it saw.
      throw new Error(
        `Repository "${repo.name}" has no pinned SSH host key yet. Sync it successfully (or set Known Hosts) before running agents.`
      )
    }
    // Resolve push credentials (non-throwing) so the token can travel in the
    // RunSpec for the worker to inject into the checkout's origin. A failed
    // mint is recorded, not fatal — the agent's later `git push` fails with an
    // opaque credential error otherwise, so record why in both Sentry and the
    // run log (the run-log line is emitted below, once the log stream is open).
    const { auth: repoAuth, error: pushTokenError } = await resolveRepoAuthSafe(repo)
    repoNeedsAttention =
      repo.syncStatus === 'error' || (!!pushTokenError && !isTransientGithubError(pushTokenError))
    pushToken = repoAuth.token
    repoCli = { authMethod: repo.authMethod, url: repo.url, token: pushToken }
    if (pushTokenError) {
      pushCredentialError = pushTokenError.message
      reporter.captureException(pushTokenError, {
        tags: { component: 'runner', op: 'resolveRepoAuth', repoId: repo.id },
      })
      console.error(`[server/runner] Could not resolve push credentials for repo ${repo.id}:`, pushTokenError)
    }
    const specRepo = {
      url: repo.url,
      defaultBranch: repo.defaultBranch,
      token: pushToken,
      tokenUsername: repoAuth.tokenUsername,
      sshPrivateKey: repoAuth.sshKey?.privateKey,
      sshKnownHosts: repoAuth.sshKey?.knownHosts,
      authorName: repo.commitAuthorName?.trim() || 'Conduit',
      authorEmail: repo.commitAuthorEmail?.trim() || 'conduit@dovetail.com',
    }
    workspaceSpec =
      factory.kind === 'local'
        ? {
            kind: 'worktree',
            clonePath: repo.clonePath!,
            worktreeDir: path.join(repo.clonePath!, 'worktrees-run', crypto.randomUUID()),
            repo: specRepo,
          }
        : { kind: 'repo-clone', repo: specRepo }
  } else if (agent.workingDir) {
    if (factory.kind !== 'local') {
      throw new Error(
        `Agent "${agent.name || agentId}" uses a fixed working directory (${agent.workingDir}), ` +
          `which only exists on the server host — it cannot run on a remote worker.`
      )
    }
    workspaceSpec = { kind: 'fixedDir', path: agent.workingDir }
  } else {
    workspaceSpec = { kind: 'ephemeral' }
  }

  const actingUserId = startedBy ?? agent.ownerId ?? DEV_USER_ID

  // 3. Create run record (workspacePath updated once the worker resolves it).
  const newRunId = crypto.randomUUID()
  const run = await createRun({
    id: newRunId,
    agentId,
    status: 'running',
    startedAt: Date.now(),
    workspacePath: undefined,
    logPath: path.join(LOGS_DIR, `${newRunId}.jsonl`),
    exitCode: undefined,
    endedAt: undefined,
    durationMs: undefined,
    triggerContext: triggerContext ?? undefined,
    startedBy: startedBy ?? undefined,
    workerKind: factory.kind,
  })

  const runId = run.id
  let finishPendingStart!: () => void
  const startSettled = new Promise<void>((resolve) => {
    finishPendingStart = resolve
  })
  pendingStarts.add(startSettled)
  const settlePendingStart = (): void => {
    pendingStarts.delete(startSettled)
    finishPendingStart()
  }
  // Marked as starting in the same tick the record becomes visible to this
  // process, so the run never looks abandoned to a competing start.
  startingRuns.set(runId, { agentId, startedAt: run.startedAt, broadcast })
  releaseAgent()

  const orch = createRunOrchestration({ run, broadcast, runner: agent.runner })

  // Surface a broken push credential into the run log so it's attributable at a
  // glance, rather than only showing up later as an opaque `git push` failure.
  if (pushCredentialError) {
    orch.emitSystemMessage(
      `⚠️  Could not obtain git push credentials for this repository: ${pushCredentialError}\n` +
      `   The agent can read the code, but "git push" (and opening PRs) will fail. ` +
      `Check the repository's authentication settings.`
    )
  }

  // 4. Build the fully-resolved RunSpec, including the MCP config content
  //    (global merge + OAuth tokens + env expansion). This can throw, e.g. on an
  //    MCP OAuth token that can't be decrypted, and the run record already
  //    exists, so the failure has to be recorded on it.
  let spec: RunSpec
  let mcpOAuthServers: RunMcpOAuthServer[]
  try {
    const mcp = await buildRunMcpConfig(agent.mcpConfig, actingUserId)
    mcpOAuthServers = mcp.oauthServers
    spec = {
      runId,
      agentId,
      runner: agent.runner,
      model: agent.model,
      effort: agent.effort,
      prompt: triggerContext ? buildTriggeredPrompt(agent.prompt, triggerContext) : agent.prompt,
      env: await buildRunnerEnvOverlay(agent, startedBy, repoCli),
      mcpConfigContent: mcp.content,
      mcpOAuthServerKeys: mcpOAuthServers.length ? mcpOAuthServers.map((s) => s.key) : undefined,
      strictMcpConfig: agent.runner === 'claude' ? !agent.enableRepoMcps : undefined,
      workerMemoryMib: agent.workerMemoryMib,
      memoryCapMb: resolveMemoryCapMb(agent.memoryCapMb) || undefined,
      workspace: workspaceSpec,
    }
  } catch (err) {
    startingRuns.delete(runId)
    stopRequestedWhileStarting.delete(runId)
    try {
      await orch.failStart(`Failed to prepare run: ${err instanceof Error ? err.message : String(err)}`, {
        retryable: false,
      })
      reporter.captureException(err, { tags: { component: 'runner', op: 'prepareRun', runId } })
    } finally {
      settlePendingStart()
    }
    if (options.awaitWorker === false) return (await getRun(runId)) ?? run
    throw err
  }

  const repoToRefresh = pushToken ? refreshableRepo : undefined
  if (factory.kind !== 'local' && (repoToRefresh || mcpOAuthServers.length > 0)) {
    try {
      await saveRunCredentialSources(runId, {
        repo: repoToRefresh && {
          id: repoToRefresh.id,
          url: repoToRefresh.url,
          authMethod: repoToRefresh.authMethod,
        },
        mcpServers: mcpOAuthServers.map(({ key, url, owner }) => ({ key, url, owner })),
      })
    } catch (err) {
      // Only matters if the server restarts during this run.
      reporter.captureException(err, { tags: { component: 'runner', op: 'saveCredentialSources', runId } })
    }
  }

  /** Close a run stopped before it attached. stopRun normally saved the status
   *  already; this saves it when that write failed. */
  const finishStopped = async (): Promise<void> => {
    try {
      await orch.finalize('stopped', null)
    } catch {
      // Already reported, and being retried.
    }
  }

  // 5. Hand execution to the worker factory. Events stream back through the sink.
  const attachWorker = async (): Promise<ExecutionRun> => {
    try {
      if (stopRequestedWhileStarting.delete(runId)) {
        await finishStopped()
        return (await getRun(runId)) ?? { ...run, status: 'stopped' }
      }

      let handle: WorkerHandle
      try {
        handle = await factory.startRun(spec, orch.sink)
      } catch (err) {
        // Rethrown to the caller (WS 'runs:start' handler / triggerService), which
        // reports it — capturing here too would double-report. The factory rolls
        // back any workspace/config it created before throwing.
        const reason = failedStartLastLine(err)
        if (stopRequestedWhileStarting.delete(runId)) {
          orch.emitSystemMessage(reason)
          await finishStopped()
          return (await getRun(runId)) ?? { ...run, status: 'stopped' }
        }
        await orch.failStart(reason, {
          retryable: !repoNeedsAttention && isRetryableStartFailure(err, factory.kind),
        })
        throw err
      }

      orch.register(handle)
      if (stopRequestedWhileStarting.delete(runId)) {
        orch.emitSystemMessage('Run stopped before its worker finished starting.')
        await finishStopped()
        try {
          await handle.cancel()
        } catch (err) {
          console.error(`[server/runner] Failed to cancel run ${runId}:`, err)
        }
        return (await getRun(runId)) ?? { ...run, status: 'stopped' }
      }

      if (repoToRefresh && handle.updateRepoToken) {
        startRepoTokenRefresh(runId, repoToRefresh, handle, orch)
      }
      if (mcpOAuthServers.length && handle.updateMcpAuth) {
        startMcpAuthRefresh(runId, mcpOAuthServers, handle, orch)
      }

      // Record the resolved workspace path (worker-local for remote factories) and
      // the executing worker's identity. The run is live either way; without them
      // it only cannot be recovered after a server restart.
      const identity = { workspacePath: handle.workspacePath, workerId: handle.workerId }
      try {
        return await updateRun(runId, identity)
      } catch (err) {
        console.error(`[server/runner] Could not record the worker of run ${runId}:`, err)
        reporter.captureException(err instanceof Error ? err : new Error(String(err)), {
          tags: { component: 'runner', op: 'recordWorker', runId },
        })
        return { ...run, ...identity }
      }
    } finally {
      startingRuns.delete(runId)
    }
  }

  if (options.awaitWorker === false) {
    void attachWorker()
      .catch((err: unknown) => {
        reporter.captureException(err instanceof Error ? err : new Error(String(err)), {
          tags: { component: 'runner', op: 'attachWorker', runId },
        })
      })
      .finally(settlePendingStart)
    return run
  }
  return attachWorker().finally(settlePendingStart)
}

/**
 * Stop a running agent by cancelling it through its worker handle.
 * Uses the finalize closure from startRunServer to ensure consistent cleanup.
 */
export async function stopRun(runId: string): Promise<void> {
  const activeRun = activeProcesses.get(runId)
  if (!activeRun) {
    const starting = startingRuns.get(runId)
    if (starting) {
      if (starting.stoppedInDb) {
        peekWorkerControlPlane()?.requestCancel(runId)
        return
      }
      const alreadyRequested = stopRequestedWhileStarting.has(runId)
      stopRequestedWhileStarting.add(runId)
      starting.stoppedAt ??= Date.now()
      const endedAt = Date.now()
      const stopped = await updateRunIfRunning(runId, {
        status: 'stopped',
        endedAt,
        durationMs: endedAt - starting.startedAt,
      })
      if (stopped) {
        starting.stoppedInDb = true
        starting.broadcast('run:statusChange', { runId, status: 'stopped' })
        // A remote worker may be mid-clone. There is no handle to cancel until
        // it finishes, so tell it directly rather than let it run on.
        peekWorkerControlPlane()?.requestCancel(runId)
      } else if (!alreadyRequested) {
        stopRequestedWhileStarting.delete(runId)
        starting.stoppedAt = undefined
      }
      return
    }
    if (isRunReconnecting(runId)) {
      console.warn(`[server/runner] stopRun: run ${runId} is waiting for its worker to reconnect`)
      return
    }
    // Nothing here owns the run. If its record still says `running`, closing it
    // is the only way short of a restart to let the agent start again.
    const orphan = await getRun(runId)
    if (orphan?.status === 'running') {
      const endedAt = Date.now()
      await updateRunIfRunning(runId, { status: 'stopped', endedAt, durationMs: endedAt - orphan.startedAt })
    }
    console.warn(`[server/runner] stopRun called for a run this process does not own: ${runId}`)
    return
  }

  // Call the finalize closure first (marks finalized=true, prevents double-run on exit)
  await activeRun.finalize('stopped', null)

  // Then cancel execution — the exit will still arrive but finalizeRun will no-op
  try {
    await activeRun.handle.cancel()
  } catch (err) {
    console.error(`[server/runner] Failed to cancel run ${runId}:`, err)
  }
}
