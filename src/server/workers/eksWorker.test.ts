import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { BatchV1Api } from '@kubernetes/client-node'
import type { RunSpec, WorkerEventSink, WorkerHandle } from '../../shared/worker'
import type { WorkerControlPlane } from '../workerControl'
import { EksWorkerFactory, resolveEksConfig } from './eksWorker'

vi.mock('../observability', () => ({
  reporter: { captureException: vi.fn(), captureMessage: vi.fn() },
}))

const SPEC: RunSpec = {
  runId: 'run-1',
  agentId: 'agent-1',
  runner: 'claude',
  prompt: 'hello',
  env: {},
  workspace: { kind: 'ephemeral' },
}

describe('EksWorkerFactory', () => {
  const deleteNamespacedJob = vi.fn(async () => ({}))
  const batchApi = { createNamespacedJob: vi.fn(async () => ({})), deleteNamespacedJob }
  let workerSink: WorkerEventSink

  beforeEach(() => {
    deleteNamespacedJob.mockClear()
  })

  async function start(sink: WorkerEventSink): Promise<void> {
    const plane = {
      assignTo: async (workerId: string, spec: RunSpec, wrapped: WorkerEventSink): Promise<WorkerHandle> => {
        workerSink = wrapped
        return { runId: spec.runId, workerId, ephemeral: false, cancel: async () => {} }
      },
    } as unknown as WorkerControlPlane
    const config = resolveEksConfig({
      CONDUIT_EKS_WORKER_IMAGE: 'conduit:test',
      CONDUIT_SERVER_URL: 'wss://conduit.example.test/ws/worker',
    })
    await new EksWorkerFactory(plane, config, batchApi as unknown as BatchV1Api).startRun(SPEC, sink)
  }

  it('deletes the Job once the run has ended', async () => {
    await start({ onEvent: () => {}, onExit: () => {} })
    void workerSink.onExit('completed', 0)
    await vi.waitFor(() => expect(deleteNamespacedJob).toHaveBeenCalledTimes(1))
  })

  it('keeps the Job until the outcome is recorded, so the exit frame can be resent', async () => {
    const outcomes = [Promise.reject(new Error('database is down')), Promise.resolve()]
    await start({ onEvent: () => {}, onExit: () => outcomes.shift() })

    await expect(workerSink.onExit('completed', 0)).rejects.toThrow('database is down')
    await new Promise((r) => setTimeout(r, 20))
    expect(deleteNamespacedJob).not.toHaveBeenCalled()

    await workerSink.onExit('completed', 0)
    await vi.waitFor(() => expect(deleteNamespacedJob).toHaveBeenCalledTimes(1))
  })
})
