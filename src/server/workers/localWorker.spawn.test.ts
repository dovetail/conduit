import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { RunEventInit } from '../../shared/types'
import type { WorkerExitStatus } from '../../shared/worker'
import { LocalWorkerFactory, type LocalWorkerOptions } from './localWorker'

describe('LocalWorkerFactory CLI process', () => {
  let binDir: string

  beforeEach(() => {
    binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'conduit-fake-cursor-'))
  })

  afterEach(() => {
    fs.rmSync(binDir, { recursive: true, force: true })
  })

  /** Run a shell script in place of `cursor-agent` and wait for the reported exit. */
  async function runCli(script: string, prompt = 'go', opts: LocalWorkerOptions = {}) {
    fs.writeFileSync(path.join(binDir, 'cursor-agent'), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
    const events: RunEventInit[] = []
    let resolve!: (v: { status: WorkerExitStatus; code: number | null | undefined }) => void
    const exit = new Promise<{ status: WorkerExitStatus; code: number | null | undefined }>((r) => (resolve = r))
    await new LocalWorkerFactory({ resumeMaxAttempts: 0, ...opts }).startRun(
      {
        runId: `spawn-test-${Math.random().toString(36).slice(2)}`,
        agentId: 'agent-1',
        runner: 'cursor',
        prompt,
        env: { PATH: `${binDir}${path.delimiter}${process.env.PATH}`, OUT_DIR: binDir },
        workspace: { kind: 'ephemeral' },
      },
      { onEvent: (e) => void events.push(e), onExit: (status, code) => resolve({ status, code }) }
    )
    return { ...(await exit), events }
  }

  // An unhandled stdin error fails the test run: it is an uncaught exception,
  // which in the worker process takes the whole run down.
  it('reports the exit of a CLI that quits before reading its prompt', async () => {
    const result = await runCli('echo "Error: invalid api key" >&2; exec 0<&-; exit 3', 'x'.repeat(1_000_000))
    expect(result).toMatchObject({ status: 'failed', code: 3 })
    expect(result.events.some((e) => e.kind === 'raw' && e.text?.includes('invalid api key'))).toBe(true)
  })

  it('ends the run when the CLI exits but a process it left behind holds its output open', async () => {
    const startedAt = Date.now()
    const result = await runCli('cat >/dev/null; echo last words >&2; sleep 4 & exit 0', 'go', {
      stdioDrainMs: 100,
    })
    expect(result).toMatchObject({ status: 'completed', code: 0 })
    expect(Date.now() - startedAt).toBeLessThan(3_000)
    expect(result.events.some((e) => e.kind === 'raw' && e.text?.includes('last words'))).toBe(true)
  })

  it.runIf(process.platform === 'linux')(
    'makes the CLI and what it spawns the preferred out-of-memory victims, not the worker',
    async () => {
      const own = () => Number(fs.readFileSync('/proc/self/oom_score_adj', 'utf8'))
      const before = own()
      await runCli(
        'cat >/dev/null; cat /proc/self/oom_score_adj > "$OUT_DIR/child"; ' +
          'sh -c \'sh -c "cat /proc/self/oom_score_adj" > "$OUT_DIR/grandchild"\''
      )
      const expected = Math.min(1000, before + 500)
      expect(Number(fs.readFileSync(path.join(binDir, 'child'), 'utf8'))).toBe(expected)
      expect(Number(fs.readFileSync(path.join(binDir, 'grandchild'), 'utf8'))).toBe(expected)
      expect(own()).toBe(before)
    }
  )
})
