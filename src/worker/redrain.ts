const WS_OPEN = 1

export interface Redrain {
  /** A frame failed to send: try the spool again shortly. */
  schedule(): void
}

/**
 * Retries spooled frames after a send failed on a connection that stayed up.
 *
 * Normally the next event or a reconnect sends them again, but a run's last
 * frame has no successor: if its write timed out under load, the worker would
 * keep heartbeating a finished run and the server would wait for it forever.
 */
export function createRedrain(opts: {
  delayMs: number
  socket: () => { readyState: number; bufferedAmount: number } | null
  drain: () => void
}): Redrain {
  let timer: NodeJS.Timeout | null = null
  const schedule = (): void => {
    if (timer) return
    timer = setTimeout(() => {
      timer = null
      const socket = opts.socket()
      if (!socket || socket.readyState !== WS_OPEN) return
      // A timed-out write is still buffered; resending now would only add a
      // second copy to a connection that cannot keep up with the first.
      if (socket.bufferedAmount > 0) schedule()
      else opts.drain()
    }, opts.delayMs)
  }
  return { schedule }
}
