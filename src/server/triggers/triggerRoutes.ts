import { Router, type Request, type Response } from 'express'
import * as crypto from 'crypto'
import type { TriggerService } from './triggerService'
import type { TriggerContext, SlackTriggerConfig, WebhookTriggerConfig } from '../../shared/types'
import { getTrigger, listAllEnabledTriggers } from '../../main/db/queries/triggers'
import { getSlackSigningSecret } from '../store'
import { reporter } from '../observability'

/** How long a webhook sender is asked to wait before resending to a busy agent. */
const BUSY_RETRY_AFTER_SECONDS = 300

/**
 * Create Express routes for inbound trigger endpoints.
 *
 * POST /slack              — Slack Event API
 * POST /webhook/:triggerId — Generic inbound webhook
 */
export function createTriggerRoutes(triggerService: TriggerService): Router {
  const router = Router()

  // ── Slack Event API ──────────────────────────────────────────────────────

  router.post('/slack', async (req: Request, res: Response) => {
    const body = req.body as Record<string, unknown>

    const signingSecret = getSlackSigningSecret()
    if (signingSecret) {
      const timestamp = req.headers['x-slack-request-timestamp'] as string
      const slackSig = req.headers['x-slack-signature'] as string

      if (!timestamp || !slackSig) {
        res.status(401).json({ error: 'Missing Slack signature headers' })
        return
      }

      const now = Math.floor(Date.now() / 1000)
      if (Math.abs(now - parseInt(timestamp)) > 300) {
        res.status(401).json({ error: 'Slack request too old' })
        return
      }

      const rawBody = JSON.stringify(body)
      const sigBasestring = `v0:${timestamp}:${rawBody}`
      const mySignature = 'v0=' + crypto.createHmac('sha256', signingSecret).update(sigBasestring).digest('hex')

      if (!crypto.timingSafeEqual(Buffer.from(mySignature), Buffer.from(slackSig))) {
        res.status(401).json({ error: 'Invalid Slack signature' })
        return
      }
    }

    if (body.type === 'url_verification') {
      res.json({ challenge: body.challenge })
      return
    }

    if (body.type === 'event_callback') {
      const event = body.event as Record<string, unknown> | undefined
      if (!event) {
        res.status(200).send('ok')
        return
      }

      if (event.type === 'app_mention') {
        res.status(200).send('ok')

        const channelId = event.channel as string
        const messageText = event.text as string
        const userId = event.user as string

        // Find matching enabled slack triggers
        const allTriggers = (await listAllEnabledTriggers()).filter((t) => t.type === 'slack')
        const matching = allTriggers.filter((t) => {
          const config = t.config as SlackTriggerConfig
          return !config.channelFilter || config.channelFilter === channelId
        })

        for (const trigger of matching) {
          const context: TriggerContext = {
            triggerId: trigger.id,
            triggerType: 'slack',
            payload: messageText,
            slackMeta: {
              userId,
              channelId,
              messageTs: event.ts as string,
              threadTs: event.thread_ts as string | undefined,
            },
          }
          triggerService.executeTrigger(trigger.id, context).catch((err: unknown) => {
            console.error(`[triggers] Slack execution failed for ${trigger.id}:`, err)
            reporter.captureException(err, { tags: { component: 'triggers', triggerId: trigger.id } })
          })
        }

        return
      }
    }

    res.status(200).send('ok')
  })

  // ── Generic Webhook ──────────────────────────────────────────────────────

  router.post('/webhook/:triggerId', async (req: Request, res: Response) => {
    const triggerId = req.params.triggerId as string
    const trigger = await getTrigger(triggerId)

    if (!trigger || !trigger.enabled) {
      res.status(404).json({ error: 'Trigger not found or disabled' })
      return
    }

    if (trigger.type !== 'webhook') {
      res.status(400).json({ error: 'Trigger is not a webhook type' })
      return
    }

    const config = trigger.config as WebhookTriggerConfig
    if (config.secret) {
      const signature = req.headers['x-conduit-signature'] as string
      if (!signature) {
        res.status(401).json({ error: 'Missing X-Conduit-Signature header' })
        return
      }

      const rawBody = JSON.stringify(req.body)
      const expected = 'sha256=' + crypto.createHmac('sha256', config.secret).update(rawBody).digest('hex')

      if (!crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature))) {
        res.status(401).json({ error: 'Invalid signature' })
        return
      }
    }

    const context: TriggerContext = {
      triggerId: trigger.id,
      triggerType: 'webhook',
      payload: JSON.stringify(req.body),
    }

    const outcome = await triggerService.executeTrigger(triggerId, context)
    if (outcome.status === 'started') {
      res.status(202).json({ runId: outcome.run.id, status: outcome.run.status })
    } else if (outcome.status === 'busy') {
      // 503 rather than 409: senders that retry do so on 5xx, and a retry is the
      // only way this payload still reaches the agent.
      res
        .status(503)
        .set('Retry-After', String(BUSY_RETRY_AFTER_SECONDS))
        .json({ error: 'The agent already has a run in progress', runId: outcome.error.runId })
    } else {
      res.status(500).json({ error: 'Failed to start run' })
    }
  })

  return router
}
