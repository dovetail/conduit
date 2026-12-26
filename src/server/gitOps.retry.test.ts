import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  GIT_NETWORK_RETRY_POLICY,
  cloneRunWorkspace,
  fetchRepo,
  isTransientGitNetworkError,
  runGit,
  type GitRetryPolicy,
} from './gitOps'

const FAST: GitRetryPolicy = { ...GIT_NETWORK_RETRY_POLICY, retryDelaysMs: [1, 1] }

describe('isTransientGitNetworkError', () => {
  it.each([
    "fatal: unable to access 'https://github.com/a/b/': SSL connection timeout",
    "fatal: unable to access 'https://github.com/a/b/': Recv failure: Connection reset by peer",
    "fatal: unable to access 'https://github.com/a/b/': Failed to connect to github.com port 443 after 6 ms: Couldn't connect to server",
    "fatal: unable to access 'https://github.com/a/b/': Failed to connect to github.com port 443: Connection refused",
    "fatal: unable to access 'https://github.com/a/b/': Could not resolve host: github.com",
    'ssh: Could not resolve hostname gitlab.com: Temporary failure in name resolution',
    'ssh: connect to host gitlab.com port 22: Connection timed out',
    "fatal: unable to access 'https://github.com/a/b/': The requested URL returned error: 503",
    "fatal: unable to access 'https://github.com/a/b/': The requested URL returned error: 429",
    'error: RPC failed; HTTP 502 curl 22 The requested URL returned error: 502',
    'error: RPC failed; curl 92 HTTP/2 stream 5 was not closed cleanly: CANCEL (err 8)',
    'error: RPC failed; curl 28 Operation too slow. Less than 1 bytes/sec transferred the last 300 seconds',
    'fetch-pack: unexpected disconnect while reading sideband packet\nfatal: early EOF',
    'fatal: the remote end hung up unexpectedly',
    'git clone timed out after 600000ms',
  ])('is true for %s', (message) => {
    expect(isTransientGitNetworkError(message)).toBe(true)
  })

  it.each([
    "fatal: Authentication failed for 'https://github.com/a/b/'",
    "fatal: unable to access 'https://github.com/a/b/': The requested URL returned error: 401",
    "fatal: unable to access 'https://github.com/a/b/': The requested URL returned error: 403",
    'error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403\nfatal: the remote end hung up unexpectedly',
    "remote: Repository not found.\nfatal: repository 'https://github.com/a/b/' not found",
    'warning: Could not find remote branch nope to clone.\nfatal: Remote branch nope not found in upstream origin',
    "fatal: couldn't find remote ref refs/heads/nope",
    'Host key verification failed.\nfatal: Could not read from remote repository.',
    'git@gitlab.com: Permission denied (publickey).\nfatal: the remote end hung up unexpectedly',
    "fatal: unable to access 'https://github.com/a/b/': SSL certificate problem: unable to get local issuer certificate",
    // A full disk kills index-pack, which the fetch side then sees as an early EOF.
    'fatal: write error: No space left on device\nfatal: early EOF\nfatal: fetch-pack: invalid index-pack output',
    'fatal: write error: Disk quota exceeded\nfatal: early EOF',
    'something nobody has seen before',
  ])('is false for %s', (message) => {
    expect(isTransientGitNetworkError(message)).toBe(false)
  })
})

/** A `git` on PATH that fails the first FAKE_GIT_FAILURES network commands with
 *  FAKE_GIT_STDERR and hands everything else to the real git. */
const FLAKY_GIT = (realGit: string): string => `#!/bin/sh
case "$1" in clone|fetch) ;; *) exec '${realGit}' "$@" ;; esac
echo "$@" >> "$FAKE_GIT_LOG"
for last; do :; done
if [ "$1" = clone ]; then ls -A "$last" | wc -l >> "$FAKE_GIT_LOG.dest"; fi
if [ "$(wc -l < "$FAKE_GIT_LOG")" -le "$FAKE_GIT_FAILURES" ]; then
  if [ "$1" = clone ]; then mkdir -p "$last/.git" && echo partial > "$last/.git/partial"; fi
  echo "$FAKE_GIT_STDERR" >&2
  [ -n "$FAKE_GIT_ECHO_ARGS" ] && echo "fatal: unable to access '$FAKE_GIT_ECHO_ARGS': Connection reset by peer" >&2
  exit 128
fi
exec '${realGit}' "$@"
`

describe('retrying network git commands', () => {
  let base: string
  let remoteUrl: string
  let workspace: string
  let log: string
  let env: Record<string, string>

  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  const attempts = (): number => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').length : 0)

  beforeEach(() => {
    vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null')
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'git-retry-test-'))
    const src = path.join(base, 'src')
    fs.mkdirSync(src)
    git(src, 'init', '-q', '-b', 'main')
    git(src, 'config', 'user.name', 'T')
    git(src, 'config', 'user.email', 't@example.com')
    for (const n of ['one', 'two']) {
      fs.writeFileSync(path.join(src, 'file.txt'), n)
      git(src, 'add', '.')
      git(src, 'commit', '-qm', n)
    }
    git(base, 'clone', '-q', '--bare', src, 'remote.git')
    remoteUrl = `file://${path.join(base, 'remote.git')}`
    workspace = path.join(base, 'ws')
    fs.mkdirSync(workspace, { mode: 0o700 })

    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
    const bin = path.join(base, 'bin')
    fs.mkdirSync(bin)
    fs.writeFileSync(path.join(bin, 'git'), FLAKY_GIT(realGit), { mode: 0o755 })
    log = path.join(base, 'calls.log')
    vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH}`)
    env = { FAKE_GIT_LOG: log, FAKE_GIT_FAILURES: '0', FAKE_GIT_STDERR: '' }
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    fs.rmSync(base, { recursive: true, force: true })
  })

  it('clones a workspace the agent can branch, push, fetch and compare in after network failures', async () => {
    env.FAKE_GIT_FAILURES = '2'
    env.FAKE_GIT_STDERR = 'fatal: the remote end hung up unexpectedly'
    vi.stubEnv('FAKE_GIT_LOG', log)
    vi.stubEnv('FAKE_GIT_FAILURES', '2')
    await cloneRunWorkspace(remoteUrl, workspace, 'main', { env }, FAST)

    expect(attempts()).toBe(3)
    // Every attempt started from an empty destination.
    expect(fs.readFileSync(`${log}.dest`, 'utf8').trim().split(/\s+/)).toEqual(['0', '0', '0'])
    expect(fs.existsSync(path.join(workspace, '.git', 'partial'))).toBe(false)
    // The checkout's config holds the clone token, so the directory stays private.
    expect(fs.statSync(workspace).mode & 0o777).toBe(0o700)

    expect(git(workspace, 'rev-list', '--count', 'HEAD')).toBe('1')
    git(workspace, 'config', 'user.name', 'T')
    git(workspace, 'config', 'user.email', 't@example.com')
    git(workspace, 'checkout', '-qb', 'feature')
    fs.writeFileSync(path.join(workspace, 'new.txt'), 'x')
    git(workspace, 'add', '.')
    git(workspace, 'commit', '-qm', 'change')
    git(workspace, 'push', '-q', 'origin', 'feature')
    git(workspace, 'fetch', '-q', 'origin')
    expect(git(workspace, 'diff', '--name-only', 'origin/main...HEAD')).toBe('new.txt')
  })

  it('gives up after a bounded number of attempts and says how many', async () => {
    env.FAKE_GIT_FAILURES = '99'
    env.FAKE_GIT_STDERR = 'fatal: early EOF'
    await expect(cloneRunWorkspace(remoteUrl, workspace, 'main', { env }, FAST)).rejects.toThrow(
      /git clone failed \(exit 128\): fatal: early EOF \(after 3 attempts\)/
    )
    expect(attempts()).toBe(3)
  })

  it.each([
    "fatal: Authentication failed for 'https://github.com/a/b/'",
    'fatal: Remote branch nope not found in upstream origin',
    'fatal: write error: No space left on device',
  ])('does not retry a permanent failure: %s', async (stderr) => {
    env.FAKE_GIT_FAILURES = '99'
    env.FAKE_GIT_STDERR = stderr
    await expect(cloneRunWorkspace(remoteUrl, workspace, 'main', { env }, FAST)).rejects.toThrow(stderr)
    expect(attempts()).toBe(1)
  })

  it('stops as soon as a retry hits a permanent failure', async () => {
    env.FAKE_GIT_FAILURES = '1'
    env.FAKE_GIT_STDERR = 'fatal: early EOF'
    await expect(cloneRunWorkspace(remoteUrl, workspace, 'no-such-branch', { env }, FAST)).rejects.toThrow(
      /Remote branch no-such-branch not found/
    )
    expect(attempts()).toBe(2)
  })

  it('keeps the token out of the retry log and the final error', async () => {
    const warn = vi.mocked(console.warn)
    env.FAKE_GIT_FAILURES = '99'
    env.FAKE_GIT_ECHO_ARGS = 'https://x-access-token:ghs_supersecret@example.com/a/b.git'
    const err = (await cloneRunWorkspace(
      'https://example.com/a/b.git',
      workspace,
      'main',
      { token: 'ghs_supersecret', env },
      FAST
    ).catch((e) => e)) as Error

    // The clone really was given the token, so its absence below is redaction.
    expect(fs.readFileSync(log, 'utf8')).toContain('ghs_supersecret')
    expect(err.message).toContain('https://***@example.com/a/b.git')
    expect(warn).toHaveBeenCalledTimes(2)
    const said = [err.message, String((err.cause as Error).message), ...warn.mock.calls.flat().map(String)].join('\n')
    expect(said).not.toContain('ghs_supersecret')
  })

  it('advances a bare clone when a fetch recovers from a network failure', async () => {
    vi.stubEnv('FAKE_GIT_LOG', log)
    vi.stubEnv('FAKE_GIT_FAILURES', '0')
    const clone = path.join(base, 'mirror.git')
    git(base, 'clone', '-q', '--bare', remoteUrl, clone)
    const src = path.join(base, 'src')
    git(src, 'commit', '-qm', 'three', '--allow-empty')
    git(src, 'push', '-q', path.join(base, 'remote.git'), 'main')
    fs.rmSync(log, { force: true })
    env.FAKE_GIT_FAILURES = '1'
    env.FAKE_GIT_STDERR = "fatal: unable to access 'https://github.com/a/b/': SSL connection timeout"
    await fetchRepo(clone, remoteUrl, 'main', { env }, FAST)

    expect(attempts()).toBe(2)
    expect(git(clone, 'rev-parse', 'main')).toBe(git(src, 'rev-parse', 'main'))
  })

  it('still fails a fetch when the network stays down', async () => {
    env.FAKE_GIT_FAILURES = '99'
    env.FAKE_GIT_STDERR = 'fatal: Recv failure: Connection reset by peer'
    await expect(
      fetchRepo(path.join(base, 'remote.git'), remoteUrl, 'main', { env }, FAST)
    ).rejects.toThrow(/git fetch failed .*Connection reset by peer \(after 3 attempts\)/)
  })
})

describe('runGit killProcessGroup', () => {
  // git hands the transfer to helper processes; one left alive after a timeout
  // would keep writing into the directory the next attempt is about to use.
  it("takes git's helper processes down with it on timeout", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'git-group-test-'))
    try {
      const pidFile = path.join(base, 'helper.pid')
      fs.writeFileSync(path.join(base, 'git'), `#!/bin/sh\nsleep 60 &\necho $! > '${pidFile}'\nwait\n`, { mode: 0o755 })
      await expect(
        runGit(['clone'], {
          env: { PATH: `${base}${path.delimiter}${process.env.PATH}` },
          timeoutMs: 1000,
          killProcessGroup: true,
        })
      ).rejects.toThrow(/timed out after 1000ms/)
      const helper = Number(fs.readFileSync(pidFile, 'utf8'))
      await vi.waitFor(() => expect(isRunning(helper)).toBe(false))
    } finally {
      fs.rmSync(base, { recursive: true, force: true })
    }
  })
})

/** False for an exited process, including a zombie nobody has reaped yet. */
function isRunning(pid: number): boolean {
  try {
    return !execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim().startsWith('Z')
  } catch {
    return false
  }
}
