import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { RunSpec, WorkerEventSink } from '../../shared/worker'
import { LocalWorkerFactory } from './localWorker'

vi.mock('timers/promises', () => ({ setTimeout: () => Promise.resolve() }))

const FAKE_CURSOR_AGENT = `#!/bin/sh
cat > /dev/null
exit 0
`

describe('LocalWorkerFactory repo-clone workspace', () => {
  let base: string
  let remoteUrl: string
  let callLog: string
  let runId: string

  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  const leftovers = (): string[] => fs.readdirSync(os.tmpdir()).filter((name) => name.includes(runId))
  const cloneAttempts = (): number => fs.readFileSync(callLog, 'utf8').trim().split('\n').length

  beforeEach(() => {
    vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null')
    runId = `clone-test-${Math.random().toString(36).slice(2)}`
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'local-clone-test-'))
    const src = path.join(base, 'src')
    fs.mkdirSync(src)
    git(src, 'init', '-q', '-b', 'main')
    git(src, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qm', 'one', '--allow-empty')
    git(base, 'clone', '-q', '--bare', src, 'remote.git')
    remoteUrl = `file://${path.join(base, 'remote.git')}`

    callLog = path.join(base, 'clones.log')
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
    const bin = path.join(base, 'bin')
    fs.mkdirSync(bin)
    fs.writeFileSync(
      path.join(bin, 'git'),
      `#!/bin/sh
if [ "$1" = clone ]; then
  echo x >> '${callLog}'
  if [ "$(wc -l < '${callLog}')" -le "$FAKE_CLONE_FAILURES" ]; then
    echo 'fatal: unable to access: Connection reset by peer' >&2
    exit 128
  fi
fi
exec '${realGit}' "$@"
`,
      { mode: 0o755 }
    )
    fs.writeFileSync(path.join(bin, 'cursor-agent'), FAKE_CURSOR_AGENT, { mode: 0o755 })
    vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH}`)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    fs.rmSync(base, { recursive: true, force: true })
  })

  const spec = (defaultBranch: string): RunSpec => ({
    runId,
    agentId: 'agent-1',
    runner: 'cursor',
    prompt: 'go',
    env: {},
    workspace: {
      kind: 'repo-clone',
      repo: { url: remoteUrl, defaultBranch, authorName: 'Conduit', authorEmail: 'c@example.com' },
    },
  })

  it('starts the run when the clone recovers from a network failure', async () => {
    vi.stubEnv('FAKE_CLONE_FAILURES', '1')
    let exited!: () => void
    const exit = new Promise<void>((resolve) => (exited = resolve))
    const sink: WorkerEventSink = { onEvent: () => {}, onExit: () => exited() }

    const handle = await new LocalWorkerFactory({ resumeMaxAttempts: 0 }).startRun(spec('main'), sink)
    await exit

    expect(cloneAttempts()).toBe(2)
    expect(git(handle.workspacePath, 'config', 'user.email')).toBe('c@example.com')
    fs.rmSync(handle.workspacePath, { recursive: true, force: true })
  })

  it.each([
    ['the network never recovers', '99', 'main', /Connection reset by peer \(after 3 attempts\)/, 3],
    ['the branch does not exist', '0', 'nope', /Remote branch nope not found/, 1],
  ])('leaves nothing behind when %s', async (_name, failures, branch, message, attempts) => {
    vi.stubEnv('FAKE_CLONE_FAILURES', failures)
    const sink: WorkerEventSink = { onEvent: () => {}, onExit: () => {} }

    await expect(new LocalWorkerFactory().startRun(spec(branch), sink)).rejects.toThrow(message)

    expect(cloneAttempts()).toBe(attempts)
    expect(leftovers()).toEqual([])
  })
})
