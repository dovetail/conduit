/**
 * Worker attachment in startRunServer: a caller that opts out of waiting gets the
 * run record back before the worker attaches, and a stop that arrives during
 * attachment cancels the worker once it attaches.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import * as fs from 'fs'

const mocks = vi.hoisted(() => ({
  logsDir: `/tmp/conduit-attach-worker-${process.pid}`,
  createRun: vi.fn(),
  updateRun: vi.fn(),
  updateRunIfRunning: vi.fn(),
  getRun: vi.fn(),
  getRunningRunForAgent: vi.fn(),
  getAgent: vi.fn(),
  getRunnerTimeout: vi.fn(),
  resolveRunnerCredential: vi.fn(),
  startRun: vi.fn(),
  requestCancel: vi.fn(),
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}))

vi.mock('../main/db/queries/runs', () => ({
  createRun: (data: unknown) => mocks.createRun(data),
  updateRun: (id: string, data: unknown) => mocks.updateRun(id, data),
  updateRunIfRunning: (id: string, data: unknown) => mocks.updateRunIfRunning(id, data),
  getRun: (id: string) => mocks.getRun(id),
  getRunningRunForAgent: (agentId: string) => mocks.getRunningRunForAgent(agentId),
}))

vi.mock('../main/db/queries/agents', () => ({
  getAgent: (id: string) => mocks.getAgent(id),
}))

vi.mock('../main/db/queries/runnerSettings', () => ({
  getRunnerTimeout: (...args: unknown[]) => mocks.getRunnerTimeout(...args),
}))

vi.mock('../main/db/queries/agentCredentials', () => ({
  resolveRunnerCredential: (...args: unknown[]) => mocks.resolveRunnerCredential(...args),
}))

vi.mock('../main/utils/paths', () => ({
  LOGS_DIR: mocks.logsDir,
}))

vi.mock('../main/utils/mcp', () => ({
  buildRunMcpConfig: async () => ({ content: '{}', oauthServers: [] }),
  deleteMcpConfig: () => {},
  resolveRunMcpAuth: async () => ({}),
  RUN_MCP_REFRESH_INTERVAL_MS: 60_000,
}))

vi.mock('../main/utils/claudeConfig', () => ({
  deleteClaudeConfig: () => {},
}))

vi.mock('./workers', () => ({
  getWorkerFactory: () => ({ kind: 'local', startRun: (...args: unknown[]) => mocks.startRun(...args) }),
}))

vi.mock('./workerControl', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./workerControl')>()),
  peekWorkerControlPlane: () => ({ requestCancel: mocks.requestCancel }),
}))

vi.mock('./publisher', () => ({
  publishRunResult: async () => {},
}))

vi.mock('./observability', () => ({
  reporter: {
    captureException: (...args: unknown[]) => mocks.captureException(...args),
    captureMessage: (...args: unknown[]) => mocks.captureMessage(...args),
    setUser: () => {},
    addBreadcrumb: () => {},
    flush: async () => {},
  },
}))

import { startRunServer, stopRun } from './runner'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function makeHandle() {
  return {
    workerId: 'worker-1',
    workspacePath: '/tmp/conduit-attach-worker-workspace',
    ephemeral: false,
    cancel: vi.fn(async () => {}),
  }
}

let runCounter = 0
const broadcasts: Array<[string, unknown]> = []
const broadcast = (channel: string, payload: unknown): void => {
  broadcasts.push([channel, payload])
}

describe('startRunServer worker attachment', () => {
  beforeAll(() => {
    fs.mkdirSync(mocks.logsDir, { recursive: true })
  })

  afterAll(() => {
    fs.rmSync(mocks.logsDir, { recursive: true, force: true })
  })

  beforeEach(() => {
    vi.clearAllMocks()
    broadcasts.length = 0
    mocks.createRun.mockImplementation(async (data: Record<string, unknown>) => ({
      ...data,
      id: `run-attach-${++runCounter}`,
    }))
    mocks.updateRun.mockImplementation(async (id: string, data: Record<string, unknown>) => ({
      id,
      agentId: 'agent',
      status: 'running',
      startedAt: 0,
      logPath: '',
      ...data,
    }))
    mocks.updateRunIfRunning.mockImplementation(async (id: string, data: Record<string, unknown>) => ({
      id,
      agentId: 'agent',
      status: 'stopped',
      startedAt: 0,
      logPath: '',
      ...data,
    }))
    mocks.getRunningRunForAgent.mockResolvedValue(null)
    mocks.getRun.mockResolvedValue(undefined)
    mocks.getRunnerTimeout.mockResolvedValue(0)
    mocks.resolveRunnerCredential.mockResolvedValue(null)
    mocks.getAgent.mockImplementation(async (id: string) => ({
      id,
      name: id,
      runner: 'claude',
      prompt: 'do the thing',
      model: 'model',
      mcpConfig: {},
      enableRepoMcps: false,
      envVars: {},
      ownerId: 'owner-1',
    }))
  })

  it('resolves with the run record before the worker attaches when awaitWorker is false', async () => {
    const attach = deferred<ReturnType<typeof makeHandle>>()
    mocks.startRun.mockReturnValue(attach.promise)

    const run = await startRunServer('agent-detached', broadcast, undefined, 'user-1', { awaitWorker: false })

    expect(run.status).toBe('running')
    expect(mocks.startRun).toHaveBeenCalledOnce()
    expect(mocks.updateRun).not.toHaveBeenCalledWith(run.id, expect.objectContaining({ workerId: expect.anything() }))

    const handle = makeHandle()
    attach.resolve(handle)
    await vi.waitFor(() =>
      expect(mocks.updateRun).toHaveBeenCalledWith(run.id, {
        workspacePath: handle.workspacePath,
        workerId: handle.workerId,
      })
    )

    await stopRun(run.id)
  })

  it('resolves only after the worker attaches by default', async () => {
    mocks.startRun.mockResolvedValue(makeHandle())

    const run = await startRunServer('agent-awaited', broadcast, undefined, 'user-1')

    expect(run).toMatchObject({ workerId: 'worker-1', workspacePath: '/tmp/conduit-attach-worker-workspace' })

    await stopRun(run.id)
  })

  it('cancels the worker when a stop arrives while it is still attaching', async () => {
    const attach = deferred<ReturnType<typeof makeHandle>>()
    mocks.startRun.mockReturnValue(attach.promise)

    const run = await startRunServer('agent-stopped-early', broadcast, undefined, 'user-1', { awaitWorker: false })
    await stopRun(run.id)

    expect(mocks.updateRunIfRunning).toHaveBeenCalledWith(run.id, expect.objectContaining({ status: 'stopped' }))
    expect(broadcasts).toContainEqual(['run:statusChange', { runId: run.id, status: 'stopped' }])
    // The worker may be mid-clone, with no handle to cancel until it is done.
    expect(mocks.requestCancel).toHaveBeenCalledWith(run.id)

    const handle = makeHandle()
    attach.resolve(handle)
    await vi.waitFor(() => expect(handle.cancel).toHaveBeenCalledOnce())
    expect(mocks.updateRun).not.toHaveBeenCalledWith(run.id, expect.objectContaining({ workerId: handle.workerId }))
  })

  it('records a background start failure on the run and reports it', async () => {
    mocks.startRun.mockRejectedValue(new Error('clone failed'))

    const run = await startRunServer('agent-failed-start', broadcast, undefined, 'user-1', { awaitWorker: false })

    await vi.waitFor(() =>
      expect(mocks.captureException).toHaveBeenCalledWith(
        expect.any(Error),
        expect.objectContaining({ tags: expect.objectContaining({ op: 'attachWorker', runId: run.id }) })
      )
    )
    expect(mocks.updateRunIfRunning).toHaveBeenCalledWith(
      run.id,
      expect.objectContaining({ status: 'failed', lastLine: 'Failed to start run: clone failed' })
    )
  })
})
