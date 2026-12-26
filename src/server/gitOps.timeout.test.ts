import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { EventEmitter } from 'events'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

// A fake git child that NEVER exits (models a `git` blocked on a lock or a
// credential prompt with no TTY). `kill` records that it was signalled and then
// ends the process, so runGit's timeout path can be observed end-to-end.
class HangingChild extends EventEmitter {
  stdout = new EventEmitter()
  stderr = new EventEmitter()
  killed = false
  kill(_signal?: string): boolean {
    this.killed = true
    return true
  }
}

const children: HangingChild[] = []
vi.mock('child_process', () => ({
  spawn: vi.fn(() => {
    const child = new HangingChild()
    children.push(child)
    return child
  }),
}))

// Route the retry pause through the global timer so fake timers drive it.
vi.mock('timers/promises', () => ({
  setTimeout: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
}))

import { cloneRunWorkspace, runGit } from './gitOps'

describe('runGit timeout', () => {
  beforeEach(() => {
    children.length = 0
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('kills a git process that never exits and rejects with a timeout error', async () => {
    const p = runGit(['worktree', 'remove', '/x'], { timeoutMs: 1000 })
    // Surface the rejection to the fake-timer scheduler without an unhandled reject.
    const settled = p.then(
      () => ({ ok: true as const }),
      (err: Error) => ({ ok: false as const, err })
    )

    await vi.advanceTimersByTimeAsync(1000)

    const outcome = await settled
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.err.message).toMatch(/timed out/i)
    expect(children[0].killed).toBe(true)
  })
})

describe('cloneRunWorkspace time budget', () => {
  let workspace: string
  beforeEach(() => {
    children.length = 0
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'conduit-clone-budget-'))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    fs.rmSync(workspace, { recursive: true, force: true })
  })

  it('gives a clone that timed out only what is left of the budget', async () => {
    const MIN = 60_000
    const KILL_GRACE = 5_000 // these children never report their exit
    const startedAt = Date.now()
    const failure = cloneRunWorkspace('https://example.com/a/b.git', workspace, 'main').then(
      () => undefined,
      (err: Error) => ({ message: err.message, elapsedMs: Date.now() - startedAt })
    )

    await vi.advanceTimersByTimeAsync(10 * MIN + KILL_GRACE)
    expect(children[0].killed).toBe(true)
    // Clearing the directory is real I/O; the clock stands still until the
    // pause before the retry is scheduled.
    while (vi.getTimerCount() === 0) await new Promise((resolve) => setImmediate(resolve))
    await vi.advanceTimersByTimeAsync(5_000)
    expect(children).toHaveLength(2)

    const leftMs = 13 * MIN - (Date.now() - startedAt)
    await vi.advanceTimersByTimeAsync(leftMs - 1)
    expect(children[1].killed).toBe(false)
    await vi.advanceTimersByTimeAsync(1 + KILL_GRACE)
    expect(children[1].killed).toBe(true)

    expect(await failure).toEqual({
      message: expect.stringMatching(/timed out .*\(after 2 attempts\)/),
      elapsedMs: 13 * MIN + KILL_GRACE,
    })
    expect(children).toHaveLength(2)
  })
})
