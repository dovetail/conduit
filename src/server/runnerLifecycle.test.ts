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
  updateRun: vi.fn(),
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
  saveRunCredentialSources: async () => {},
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
})

