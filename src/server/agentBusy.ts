import { reporter } from './observability'

/**
 * What this process knows about the run that blocks a new start:
 * - `executing`    — registered with a live worker handle,
 * - `starting`     — accepted, its worker is still being prepared,
 * - `reconnecting` — left over from the previous server process, inside the
 *                    window its remote worker has to reconnect,
 * - `none`         — the database says `running` but nothing here owns it.
 */
export type RunOwner = 'executing' | 'starting' | 'reconnecting' | 'none'

/** An agent runs one job at a time; this start was refused because one is live. */
export class AgentBusyError extends Error {
  /** Absent while the other start has not created its run record yet. */
  readonly runId?: string
  readonly startedAt: number
  readonly ageMs: number
  readonly owner: RunOwner

  constructor(
    agentName: string,
    running: { runId?: string; startedAt: number; owner: RunOwner },
    now = Date.now()
  ) {
    super(`Agent "${agentName}" already has a run in progress. Stop it before starting another.`)
    this.name = 'AgentBusyError'
    this.runId = running.runId
    this.startedAt = running.startedAt
    this.ageMs = Math.max(0, now - running.startedAt)
    this.owner = running.owner
  }
}

/**
 * Age past which a live run is reported when it blocks another start. Agents
 * legitimately work for a few hours; six is also the age at which a worker
 * treats leftover workspaces as abandoned.
 */
export const DEFAULT_RUN_OVERDUE_MS = 6 * 60 * 60_000

export function resolveRunOverdueMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.CONDUIT_RUN_OVERDUE_MS?.trim())
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_RUN_OVERDUE_MS
}

export type OverlapProblem = 'no_live_owner' | 'overdue'

/**
 * Why an overlap is a fault rather than a schedule catching up with a long run,
 * or null when it is ordinary. A run nothing owns can never finish, so it blocks
 * its agent until someone acts; an overdue one is probably hung.
 */
export function overlapProblem(
  err: Pick<AgentBusyError, 'owner' | 'ageMs'>,
  overdueMs = resolveRunOverdueMs()
): OverlapProblem | null {
  if (err.owner === 'none') return 'no_live_owner'
  if (err.ageMs > overdueMs) return 'overdue'
  return null
}

/** Record a skipped start: always in the log, and as an error when the running run looks stuck. */
export function reportAgentBusy(err: AgentBusyError, tags: Record<string, string>): void {
  const problem = overlapProblem(err)
  const detail =
    `${err.message} Running: ${err.runId ?? 'not recorded yet'} (${err.owner}), ` +
    `started ${new Date(err.startedAt).toISOString()}, ${Math.round(err.ageMs / 60_000)} min ago.`
  const context = Object.entries(tags)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ')
  if (!problem) {
    console.warn(`[server/runs] Start skipped: ${detail} ${context}`)
    return
  }
  console.error(`[server/runs] Start blocked by a run that looks stuck (${problem}): ${detail} ${context}`)
  reporter.captureException(err, {
    tags: { ...tags, overlap: problem },
    extra: { runId: err.runId, startedAt: err.startedAt, ageMs: err.ageMs, owner: err.owner },
  })
}
