import cron, { type ScheduledTask } from 'node-cron'
import type { Trigger, TriggerContext, CronTriggerConfig, ExecutionRun } from '../../shared/types'
import { listAllEnabledTriggers, getTrigger, updateTrigger } from '../../main/db/queries/triggers'
import { getAgent } from '../../main/db/queries/agents'
import { startRunServer, stopRunRetries } from '../runner'
import { reporter } from '../observability'
import { AgentBusyError, reportAgentBusy } from '../agentBusy'

type BroadcastFn = (channel: string, payload: unknown) => void

export type TriggerOutcome =
  | { status: 'started'; run: ExecutionRun }
  /** The agent is still working on an earlier run, so this firing was skipped. */
  | { status: 'busy'; error: AgentBusyError }
  | { status: 'failed' }
  | { status: 'inactive' }

export class TriggerService {
  private cronJobs = new Map<string, ScheduledTask>()
  private broadcast: BroadcastFn

  constructor(broadcast: BroadcastFn) {
    this.broadcast = broadcast
  }

  /** Load all enabled triggers from DB and register cron jobs. Called at server startup. */
  async start(): Promise<void> {
    const triggers = await listAllEnabledTriggers()
    let cronCount = 0
    for (const trigger of triggers) {
      if (trigger.type !== 'cron') continue
      // Skip triggers whose agent has been soft-deleted — getAgent returns null for
      // those, so a restart must not re-register crons for a deleted agent.
      if (!(await getAgent(trigger.agentId))) continue
      this.registerCron(trigger)
      cronCount++
    }
    if (cronCount > 0) {
      console.log(`[triggers] Registered ${cronCount} cron trigger(s)`)
    }
  }

  stop(): Promise<void> {
    for (const [, task] of this.cronJobs) {
      task.stop()
    }
    this.cronJobs.clear()
    return stopRunRetries()
  }

  registerTrigger(trigger: Trigger): void {
    this.unregisterTrigger(trigger.id)

    if (!trigger.enabled) return

    if (trigger.type === 'cron') {
      this.registerCron(trigger)
    }
  }

  unregisterTrigger(triggerId: string): void {
    const existing = this.cronJobs.get(triggerId)
    if (existing) {
      existing.stop()
      this.cronJobs.delete(triggerId)
    }
  }

  async executeTrigger(triggerId: string, context?: TriggerContext): Promise<TriggerOutcome> {
    const trigger = await getTrigger(triggerId)
    if (!trigger || !trigger.enabled) {
      console.warn(`[triggers] Trigger ${triggerId} not found or disabled`)
      return { status: 'inactive' }
    }

    const tags = {
      component: 'triggers',
      triggerId: trigger.id,
      triggerType: trigger.type,
      agentId: trigger.agentId,
    }
    let run: ExecutionRun
    try {
      const triggerContext: TriggerContext = context ?? {
        triggerId: trigger.id,
        triggerType: trigger.type,
      }
      triggerContext.triggerId = trigger.id
      triggerContext.triggerType = trigger.type

      // A cloud worker can take minutes to attach. Waiting would hold a webhook
      // request open past its sender's timeout, and the redelivery would then
      // collide with the run this one started. The runner records, retries, and
      // announces a worker that never starts.
      run = await startRunServer(trigger.agentId, this.broadcast, triggerContext, undefined, {
        awaitWorker: false,
      })
    } catch (err) {
      if (err instanceof AgentBusyError) {
        reportAgentBusy(err, tags)
        // A schedule loses nothing by skipping, but these events carried input
        // that no later run will see.
        if (trigger.type !== 'cron') {
          reporter.captureMessage(`A ${trigger.type} event was dropped because its agent was busy`, 'warning', {
            tags,
            extra: { runId: err.runId, startedAt: err.startedAt, ageMs: err.ageMs },
          })
        }
        return { status: 'busy', error: err }
      }
      console.error(`[triggers] Failed to execute trigger "${trigger.name}":`, err)
      reporter.captureException(err, { tags })
      return { status: 'failed' }
    }

    this.broadcast('trigger:fired', {
      triggerId: trigger.id,
      agentId: trigger.agentId,
      runId: run.id,
      triggerType: trigger.type,
    })
    console.log(`[triggers] Fired trigger "${trigger.name}" (${trigger.type}) → run ${run.id}`)

    try {
      await updateTrigger(trigger.id, { lastTriggeredAt: Date.now() })
    } catch (err) {
      console.error(`[triggers] Could not record when trigger "${trigger.name}" fired:`, err)
      reporter.captureException(err, { tags })
    }
    return { status: 'started', run }
  }

  private registerCron(trigger: Trigger): void {
    const config = trigger.config as CronTriggerConfig
    if (!config.expression) return

    const options: { timezone?: string } = {}
    if (config.timezone) options.timezone = config.timezone

    try {
      const task = cron.schedule(
        config.expression,
        () => {
          this.executeTrigger(trigger.id).catch((err) =>
            console.error(`[triggers] Cron execution failed for ${trigger.id}:`, err)
          )
        },
        options
      )

      this.cronJobs.set(trigger.id, task)
    } catch (err) {
      console.error(`[triggers] Invalid cron expression for trigger "${trigger.name}":`, err)
    }
  }
}
