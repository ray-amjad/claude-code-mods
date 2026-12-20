// context-budget-bar: when to read the breakdown. Pure (no `$`), so a test can
// drive it microtask by microtask.

/**
 * A reader that folds overlapping requests into as few reads as it can.
 * `summary` is Claude Code's local estimate; `full` counts with the token-count
 * API. A `full` asked while a read runs outranks a `summary` and is never lost:
 * the caller's promise settles once the full count is in. A `summary` queued
 * behind a full count is dropped, since it would only throw the count away.
 * @param {(detail: 'summary' | 'full') => Promise<void>} read
 * @returns {(detail?: 'summary' | 'full') => Promise<void>}
 */
export function reader(read) {
  /** @type {Promise<void> | null} */
  let running = null
  /** @type {'summary' | 'full' | null} */
  let wanted = null

  // `running` is cleared here, in the same step that finds nothing left to
  // read. A `.finally` would clear it a microtask later, and a request in that
  // gap would join a run that has already ended and never be read.
  async function drain() {
    let didFull = false
    try {
      while (wanted) {
        const detail = wanted
        wanted = null
        if (detail === 'summary' && didFull) continue
        try { await read(detail) } catch {}
        didFull ||= detail === 'full'
      }
    } finally {
      running = null
    }
  }

  return function refresh(detail = 'summary') {
    if (wanted !== 'full') wanted = detail === 'full' ? 'full' : 'summary'
    // drain() runs up to its first read before it returns, so `running` is
    // set while that read is pending, and cleared only by drain itself
    running ??= drain()
    return running
  }
}
