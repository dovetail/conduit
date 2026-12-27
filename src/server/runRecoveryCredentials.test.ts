/**
 * Credential refresh for runs adopted after a server restart: a real control
 * plane and a real socket standing in for the worker that reconnects.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import http from 'http'
import type { AddressInfo } from 'net'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import WebSocket from 'ws'
import type { ExecutionRun } from '../shared/types'
import type { RunCredentialSources } from '../main/db/queries/runs'

const runs = new Map<string, ExecutionRun>()
const getRunCredentialSources = vi.fn<(id: string) => Promise<RunCredentialSources | null>>()
const resolvePushCredential = vi.fn()
const resolveRunMcpAuth = vi.fn()
const captureException = vi.fn()

vi.mock('../main/db/queries/runs', () => ({
  getRun: async (id: string) => runs.get(id) ?? null,
  updateRun: async (id: string, data: Partial<ExecutionRun>) => ({ ...runs.get(id), ...data }),
  updateRunIfRunning: async (id: string, data: Partial<ExecutionRun>) => {
    const next = { ...runs.get(id)!, ...data }
    runs.set(id, next)
    return next
  },
  getOrphanedRuns: async () => [...runs.values()],
  getRunCredentialSources: (id: string) => getRunCredentialSources(id),
}))
vi.mock('../main/db/queries/agents', () => ({ getAgent: async (id: string) => ({ id, runner: 'claude' }) }))
vi.mock('./publisher', () => ({ publishRunResult: async () => [] }))
vi.mock('./githubApp', () => ({
  resolvePushCredential: (repo: unknown) => resolvePushCredential(repo),
  isTransientGithubError: () => false,
}))
vi.mock('../main/utils/mcp', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/utils/mcp')>()),
  resolveRunMcpAuth: (servers: unknown) => resolveRunMcpAuth(servers),
}))
vi.mock('./observability', () => ({
  reporter: {
    captureException: (...args: unknown[]) => captureException(...args),
    captureMessage: () => {},
    setUser: () => {},
    addBreadcrumb: () => {},
    flush: async () => {},
  },
}))

import { getWorkerControlPlane, peekWorkerControlPlane, stopWorkerControlPlane } from './workerControl'
import { recoverRemoteRun } from './runRecovery'
import { getActiveRunIds, stopRun } from './runner'

// The control plane is process-wide and remembers runs, so each test has its own.
let runId = ''
let workerId = ''
let testCount = 0
const REPO = { id: 'repo-1', url: 'https://github.com/acme/widgets.git', authMethod: 'githubapp' as const }
const MCP = { key: 'buildkite', url: 'https://mcp.buildkite.com/mcp', owner: 'u1' }

const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'conduit-recover-creds-'))
let server: http.Server
const sockets: WebSocket[] = []

type Frame = { type: string; repoToken?: string; auth?: Record<string, string> }

/** A worker that reconnects still holding the run, collecting what it is sent. */
async function reconnectWorker(): Promise<{ ws: WebSocket; frames: Frame[] }> {
  const { port } = server.address() as AddressInfo
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/worker`, { headers: { authorization: 'Bearer t' } })
  sockets.push(ws)
  const frames: Frame[] = []
  ws.on('message', (data) => frames.push(JSON.parse(data.toString()) as Frame))
  await new Promise((resolve) => ws.once('open', resolve))
  ws.send(
    JSON.stringify({
      type: 'worker:hello',
      workerId,
      capabilities: { runners: ['claude'], version: '2' },
      activeRunIds: [runId],
      pendingRunIds: [runId],
    })
  )
  await vi.waitFor(() => expect(frames.map((f) => f.type)).toContain('run:resume'))
  return { ws, frames }
}

const credentialFrames = (frames: Frame[]): Frame[] => frames.filter((f) => f.type !== 'run:resume')

beforeEach(async () => {
  vi.clearAllMocks()
  runs.clear()
  process.env.CONDUIT_WORKER_TOKEN = 't'
  runId = `run-${++testCount}`
  workerId = `fargate-${runId}`
  const logPath = path.join(logsDir, `${runId}.jsonl`)
  fs.writeFileSync(logPath, '')
  runs.set(runId, {
    id: runId,
    agentId: 'agent-1',
    status: 'running',
    startedAt: Date.now(),
    logPath,
    workerKind: 'fargate',
    workerId,
  })
  resolvePushCredential.mockResolvedValue({ token: 'ghs_fresh' })
  resolveRunMcpAuth.mockResolvedValue({ buildkite: 'Bearer bk_fresh' })
  getWorkerControlPlane({ logsDir, recoverRun: (run, worker) => recoverRemoteRun(run, worker, () => {}) })
  server = http.createServer()
  server.on('upgrade', (req, socket, head) => peekWorkerControlPlane()!.handleUpgrade(req, socket, head))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
})

afterEach(async () => {
  for (const id of [...getActiveRunIds()]) await stopRun(id)
  for (const ws of sockets.splice(0)) ws.terminate()
  await vi.waitFor(() => expect(peekWorkerControlPlane()!.connectedWorkerCount).toBe(0))
  server.close()
})

describe('credentials of an adopted run', () => {
  it('are renewed as soon as the worker is back, from the sources the run started with', async () => {
    getRunCredentialSources.mockResolvedValue({ repo: REPO, mcpServers: [MCP] })
    const { frames } = await reconnectWorker()

    await vi.waitFor(() => expect(credentialFrames(frames)).toHaveLength(2))
    expect(credentialFrames(frames)).toEqual(
      expect.arrayContaining([
        { type: 'run:credentials', runId, repoToken: 'ghs_fresh' },
        { type: 'run:mcpAuth', runId, auth: { buildkite: 'Bearer bk_fresh' } },
      ])
    )
    expect(resolvePushCredential).toHaveBeenCalledWith(REPO)
    expect(resolveRunMcpAuth).toHaveBeenCalledWith([expect.objectContaining(MCP)])
  })

  it('are not renewed twice over when the worker drops and returns', async () => {
    getRunCredentialSources.mockResolvedValue({ repo: REPO, mcpServers: [] })
    const first = await reconnectWorker()
    await vi.waitFor(() => expect(credentialFrames(first.frames)).toHaveLength(1))
    first.ws.terminate()
    await vi.waitFor(() => expect(peekWorkerControlPlane()!.connectedWorkerCount).toBe(0))

    await reconnectWorker()
    expect(getRunCredentialSources).toHaveBeenCalledOnce()
  })

  it('are left alone for a run that recorded none', async () => {
    getRunCredentialSources.mockResolvedValue(null)
    await reconnectWorker()
    await vi.waitFor(() => expect(getRunCredentialSources).toHaveBeenCalledOnce())
    expect(getActiveRunIds().has(runId)).toBe(true)
    expect(resolvePushCredential).not.toHaveBeenCalled()
    expect(captureException).not.toHaveBeenCalled()
  })

  it('do not cost the run its adoption when they cannot be looked up', async () => {
    getRunCredentialSources.mockRejectedValue(new Error('database is unavailable'))
    await reconnectWorker()
    await vi.waitFor(() => expect(captureException).toHaveBeenCalledOnce())
    expect(getActiveRunIds().has(runId)).toBe(true)
  })
})

process.on('exit', () => {
  stopWorkerControlPlane()
  fs.rmSync(logsDir, { recursive: true, force: true })
})
