export type Change = { name: string; kind: 'added' | 'updated' | 'deleted'; added: number; removed: number }

// One tool call the writer model made, as the pane shows it
export type Call = {
  tool: 'save_memory' | 'delete_memory'
  file: string
  why: string
  // written / removed: on disk now. refused: the mod's checks turned it down (see note).
  // conflict: another session changed the file first. unchanged: same text as before.
  // skipped: valid, but another call in the same batch was refused, so none was written.
  outcome: 'written' | 'removed' | 'refused' | 'conflict' | 'unchanged' | 'skipped'
  note?: string
  added: number
  removed: number
}

export type Run = {
  id: string
  at: number
  status: 'classifying' | 'skipped' | 'forking' | 'done' | 'failed'
  reason?: string
  changes: Change[]
  // How the change was drafted: tool calls (2.1.341+), or the old JSON reply
  via?: 'tools' | 'json'
  // Where the notes came from: a side question on the cached conversation (`from`), or `$.model.fork`
  notesVia?: 'from' | 'fork'
  calls?: Call[]
}

declare module 'claude-code' {
  interface PluginState {
    'memory-fork': { runs: Run[]; dismissed: string | null }
  }
}
