/**
 * The run lifecycle as startRunServer drives it, against an in-memory run table:
 * one live run per agent, and every accepted run reaching a terminal state.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'fs'
import type { ExecutionRun, TriggerContext } from '../shared/types'
import type { WorkerHandle } from '../shared/worker'

const mocks = vi.hoisted(() => ({
  logsDir: `/tmp/conduit-run-lifecycle-${process.pid}`,
  rows: new Map<string, Record<string, unknown>>(),
  /** Thrown by the next status writes, oldest first. */
  statusWriteErrors: [] as Error[],
  /** Optional gate awaited by updateRunIfRunning before committing/throwing. */
  statusWriteGate: null as (() => Promise<void>) | null,
  updateRun: vi.fn(),
  saveRunCredentialSources: vi.fn(),
  getRepository: vi.fn(),
  resolveRepoAuthSafe: vi.fn(),
  buildRunMcpConfig: vi.fn(),
  factoryKind: 'fargate',
  startRun: vi.fn(),
  publishRunResult: vi.fn(),
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}))

vi.mock('../main/db/queries/runs', () => ({
  createRun: async (data: Record<string, unknown>) => {
    const row = { id: crypto.randomUUID(), ...data }
    mocks.rows.set(row.id, row)
    return row
  },
  getRun: async (id: string) => mocks.rows.get(id) ?? null,
  updateRun: (id: string, data: Record<string, unknown>) => mocks.updateRun(id, data),
  updateRunIfRunning: async (id: string, data: Record<string, unknown>) => {
    const gate = mocks.statusWriteGate
    if (gate) {
      mocks.statusWriteGate = null
      await gate()
    }
    const err = mocks.statusWriteErrors.shift()
    if (err) throw err
    const row = mocks.rows.get(id)
    if (!row || row.status !== 'running') return null
    const next = { ...row, ...data }
    mocks.rows.set(id, next)
    return next
  },
  getRunningRunForAgent: async (agentId: string) =>
    [...mocks.rows.values()].find((r) => r.agentId === agentId && r.status === 'running') ?? null,
  saveRunCredentialSources: (...args: unknown[]) => mocks.saveRunCredentialSources(...args),
}))

vi.mock('../main/db/queries/agents', () => ({
  getAgent: async (id: string) => ({
    id,
    name: id,
    runner: 'claude',
    prompt: 'do the thing',
    mcpConfig: { mcpServers: {} },
    envVars: {},
    ownerId: 'owner-1',
    repositoryId: id.includes('repo') ? 'repo-1' : undefined,
  }),
}))
vi.mock('../main/db/queries/repositories', () => ({
  getRepository: (id: string) => mocks.getRepository(id),
}))
vi.mock('../main/db/queries/runnerSettings', () => ({ getRunnerTimeout: async () => 0 }))
vi.mock('../main/db/queries/agentCredentials', () => ({ resolveRunnerCredential: async () => null }))
vi.mock('../main/utils/paths', () => ({ LOGS_DIR: mocks.logsDir }))
vi.mock('../main/utils/mcp', () => ({
  buildRunMcpConfig: () => mocks.buildRunMcpConfig(),
  deleteMcpConfig: () => {},
  resolveRunMcpAuth: async () => ({}),
  RUN_MCP_REFRESH_INTERVAL_MS: 60_000,
}))
vi.mock('../main/utils/claudeConfig', () => ({ deleteClaudeConfig: () => {} }))
vi.mock('./repoAuth', () => ({
  repoCliEnvEntries: () => ({}),
  resolveRepoAuthSafe: (repo: unknown) => mocks.resolveRepoAuthSafe(repo),
}))
vi.mock('./workers', () => ({
  getWorkerFactory: () => ({
    kind: mocks.factoryKind,
    startRun: (...args: unknown[]) => mocks.startRun(...args),
  }),
}))
vi.mock('./publisher', () => ({
  publishRunResult: (...args: unknown[]) => mocks.publishRunResult(...args),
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

import { AgentBusyError } from './agentBusy'
import { startRunServer, stopRun } from './runner'

const CRON: TriggerContext = { triggerId: 'trigger-1', triggerType: 'cron' }

const broadcasts: Array<[string, Record<string, unknown>]> = []
const broadcast = (channel: string, payload: unknown): void => {
  broadcasts.push([channel, payload as Record<string, unknown>])
}

function makeHandle(runId: string): WorkerHandle {
  return { runId, workerId: `worker-${runId}`, ephemeral: false, cancel: vi.fn(async () => {}) }
}

function rowsFor(agentId: string): ExecutionRun[] {
  return [...mocks.rows.values()].filter((r) => r.agentId === agentId) as unknown as ExecutionRun[]
}

function statusChanges(status: string): unknown[] {
  return broadcasts.filter(([ch, p]) => ch === 'run:statusChange' && p.status === status)
}

beforeAll(() => {
  fs.mkdirSync(mocks.logsDir, { recursive: true })
})

afterAll(() => {
  fs.rmSync(mocks.logsDir, { recursive: true, force: true })
})

beforeEach(() => {
  vi.clearAllMocks()
  mocks.rows.clear()
  mocks.statusWriteErrors.length = 0
  mocks.statusWriteGate = null
  mocks.factoryKind = 'fargate'
  broadcasts.length = 0
  mocks.publishRunResult.mockResolvedValue([])
  mocks.buildRunMcpConfig.mockResolvedValue({ content: '{}', oauthServers: [] })
  mocks.updateRun.mockImplementation(async (id: string, data: Record<string, unknown>) => {
    const next = { ...mocks.rows.get(id), ...data }
    mocks.rows.set(id, next)
    return next
  })
  mocks.getRepository.mockResolvedValue({
    id: 'repo-1',
    name: 'widgets',
    url: 'https://github.com/acme/widgets.git',
    authMethod: 'pat',
    defaultBranch: 'main',
    syncStatus: 'ready',
  })
  mocks.resolveRepoAuthSafe.mockResolvedValue({ auth: { token: 'tok' } })
  mocks.startRun.mockImplementation(async (spec: { runId: string }) => makeHandle(spec.runId))
})

afterEach(async () => {
  vi.useRealTimers()
  mocks.statusWriteErrors.length = 0
  mocks.statusWriteGate = null
  for (const row of [...mocks.rows.values()]) {
    if (row.status === 'running') await stopRun(row.id as string)
  }
})

describe('one live run per agent', () => {
  it('lets only one of two simultaneous starts through', async () => {
    const results = await Promise.allSettled([
      startRunServer('agent-race', broadcast, CRON),
      startRunServer('agent-race', broadcast, CRON),
    ])

    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected'])
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult
    expect(rejected.reason).toBeInstanceOf(AgentBusyError)
    expect(rowsFor('agent-race')).toHaveLength(1)
    expect(mocks.startRun).toHaveBeenCalledOnce()
  })

  it('frees the agent when a start is refused before a run exists', async () => {
    mocks.getRepository.mockResolvedValueOnce(null)
    await expect(startRunServer('agent-repo-gone', broadcast, CRON)).rejects.toThrow('Repository repo-1 not found')

    await expect(startRunServer('agent-repo-gone', broadcast, CRON)).resolves.toMatchObject({ status: 'running' })
  })

  it('names the running run and says it is executing', async () => {
    const run = await startRunServer('agent-overlap', broadcast, CRON)

    const err = await startRunServer('agent-overlap', broadcast, CRON).catch((e: unknown) => e)

    expect(err).toBeInstanceOf(AgentBusyError)
    expect(err).toMatchObject({ runId: run.id, startedAt: run.startedAt, owner: 'executing' })
    expect((err as Error).message).toContain('already has a run in progress')
  })

  it('says a run is starting while its worker is still being prepared', async () => {
    let attach!: (h: WorkerHandle) => void
    mocks.startRun.mockReturnValueOnce(new Promise<WorkerHandle>((resolve) => (attach = resolve)))
    const run = await startRunServer('agent-starting', broadcast, CRON, undefined, { awaitWorker: false })

    await expect(startRunServer('agent-starting', broadcast, CRON)).rejects.toMatchObject({
      runId: run.id,
      owner: 'starting',
    })

    attach(makeHandle(run.id))
    await vi.waitFor(() => expect(mocks.rows.get(run.id)).toHaveProperty('workerId'))
  })

  it('flags a running row that nothing in this process owns', async () => {
    mocks.rows.set('orphan', { id: 'orphan', agentId: 'agent-orphan', status: 'running', startedAt: 1, logPath: '' })

    await expect(startRunServer('agent-orphan', broadcast, CRON)).rejects.toMatchObject({
      runId: 'orphan',
      owner: 'none',
    })
  })

  it('lets a person clear a running row that nothing owns', async () => {
    mocks.rows.set('orphan', { id: 'orphan', agentId: 'agent-orphan', status: 'running', startedAt: 1, logPath: '' })

    await stopRun('orphan')

    expect(mocks.rows.get('orphan')).toMatchObject({ status: 'stopped', endedAt: expect.any(Number) })
    await expect(startRunServer('agent-orphan', broadcast, CRON)).resolves.toMatchObject({ status: 'running' })
  })

  it('returns the stopped run without reporting an error when an awaited start is stopped and rejects', async () => {
    let rejectStart!: (err: Error) => void
    mocks.startRun.mockReturnValueOnce(new Promise<WorkerHandle>((_resolve, reject) => (rejectStart = reject)))

    const startP = startRunServer('agent-stop-awaited', broadcast)
    await vi.waitFor(() => expect(rowsFor('agent-stop-awaited')).toHaveLength(1))
    const runId = rowsFor('agent-stop-awaited')[0]!.id

    await stopRun(runId)
    rejectStart(new Error('Worker fargate-1 failed to start run (status: stopped)'))

    await expect(startP).resolves.toMatchObject({ id: runId, status: 'stopped' })
    expect(mocks.captureException).not.toHaveBeenCalled()
    expect(mocks.publishRunResult).not.toHaveBeenCalled()
  })

  it('does not report an error when an unawaited start is stopped and rejects', async () => {
    let rejectStart!: (err: Error) => void
    mocks.startRun.mockReturnValueOnce(new Promise<WorkerHandle>((_resolve, reject) => (rejectStart = reject)))

    const run = await startRunServer('agent-stop-unawaited', broadcast, CRON, undefined, { awaitWorker: false })
    await stopRun(run.id)
    rejectStart(new Error('Worker fargate-1 failed to start run (status: stopped)'))

    await new Promise((r) => setTimeout(r, 20))
    expect(mocks.rows.get(run.id)!.status).toBe('stopped')
    expect(mocks.captureException).not.toHaveBeenCalled()
    expect(mocks.publishRunResult).not.toHaveBeenCalled()
  })

  it('blocks a new run while a stopped starting run is still settling, then frees the agent', async () => {
    let rejectStart!: (err: Error) => void
    mocks.startRun.mockReturnValueOnce(new Promise<WorkerHandle>((_resolve, reject) => (rejectStart = reject)))

    const run = await startRunServer('agent-stop-blocks', broadcast, CRON, undefined, { awaitWorker: false })
    await stopRun(run.id)
    expect(mocks.rows.get(run.id)!.status).toBe('stopped')

    const err = await startRunServer('agent-stop-blocks', broadcast, CRON).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(AgentBusyError)
    expect(err).toMatchObject({ runId: run.id, startedAt: run.startedAt, owner: 'starting' })

    rejectStart(new Error('cancelled'))
    await vi.waitFor(async () => {
      await expect(startRunServer('agent-stop-blocks', broadcast, CRON)).resolves.toMatchObject({ status: 'running' })
    })
  })

  it('bounds how long a wedged stopped starting run can block its agent', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    mocks.startRun.mockReturnValueOnce(new Promise<WorkerHandle>(() => {}))

    const run = await startRunServer('agent-stop-bound', broadcast, CRON, undefined, { awaitWorker: false })
    await stopRun(run.id)

    await expect(startRunServer('agent-stop-bound', broadcast, CRON)).rejects.toMatchObject({
      runId: run.id,
      owner: 'starting',
    })

    await vi.advanceTimersByTimeAsync(60_000)

    await expect(startRunServer('agent-stop-bound', broadcast, CRON)).resolves.toMatchObject({ status: 'running' })
  })

  it('keeps the stop request when stopRun is called twice while starting', async () => {
    let attach!: (h: WorkerHandle) => void
    mocks.startRun.mockReturnValueOnce(new Promise<WorkerHandle>((resolve) => (attach = resolve)))

    const run = await startRunServer('agent-double-stop', broadcast, CRON, undefined, { awaitWorker: false })
    await stopRun(run.id)
    await stopRun(run.id)

    const handle = makeHandle(run.id)
    attach(handle)
    await vi.waitFor(() => expect(handle.cancel).toHaveBeenCalledOnce())
  })
})


describe('a run whose worker never starts', () => {
  const TIMEOUT = new Error('Worker fargate-1 did not start run run-1 within 120000ms')

  async function startAndSettle(agentId: string, context: TriggerContext | undefined = CRON): Promise<ExecutionRun> {
    const run = await startRunServer(agentId, broadcast, context, undefined, { awaitWorker: false })
    await vi.waitFor(() => expect(mocks.captureException).toHaveBeenCalled())
    return mocks.rows.get(run.id) as unknown as ExecutionRun
  }

  const log = (run: ExecutionRun): string => fs.readFileSync(run.logPath, 'utf8')

  it('is retried when triggered, and only the last attempt is announced', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    mocks.startRun.mockRejectedValue(TIMEOUT)

    const first = await startAndSettle('agent-retry')
    expect(first).toMatchObject({ status: 'failed', lastLine: `Failed to start run: ${TIMEOUT.message}` })
    expect(log(first)).toContain('Worker did not start — retrying in 5 minutes (retry 1 of 2)')
    expect(mocks.publishRunResult).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(5 * 60_000)
    await vi.waitFor(() => expect(rowsFor('agent-retry').filter((r) => r.status === 'failed')).toHaveLength(2))
    await vi.waitFor(() => expect(log(rowsFor('agent-retry')[1]!)).toContain('retry 2 of 2'))
    expect(mocks.publishRunResult).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(15 * 60_000)
    await vi.waitFor(() => expect(mocks.publishRunResult).toHaveBeenCalledOnce())
    expect(rowsFor('agent-retry')).toHaveLength(3)

    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(rowsFor('agent-retry')).toHaveLength(3)
    expect(mocks.publishRunResult).toHaveBeenCalledOnce()
  })

  it('is recorded and announced once like any failed run when started by a person', async () => {
    mocks.startRun.mockRejectedValue(TIMEOUT)
    await expect(startRunServer('agent-manual', broadcast)).rejects.toBe(TIMEOUT)

    const run = rowsFor('agent-manual')[0]!
    expect(run).toMatchObject({ status: 'failed', endedAt: expect.any(Number), durationMs: expect.any(Number) })
    expect(statusChanges('failed')).toHaveLength(1)
    expect(mocks.publishRunResult).toHaveBeenCalledOnce()
    expect(mocks.publishRunResult.mock.calls[0]![1]).toMatchObject({ id: run.id, lastLine: run.lastLine })
  })

  it('is not retried when the CLI had already produced output', async () => {
    mocks.startRun.mockImplementation(async (_spec: unknown, sink: { onEvent: (e: unknown) => void }) => {
      sink.onEvent({ kind: 'assistant', text: 'Opening a pull request' })
      throw TIMEOUT
    })
    const run = await startAndSettle('agent-output')
    expect(log(run)).not.toContain('retrying')
    expect(mocks.publishRunResult).toHaveBeenCalledOnce()
  })

  it.each([
    ['a pooled worker, which may carry on with the run', 'remote'],
    ['a local run', 'local'],
  ])('is not retried on %s', async (_name, kind) => {
    mocks.factoryKind = kind
    mocks.startRun.mockRejectedValue(TIMEOUT)
    await startAndSettle(`agent-${kind}`)
    expect(mocks.publishRunResult).toHaveBeenCalledOnce()
  })

  it('is not retried when its repository could not be authenticated or synced', async () => {
    mocks.startRun.mockRejectedValue(TIMEOUT)
    mocks.resolveRepoAuthSafe.mockResolvedValueOnce({ auth: {}, error: new Error('App is not installed') })
    await startAndSettle('agent-repo-auth')
    await vi.waitFor(() => expect(mocks.publishRunResult).toHaveBeenCalledTimes(1))

    mocks.getRepository.mockResolvedValueOnce({
      id: 'repo-1', name: 'w', url: 'https://github.com/a/b.git', authMethod: 'pat', defaultBranch: 'main', syncStatus: 'error',
    })
    await startAndSettle('agent-repo-sync')
    await vi.waitFor(() => expect(mocks.publishRunResult).toHaveBeenCalledTimes(2))
  })

  it('fails the run when it cannot be prepared, without retrying', async () => {
    mocks.buildRunMcpConfig.mockRejectedValue(new Error('token cannot be decrypted'))
    await expect(startRunServer('agent-prepare', broadcast, CRON)).rejects.toThrow('token cannot be decrypted')

    expect(rowsFor('agent-prepare')[0]).toMatchObject({
      status: 'failed',
      lastLine: 'Failed to prepare run: token cannot be decrypted',
      durationMs: expect.any(Number),
    })
    expect(mocks.startRun).not.toHaveBeenCalled()
    expect(mocks.publishRunResult).toHaveBeenCalledOnce()
  })

  it('announces the original failure when its retry finds the agent busy', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    mocks.startRun.mockRejectedValueOnce(TIMEOUT)
    const failed = await startAndSettle('agent-superseded')
    mocks.captureException.mockClear()
    await startRunServer('agent-superseded', broadcast)

    await vi.advanceTimersByTimeAsync(5 * 60_000)

    await vi.waitFor(() => expect(mocks.publishRunResult).toHaveBeenCalledOnce())
    expect(mocks.publishRunResult.mock.calls[0]![1]).toMatchObject({ id: failed.id, status: 'failed' })
    expect(mocks.captureException).not.toHaveBeenCalled()
  })
})

describe('a terminal status that cannot be saved', () => {
  it('is saved once the database is back, so a failed start does not block its agent', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    mocks.statusWriteErrors.push(new Error('database is unavailable'), new Error('database is unavailable'))
    mocks.startRun.mockRejectedValueOnce(new Error('no capacity'))
    await expect(startRunServer('agent-db-down', broadcast)).rejects.toThrow('no capacity')
    expect(rowsFor('agent-db-down')[0]!.status).toBe('running')

    await vi.advanceTimersByTimeAsync(60_000)

    await vi.waitFor(() => expect(rowsFor('agent-db-down')[0]!.status).toBe('failed'))
    await vi.waitFor(() => expect(mocks.publishRunResult).toHaveBeenCalledOnce())
    await expect(startRunServer('agent-db-down', broadcast)).resolves.toMatchObject({ status: 'running' })
  })

  it('is saved for a live run whose exit is reported only once', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let sink!: { onExit: (status: string, code: number) => Promise<void> }
    mocks.startRun.mockImplementationOnce(async (spec: { runId: string }, s: typeof sink) => {
      sink = s
      return makeHandle(spec.runId)
    })
    const run = await startRunServer('agent-exit-lost', broadcast)
    mocks.statusWriteErrors.push(new Error('database is unavailable'))
    await expect(sink.onExit('completed', 0)).rejects.toThrow('database is unavailable')

    await vi.advanceTimersByTimeAsync(60_000)

    await vi.waitFor(() => expect(mocks.rows.get(run.id)).toMatchObject({ status: 'completed', exitCode: 0 }))
  })

  it('is saved for a run stopped while its worker was starting', async () => {
    let attach!: (h: WorkerHandle) => void
    mocks.startRun.mockReturnValueOnce(new Promise<WorkerHandle>((resolve) => (attach = resolve)))
    const run = await startRunServer('agent-stop-lost', broadcast, undefined, undefined, { awaitWorker: false })
    mocks.statusWriteErrors.push(new Error('database is unavailable'))
    await expect(stopRun(run.id)).rejects.toThrow('database is unavailable')

    const handle = makeHandle(run.id)
    attach(handle)

    await vi.waitFor(() => expect(mocks.rows.get(run.id)!.status).toBe('stopped'))
    await vi.waitFor(() => expect(handle.cancel).toHaveBeenCalledOnce())
  })

  it('makes concurrent finalizers wait for and share the in-flight commit outcome', async () => {
    let sink!: { onExit: (status: string, code: number) => Promise<void> }
    mocks.startRun.mockImplementationOnce(async (spec: { runId: string }, s: typeof sink) => {
      sink = s
      return makeHandle(spec.runId)
    })
    const run = await startRunServer('agent-concurrent-fail', broadcast)

    let release!: () => void
    mocks.statusWriteGate = () => new Promise<void>((resolve) => (release = resolve))
    mocks.statusWriteErrors.push(new Error('database is unavailable'))

    const first = sink.onExit('completed', 0)
    const second = sink.onExit('completed', 0)

    let secondSettled = false
    void second.then(
      () => { secondSettled = true },
      () => { secondSettled = true }
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(secondSettled).toBe(false)

    release()
    await expect(first).rejects.toThrow('database is unavailable')
    await expect(second).rejects.toThrow('database is unavailable')
    expect(mocks.rows.get(run.id)!.status).toBe('running')
    expect(mocks.publishRunResult).not.toHaveBeenCalled()

    await sink.onExit('completed', 0)
    expect(mocks.rows.get(run.id)).toMatchObject({ status: 'completed', exitCode: 0 })
    expect(mocks.publishRunResult).toHaveBeenCalledOnce()
  })

  it('keeps the first received terminal result over a concurrent stop and publishes once', async () => {
    let sink!: { onExit: (status: string, code: number) => Promise<void> }
    mocks.startRun.mockImplementationOnce(async (spec: { runId: string }, s: typeof sink) => {
      sink = s
      return makeHandle(spec.runId)
    })
    const run = await startRunServer('agent-exit-before-stop', broadcast)

    let release!: () => void
    mocks.statusWriteGate = () => new Promise<void>((resolve) => (release = resolve))

    const exitP = sink.onExit('completed', 0)
    const stopP = stopRun(run.id)

    let stopSettled = false
    void stopP.then(() => { stopSettled = true })
    await new Promise((r) => setTimeout(r, 10))
    expect(stopSettled).toBe(false)

    release()
    await Promise.all([exitP, stopP])
    expect(mocks.rows.get(run.id)).toMatchObject({ status: 'completed', exitCode: 0 })
    expect(mocks.publishRunResult).toHaveBeenCalledOnce()
  })

  it('keeps a user stop that arrived first over a concurrent exit', async () => {
    let sink!: { onExit: (status: string, code: number) => Promise<void> }
    mocks.startRun.mockImplementationOnce(async (spec: { runId: string }, s: typeof sink) => {
      sink = s
      return makeHandle(spec.runId)
    })
    const run = await startRunServer('agent-stop-before-exit', broadcast)

    let release!: () => void
    mocks.statusWriteGate = () => new Promise<void>((resolve) => (release = resolve))

    const stopP = stopRun(run.id)
    const exitP = sink.onExit('completed', 0)

    let exitSettled = false
    void exitP.then(() => { exitSettled = true })
    await Promise.resolve()
    await Promise.resolve()
    expect(exitSettled).toBe(false)

    release()
    await Promise.all([stopP, exitP])
    expect(mocks.rows.get(run.id)).toMatchObject({ status: 'stopped' })
    expect(mocks.publishRunResult).toHaveBeenCalledOnce()
  })

  it('does not let a later synthesized failed exit replace a pending completed retry', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let sink!: { onEvent: (e: unknown) => void; onExit: (status: string, code: number | null) => Promise<void> }
    mocks.startRun.mockImplementationOnce(async (spec: { runId: string }, s: typeof sink) => {
      sink = s
      return makeHandle(spec.runId)
    })
    const run = await startRunServer('agent-keep-completed', broadcast)
    sink.onEvent({ kind: 'assistant', text: 'All checks passed' })

    mocks.statusWriteErrors.push(new Error('database is unavailable'))
    await expect(sink.onExit('completed', 0)).rejects.toThrow('database is unavailable')

    // Worker-control later synthesizes a failure after giving up on replay.
    sink.onEvent({
      kind: 'raw',
      stream: 'system',
      text: '[Conduit: worker w-1 terminal result could not be persisted within 300000ms — failing this run.]',
    })
    await sink.onExit('failed', null)

    expect(mocks.rows.get(run.id)).toMatchObject({
      status: 'completed',
      exitCode: 0,
      lastLine: 'All checks passed',
    })
    expect(mocks.publishRunResult).toHaveBeenCalledOnce()
    expect(mocks.captureMessage).not.toHaveBeenCalled()
  })
})

describe('a run that attached', () => {
  it('is not failed when its worker identity cannot be saved', async () => {
    mocks.updateRun.mockRejectedValueOnce(new Error('database is unavailable'))

    const run = await startRunServer('agent-identity', broadcast, CRON)

    expect(run).toMatchObject({ status: 'running', workerId: `worker-${run.id}` })
    expect(mocks.rows.get(run.id)!.status).toBe('running')
    expect(mocks.publishRunResult).not.toHaveBeenCalled()
    expect(mocks.captureException).toHaveBeenCalledOnce()
  })
})

describe('credential sources', () => {
  const REPO = { id: 'repo-1', url: 'https://github.com/a/b.git', authMethod: 'githubapp' }
  const SERVER = { key: 'bk', url: 'https://mcp.example.com', owner: 'u1' }

  beforeEach(() => {
    mocks.getRepository.mockResolvedValue({ ...REPO, name: 'b', clonePath: '/tmp/b.git', defaultBranch: 'main', syncStatus: 'ready' })
    mocks.buildRunMcpConfig.mockResolvedValue({
      content: '{}',
      oauthServers: [{ ...SERVER, authorization: 'Bearer secret' }],
    })
  })

  it('are recorded without secrets, so a restarted server can keep refreshing them', async () => {
    const run = await startRunServer('agent-repo-sources', broadcast)
    expect(mocks.saveRunCredentialSources).toHaveBeenCalledExactlyOnceWith(run.id, {
      repo: REPO,
      mcpServers: [SERVER],
    })
  })

  it('are not recorded for a local run, which cannot outlive the server', async () => {
    mocks.factoryKind = 'local'
    await startRunServer('agent-repo-local', broadcast)
    expect(mocks.saveRunCredentialSources).not.toHaveBeenCalled()
  })

  it('do not fail the run when they cannot be saved', async () => {
    mocks.saveRunCredentialSources.mockRejectedValueOnce(new Error('database is unavailable'))
    await expect(startRunServer('agent-repo-unsaved', broadcast)).resolves.toMatchObject({ status: 'running' })
    expect(mocks.captureException).toHaveBeenCalledOnce()
  })
})

describe('server shutdown', () => {
  it('announces failures whose retry this process will never make', async () => {
    vi.resetModules()
    const runner = await import('./runner')
    mocks.startRun.mockRejectedValue(new Error('Worker fargate-1 disconnected'))
    const first = await runner.startRunServer('agent-shutdown', broadcast, CRON, undefined, { awaitWorker: false })
    await vi.waitFor(() => expect(mocks.captureException).toHaveBeenCalled())
    expect(mocks.publishRunResult).not.toHaveBeenCalled()

    runner.stopRunRetries()
    await vi.waitFor(() => expect(mocks.publishRunResult).toHaveBeenCalledOnce())
    expect(mocks.publishRunResult.mock.calls[0]![1]).toMatchObject({ id: first.id })

    await runner.startRunServer('agent-shutdown-2', broadcast, CRON).catch(() => {})
    expect(mocks.publishRunResult).toHaveBeenCalledTimes(2)
  })

  it('drainRunNotices waits for a run whose final status is still being saved', async () => {
    vi.resetModules()
    const runner = await import('./runner')
    let sink!: { onExit: (status: string, exitCode: number) => Promise<void> }
    mocks.startRun.mockImplementationOnce(async (spec: { runId: string }, s: typeof sink) => {
      sink = s
      return makeHandle(spec.runId)
    })
    await runner.startRunServer('agent-drain-finalize', broadcast, CRON)
    let commit!: () => void
    mocks.statusWriteGate = () => new Promise<void>((resolve) => (commit = resolve))
    const exited = sink.onExit('completed', 0)
    await vi.waitFor(() => expect(commit).toBeDefined())

    let drained = false
    const drainP = runner.drainRunNotices().then(() => (drained = true))
    await new Promise((r) => setTimeout(r, 20))
    expect(drained).toBe(false)
    commit()
    await exited
    await drainP
    expect(mocks.publishRunResult).toHaveBeenCalledOnce()
  })

  it('drainRunNotices waits for unstarted runs failed on shutdown to finish publishing and reporting', async () => {
    vi.resetModules()
    const runner = await import('./runner')
    let rejectStart!: (err: Error) => void
    mocks.startRun.mockImplementationOnce(
      () => new Promise((_resolve, reject) => { rejectStart = reject })
    )
    let releasePublish!: () => void
    mocks.publishRunResult.mockImplementationOnce(
      () => new Promise<[]>((resolve) => { releasePublish = () => resolve([]) })
    )

    await runner.startRunServer('agent-drain', broadcast, CRON, undefined, { awaitWorker: false })
    await vi.waitFor(() => expect(rejectStart).toBeDefined())

    const retryNotices = runner.stopRunRetries()
    rejectStart(new Error('Worker control plane stopped'))
    await vi.waitFor(() => expect(releasePublish).toBeDefined())

    let drained = false
    const drainP = Promise.all([retryNotices, runner.drainRunNotices()]).then(() => {
      drained = true
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(drained).toBe(false)

    releasePublish()
    await drainP
    expect(drained).toBe(true)
    expect(mocks.captureException).toHaveBeenCalled()
  })
})
