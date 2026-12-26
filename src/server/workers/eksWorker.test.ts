import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { BatchV1Api } from '@kubernetes/client-node'
import type { RunSpec, WorkerEventSink, WorkerHandle } from '../../shared/worker'
import type { WorkerControlPlane } from '../workerControl'
import { EksWorkerFactory, resolveEksConfig } from './eksWorker'
import { isRetryableStartFailure } from '../runStartFailure'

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

  it('marks a failed start non-retryable when deleting the Job fails or runs in the background', async () => {
    const config = resolveEksConfig({
      CONDUIT_EKS_WORKER_IMAGE: 'conduit:test',
      CONDUIT_SERVER_URL: 'wss://conduit.example.test/ws/worker',
    })
    const failPlane = {
      assignTo: vi.fn(async () => {
        throw new Error('Worker eks-run-1 did not connect within 50ms')
      }),
    } as unknown as WorkerControlPlane

    deleteNamespacedJob.mockRejectedValueOnce(new Error('apiserver unavailable'))
    const errApiFail = await new EksWorkerFactory(failPlane, config, batchApi as unknown as BatchV1Api)
      .startRun(SPEC, { onEvent: () => {}, onExit: () => {} })
      .catch((e: unknown) => e)
    expect((errApiFail as { retryable?: unknown }).retryable).toBe(false)
    expect(isRetryableStartFailure(errApiFail, 'eks')).toBe(false)

    // Even a successful Background delete does not confirm pod termination.
    const errBg = await new EksWorkerFactory(failPlane, config, batchApi as unknown as BatchV1Api)
      .startRun(SPEC, { onEvent: () => {}, onExit: () => {} })
      .catch((e: unknown) => e)
    expect((errBg as { retryable?: unknown }).retryable).toBe(false)
    expect(isRetryableStartFailure(errBg, 'eks')).toBe(false)
  })

  it('refuses startRun after shutdown without creating a Job', async () => {
    batchApi.createNamespacedJob.mockClear()
    const config = resolveEksConfig({
      CONDUIT_EKS_WORKER_IMAGE: 'conduit:test',
      CONDUIT_SERVER_URL: 'wss://conduit.example.test/ws/worker',
    })
    const plane = { assignTo: vi.fn() } as unknown as WorkerControlPlane
    const factory = new EksWorkerFactory(plane, config, batchApi as unknown as BatchV1Api)

    await factory.shutdown()
    await expect(factory.startRun(SPEC, { onEvent: () => {}, onExit: () => {} })).rejects.toThrow(/shutting down/i)
    expect(batchApi.createNamespacedJob).not.toHaveBeenCalled()
  })

  it('shutdown waits for an in-flight createNamespacedJob and deletes the Job it created', async () => {
    let finishCreate!: () => void
    batchApi.createNamespacedJob.mockImplementationOnce(
      () => new Promise((resolve) => (finishCreate = () => resolve({})))
    )
    const config = resolveEksConfig({
      CONDUIT_EKS_WORKER_IMAGE: 'conduit:test',
      CONDUIT_SERVER_URL: 'wss://conduit.example.test/ws/worker',
    })
    const assignTo = vi.fn()
    const plane = { assignTo } as unknown as WorkerControlPlane
    const factory = new EksWorkerFactory(plane, config, batchApi as unknown as BatchV1Api)

    const startP = factory.startRun(SPEC, { onEvent: () => {}, onExit: () => {} })
    await vi.waitFor(() => expect(finishCreate).toBeDefined())

    let shutdownDone = false
    const shutdownP = factory.shutdown().then(() => { shutdownDone = true })
    await new Promise((r) => setTimeout(r, 25))
    expect(shutdownDone).toBe(false)

    finishCreate()
    await expect(startP).rejects.toThrow(/shutting down/i)
    await expect(shutdownP).resolves.toBeUndefined()
    expect(assignTo).not.toHaveBeenCalled()
    expect(deleteNamespacedJob).toHaveBeenCalledTimes(1)
  })

  it('shutdown deletes unstarted Jobs and leaves started Jobs running', async () => {
    const config = resolveEksConfig({
      CONDUIT_EKS_WORKER_IMAGE: 'conduit:test',
      CONDUIT_SERVER_URL: 'wss://conduit.example.test/ws/worker',
    })
    const assignTo = vi.fn()
      .mockResolvedValueOnce({ runId: 'run-started', workerId: 'eks-run-started', ephemeral: false, cancel: async () => {} })
      .mockReturnValueOnce(new Promise(() => {}))
    const plane = { assignTo } as unknown as WorkerControlPlane
    const factory = new EksWorkerFactory(plane, config, batchApi as unknown as BatchV1Api)

    await factory.startRun({ ...SPEC, runId: 'run-started' }, { onEvent: () => {}, onExit: () => {} })
    void factory.startRun({ ...SPEC, runId: 'run-unstarted' }, { onEvent: () => {}, onExit: () => {} }).catch(() => {})
    await vi.waitFor(() => expect(assignTo).toHaveBeenCalledTimes(2))

    await factory.shutdown()
    expect(deleteNamespacedJob).toHaveBeenCalledTimes(1)
    expect(deleteNamespacedJob).toHaveBeenCalledWith(expect.objectContaining({ name: 'conduit-run-run-unstarted' }))
  })

  it('fails a start whose worker reports in while shutdown is already deleting its Job', async () => {
    const config = resolveEksConfig({
      CONDUIT_EKS_WORKER_IMAGE: 'conduit:test',
      CONDUIT_SERVER_URL: 'wss://conduit.example.test/ws/worker',
    })
    let started!: (handle: WorkerHandle) => void
    const assignTo = vi.fn(() => new Promise<WorkerHandle>((resolve) => (started = resolve)))
    const factory = new EksWorkerFactory(
      { assignTo } as unknown as WorkerControlPlane,
      config,
      batchApi as unknown as BatchV1Api
    )
    let finishDelete!: () => void
    deleteNamespacedJob.mockImplementationOnce(
      () => new Promise((resolve) => (finishDelete = () => resolve({})))
    )
    const outcome = factory
      .startRun(SPEC, { onEvent: () => {}, onExit: () => {} })
      .then(() => undefined, (err: unknown) => err)
    await vi.waitFor(() => expect(assignTo).toHaveBeenCalled())

    const shutdownP = factory.shutdown()
    started({ runId: SPEC.runId, workerId: 'eks-run-1', ephemeral: false, cancel: async () => {} })
    await new Promise((r) => setTimeout(r, 10))
    finishDelete()

    expect(await outcome).toMatchObject({ message: expect.stringMatching(/shutting down/i), retryable: false })
    await shutdownP
  })

  it('shutdown enforces its deadline when createNamespacedJob never resolves', async () => {
    batchApi.createNamespacedJob.mockImplementationOnce(() => new Promise(() => {}))
    const config = resolveEksConfig({
      CONDUIT_EKS_WORKER_IMAGE: 'conduit:test',
      CONDUIT_SERVER_URL: 'wss://conduit.example.test/ws/worker',
    })
    const plane = { assignTo: vi.fn() } as unknown as WorkerControlPlane
    const factory = new EksWorkerFactory(plane, config, batchApi as unknown as BatchV1Api, {
      shutdownDeadlineMs: 40,
    })

    void factory.startRun(SPEC, { onEvent: () => {}, onExit: () => {} }).catch(() => {})
    await vi.waitFor(() => expect(batchApi.createNamespacedJob).toHaveBeenCalledTimes(1))
    await expect(factory.shutdown()).rejects.toThrow(/deadline/i)
  })
})
