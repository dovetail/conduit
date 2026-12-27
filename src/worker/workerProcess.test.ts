/**
 * Runs the real conduit-worker process against a real control plane, with stub
 * `git` and `claude` binaries. The stub clone blocks until the test opens a
 * gate, which holds the worker in workspace preparation for as long as needed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { spawn, type ChildProcess } from 'child_process'
import * as fs from 'fs'
import http from 'http'
import type { AddressInfo, Socket } from 'net'
import * as os from 'os'
import * as path from 'path'
import { WebSocketServer } from 'ws'
import { WorkerControlPlane, type WorkerControlPlaneOptions } from '../server/workerControl'
import type { RunSpec, WorkerHandle } from '../shared/worker'
import type { WorkerToServerMessage } from '../shared/workerControl'

const TOKEN = 'worker-process-test-token'
const WORKER_ID = 'fargate-run'
const RUN_ID = '11111111-2222-4333-8444-555555555555'
const WAIT = { timeout: 15_000, interval: 20 }

const SPEC: RunSpec = {
  runId: RUN_ID,
  agentId: 'agent-1',
  runner: 'claude',
  prompt: 'hello',
  env: {},
  mcpConfigContent: '{"mcpServers":{}}',
  workspace: {
    kind: 'repo-clone',
    repo: {
      url: 'https://example.invalid/monorepo.git',
      defaultBranch: 'main',
      authorName: 'Test',
      authorEmail: 'test@example.invalid',
    },
  },
}

const GIT_STUB = `#!/bin/sh
if [ "$1" = clone ]; then
  touch "$GATES/cloning"
  while [ ! -f "$GATES/clone-ok" ]; do sleep 0.02; done
  if [ -f "$GATES/clone-fails-with-secrets" ]; then echo "fatal: https://x-access-token:ghs_secretToken123@github.com/org/repo.git Bearer top-secret-bearer api_key=top-secret-apikey sk-ant-secret999" >&2; exit 128; fi
  if [ -f "$GATES/clone-fails" ]; then echo "fatal: Remote branch main not found in upstream origin" >&2; exit 128; fi
  exit 0
fi
exit 0
`

const CLAUDE_STUB = `#!/bin/sh
if [ "$1" = --version ]; then echo >> "$GATES/version-probes"; exit 0; fi
echo $$ > "$GATES/claude.pid"
cat > /dev/null
trap 'touch "$GATES/claude.terminated"; exit 143' TERM
while [ ! -f "$GATES/claude-ok" ]; do sleep 0.02; done
exit 0
`

describe('conduit-worker process', () => {
  let dir: string
  let gates: string
  let server: http.Server
  let plane: WorkerControlPlane
  let worker: ChildProcess
  let workerExit: Promise<number | null>
  let output = ''
  const sockets = new Set<Socket>()
  let refuseConnections = false

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conduit-worker-process-'))
    gates = path.join(dir, 'gates')
    for (const sub of ['gates', 'bin', 'tmp', 'home', 'logs']) fs.mkdirSync(path.join(dir, sub))
    fs.writeFileSync(path.join(dir, 'bin/git'), GIT_STUB, { mode: 0o755 })
    fs.writeFileSync(path.join(dir, 'bin/claude'), CLAUDE_STUB, { mode: 0o755 })
    output = ''
    refuseConnections = false
    vi.stubEnv('CONDUIT_WORKER_TOKEN', TOKEN)
  })

  afterEach(async () => {
    if (worker && worker.exitCode === null) worker.kill('SIGKILL')
    // Unblock a stub clone that outlived the worker so it does not spin forever.
    openGate('clone-ok')
    openGate('claude-ok')
    plane?.stop()
    server?.closeAllConnections()
    for (const s of sockets) s.destroy()
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
    vi.unstubAllEnvs()
    await new Promise((r) => setTimeout(r, 60))
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const openGate = (name: string): void => fs.writeFileSync(path.join(gates, name), '')
  const gateExists = (name: string): boolean => fs.existsSync(path.join(gates, name))
  const waitForGate = (name: string): Promise<void> =>
    vi.waitFor(() => expect(gateExists(name), `${name}; worker said:\n${output}`).toBe(true), WAIT)

  function dropConnections(): void {
    for (const s of sockets) s.destroy()
    sockets.clear()
  }

  async function start(
    options: WorkerControlPlaneOptions,
    oneShot = true,
    extraEnv: Record<string, string> = {}
  ): Promise<void> {
    plane = new WorkerControlPlane({ logsDir: path.join(dir, 'logs'), ...options })
    server = http.createServer()
    server.on('upgrade', (req, socket, head) => {
      if (refuseConnections) {
        socket.destroy()
        return
      }
      sockets.add(socket as Socket)
      plane.handleUpgrade(req, socket, head)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    worker = spawn(process.execPath, ['--import', 'tsx', path.resolve('src/worker/index.ts')], {
      env: {
        PATH: `${path.join(dir, 'bin')}${path.delimiter}/usr/bin${path.delimiter}/bin`,
        HOME: path.join(dir, 'home'),
        TMPDIR: path.join(dir, 'tmp'),
        GATES: gates,
        CONDUIT_PROCESS_MODE: 'worker',
        CONDUIT_SERVER_URL: `ws://127.0.0.1:${port}/ws/worker`,
        CONDUIT_WORKER_TOKEN: TOKEN,
        CONDUIT_WORKER_ID: WORKER_ID,
        CONDUIT_WORKER_ONE_SHOT: String(oneShot),
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    worker.stdout!.on('data', (d: Buffer) => (output += d))
    worker.stderr!.on('data', (d: Buffer) => (output += d))
    workerExit = new Promise((resolve) => worker.on('exit', (code) => resolve(code)))
  }

  function assign(): {
    exits: string[]
    outcome: { handle?: WorkerHandle; error?: Error }
  } {
    const exits: string[] = []
    const outcome: { handle?: WorkerHandle; error?: Error } = {}
    void plane
      .assignTo(WORKER_ID, SPEC, {
        onEvent: () => {},
        onExit: (status) => {
          exits.push(status)
        },
      })
      .then(
        (handle) => (outcome.handle = handle),
        (error: Error) => (outcome.error = error)
      )
    return { exits, outcome }
  }

  it('keeps a slow clone alive past the assign timeout and completes the run', async () => {
    await start({ assignTimeoutMs: 400 })
    const { exits, outcome } = assign()
    await waitForGate('cloning')
    await new Promise((r) => setTimeout(r, 900))
    expect(outcome).toEqual({})

    openGate('clone-ok')
    await vi.waitFor(() => expect(outcome.handle, output).toBeDefined(), WAIT)
    openGate('claude-ok')
    await vi.waitFor(() => expect(exits).toEqual(['completed']), WAIT)
    expect(await workerExit).toBe(0)
  }, 30_000)

  it('survives a dropped connection mid-clone, including a clone that finishes during the outage', async () => {
    await start({ reconnectTimeoutMs: 20_000 })
    const { exits, outcome } = assign()
    await waitForGate('cloning')

    dropConnections()
    await vi.waitFor(() => expect(plane.connectedWorkerCount).toBe(0), WAIT)
    await vi.waitFor(() => expect(plane.connectedWorkerCount).toBe(1), WAIT)
    expect(outcome).toEqual({})

    refuseConnections = true
    dropConnections()
    await vi.waitFor(() => expect(plane.connectedWorkerCount).toBe(0), WAIT)
    openGate('clone-ok')
    await waitForGate('claude.pid')
    openGate('claude-ok')
    await vi.waitFor(() => expect(output).toMatch(/exited: completed/), WAIT)
    expect(outcome).toEqual({})

    refuseConnections = false
    await vi.waitFor(() => expect(exits, output).toEqual(['completed']), WAIT)
    expect(outcome.handle?.runId).toBe(RUN_ID)
    expect(await workerExit).toBe(0)
    // Probing the CLIs blocks the worker, so reconnecting mid-run must not repeat it.
    expect(fs.readFileSync(path.join(gates, 'version-probes'), 'utf8')).toBe('\n')
  }, 40_000)

  it('reports why preparation failed', async () => {
    await start({})
    const { outcome } = assign()
    openGate('clone-fails')
    openGate('clone-ok')
    await vi.waitFor(() => expect(outcome.error?.message, output).toMatch(/failed to start run .*Remote branch main not found/), WAIT)
    expect(await workerExit).toBe(0)
  }, 30_000)

  it('redacts credentials in the run:exit error frame sent over the wire', async () => {
    const wss = new WebSocketServer({ noServer: true })
    server = http.createServer()
    const receivedExit = new Promise<Extract<WorkerToServerMessage, { type: 'run:exit' }>>((resolve) => {
      wss.on('connection', (ws) => {
        ws.on('message', (data) => {
          const msg = JSON.parse(data.toString()) as WorkerToServerMessage
          if (msg.type === 'worker:hello') {
            ws.send(JSON.stringify({ type: 'run:assign', spec: SPEC, assignId: '1' }))
          } else if (msg.type === 'run:exit') {
            if (msg.sequence !== undefined) {
              ws.send(JSON.stringify({ type: 'run:ack', runId: msg.runId, sequence: msg.sequence }))
            }
            resolve(msg)
          }
        })
      })
    })
    server.on('upgrade', (req, socket, head) => {
      sockets.add(socket as Socket)
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    openGate('clone-fails-with-secrets')
    openGate('clone-ok')
    worker = spawn(process.execPath, ['--import', 'tsx', path.resolve('src/worker/index.ts')], {
      env: {
        PATH: `${path.join(dir, 'bin')}${path.delimiter}/usr/bin${path.delimiter}/bin`,
        HOME: path.join(dir, 'home'),
        TMPDIR: path.join(dir, 'tmp'),
        GATES: gates,
        CONDUIT_PROCESS_MODE: 'worker',
        CONDUIT_SERVER_URL: `ws://127.0.0.1:${port}/ws/worker`,
        CONDUIT_WORKER_TOKEN: TOKEN,
        CONDUIT_WORKER_ID: WORKER_ID,
        CONDUIT_WORKER_ONE_SHOT: 'true',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    worker.stdout!.on('data', (d: Buffer) => (output += d))
    worker.stderr!.on('data', (d: Buffer) => (output += d))
    workerExit = new Promise((resolve) => worker.on('exit', (code) => resolve(code)))

    const exitFrame = await receivedExit
    expect(exitFrame.error).toBeDefined()
    expect(exitFrame.error).not.toContain('ghs_secretToken123')
    expect(exitFrame.error).not.toContain('top-secret-bearer')
    expect(exitFrame.error).not.toContain('top-secret-apikey')
    expect(exitFrame.error).not.toContain('sk-ant-secret999')
    expect(exitFrame.error).toContain('https://***@github.com/org/repo.git')
    expect(await workerExit).toBe(0)
    wss.close()
  }, 30_000)

  it('stops a run cancelled mid-clone at once and exits', async () => {
    await start({})
    const { outcome } = assign()
    await waitForGate('cloning')
    plane.cancelAssignTo(WORKER_ID, new Error('stopped by the user'))
    await vi.waitFor(() => expect(outcome.error?.message).toBe('stopped by the user'))

    // The clone is still blocked: the worker must not wait for it.
    expect(await workerExit).toBe(0)
    expect(output).toMatch(/exited: stopped/)
    expect(gateExists('claude.pid')).toBe(false)
  }, 30_000)

  it('leaves no agent running when a pooled worker finishes a cancelled clone', async () => {
    await start({}, false)
    assign()
    await waitForGate('cloning')
    plane.cancelAssignTo(WORKER_ID, new Error('stopped by the user'))
    await vi.waitFor(() => expect(output).toMatch(/exited: stopped/), WAIT)

    openGate('clone-ok')
    await waitForGate('claude.pid')
    const readPid = (): number => Number(fs.readFileSync(path.join(gates, 'claude.pid'), 'utf8'))
    await vi.waitFor(() => expect(readPid()).toBeGreaterThan(0), WAIT)
    const pid = readPid()
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/), WAIT)
    expect(output).not.toMatch(/exited: (failed|completed)/)
    expect(worker.exitCode).toBeNull()
  }, 30_000)

  it('exits non-zero when a one-shot worker connects but never receives an assignment', async () => {
    await start({}, true, { CONDUIT_WORKER_IDLE_TIMEOUT_MS: '600' })
    await vi.waitFor(() => expect(plane.connectedWorkerCount).toBe(1), WAIT)
    const code = await Promise.race([
      workerExit,
      new Promise<'still-running'>((resolve) => setTimeout(() => resolve('still-running'), 3_000)),
    ])
    expect(code, output).toBe(1)
  }, 15_000)

  it('exits non-zero when a one-shot worker can never connect at all', async () => {
    refuseConnections = true
    await start({}, true, { CONDUIT_WORKER_IDLE_TIMEOUT_MS: '500' })
    const code = await Promise.race([
      workerExit,
      new Promise<'still-running'>((resolve) => setTimeout(() => resolve('still-running'), 3_000)),
    ])
    expect(code, output).toBe(1)
  }, 15_000)

  it('does not exit on the idle limit once a one-shot worker has received an assignment', async () => {
    await start({}, true, { CONDUIT_WORKER_IDLE_TIMEOUT_MS: '1500' })
    const { exits, outcome } = assign()
    await waitForGate('cloning')
    // Hold the clone past the idle limit; the assignment must stay alive.
    await new Promise((r) => setTimeout(r, 2_000))
    expect(worker.exitCode, output).toBeNull()

    openGate('clone-ok')
    await vi.waitFor(() => expect(outcome.handle, output).toBeDefined(), WAIT)
    openGate('claude-ok')
    await vi.waitFor(() => expect(exits).toEqual(['completed']), WAIT)
    expect(await workerExit).toBe(0)
  }, 30_000)

  it('does not apply the one-shot idle limit to a pooled worker', async () => {
    await start({}, false, { CONDUIT_WORKER_IDLE_TIMEOUT_MS: '400' })
    await vi.waitFor(() => expect(plane.connectedWorkerCount).toBe(1), WAIT)
    await new Promise((r) => setTimeout(r, 1_000))
    expect(worker.exitCode, output).toBeNull()
    expect(plane.connectedWorkerCount).toBe(1)
  }, 15_000)
})
