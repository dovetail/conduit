import * as fs from 'fs'

/** Raise that outweighs any realistic size difference: half of the memory limit. */
const OOM_SCORE_RAISE = 500
const OOM_SCORE_ADJ_MAX = 1000

/**
 * Make a just-spawned agent CLI, and everything it goes on to spawn, a more
 * likely out-of-memory victim than this process.
 *
 * The kernel kills the largest process by default. When an agent fans out into
 * many small ones, that is the worker itself, and with it goes the only thing
 * that could report what happened. Children inherit the score, and raising it
 * needs no privilege.
 *
 * Best effort: Linux only, and no help where the container sets
 * `memory.oom.group`, which kills every process in it at once.
 */
export function preferAsOomVictim(pid: number | undefined): void {
  if (process.platform !== 'linux' || !pid) return
  const file = `/proc/${pid}/oom_score_adj`
  try {
    const current = Number(fs.readFileSync(file, 'utf8'))
    if (!Number.isInteger(current)) return
    fs.writeFileSync(file, String(Math.min(OOM_SCORE_ADJ_MAX, current + OOM_SCORE_RAISE)))
  } catch {
    // Already exited, or /proc is restricted: the run works the same without it.
  }
}
