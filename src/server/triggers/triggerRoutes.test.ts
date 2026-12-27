import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import express from 'express'
import type { Server } from 'http'
import type { AddressInfo } from 'net'
import { AgentBusyError } from '../agentBusy'
import type { TriggerOutcome, TriggerService } from './triggerService'

vi.mock('../../main/db/queries/triggers', () => ({
  getTrigger: async (id: string) => ({ id, type: 'webhook', enabled: true, config: {} }),
  listAllEnabledTriggers: async () => [],
}))
vi.mock('../store', () => ({ getSlackSigningSecret: () => undefined }))

import { createTriggerRoutes } from './triggerRoutes'

let server: Server
let outcome: TriggerOutcome

beforeEach(async () => {
  const app = express()
  const service = { executeTrigger: async () => outcome } as unknown as TriggerService
  app.use(express.json(), createTriggerRoutes(service))
  server = app.listen(0)
  await new Promise((resolve) => server.once('listening', resolve))
})

afterEach(() => {
  server.close()
})

function post(): Promise<Response> {
  const { port } = server.address() as AddressInfo
  return fetch(`http://127.0.0.1:${port}/webhook/t1`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"a":1}',
  })
}

describe('POST /webhook/:triggerId', () => {
  it('accepts an event that started a run', async () => {
    outcome = { status: 'started', run: { id: 'r1', status: 'running' } } as TriggerOutcome
    const res = await post()
    expect(res.status).toBe(202)
    expect(await res.json()).toEqual({ runId: 'r1', status: 'running' })
  })

  it('asks the sender to try again when the agent is busy, so the payload is not lost', async () => {
    outcome = {
      status: 'busy',
      error: new AgentBusyError('web-app', { runId: 'r0', startedAt: Date.now(), owner: 'executing' }),
    }
    const res = await post()
    expect(res.status).toBe(503)
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0)
    expect(await res.json()).toEqual({
      error: 'The agent already has a run in progress',
      runId: 'r0',
    })
  })

  it('answers 500 when the run could not be started', async () => {
    outcome = { status: 'failed' }
    expect((await post()).status).toBe(500)
  })
})
