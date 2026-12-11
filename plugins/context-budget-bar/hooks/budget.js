// context-budget-bar: the sums. Pure functions, no `$`, so the tests can call them.
//
// Everything starts from Claude Code's own /context breakdown
// ($.session.usage({ breakdown })). The one figure the mod estimates itself is
// the single biggest tool result, from its text length (chars / 4), and it is
// labelled `≈` wherever it shows.

/** @typedef {import('claude-code').SessionContextBreakdown} Breakdown */
/** @typedef {{ id: string, label: string, short: string, color: string, tokens: number }} Group */
/** @typedef {{ kind: string, name: string, tokens: number, approx?: boolean, detail?: string, total?: boolean }} Item */

// The groups the bar is made of, in the order it draws them, with their colour.
// Hex colours read the same on a dark and a light theme.
export const GROUPS = [
  { id: 'system', label: 'System prompt', short: 'system', color: '#8a8f98' },
  { id: 'tools', label: 'Built-in tools', short: 'tools', color: '#6c8cd5' },
  { id: 'mcp', label: 'MCP', short: 'MCP', color: '#56c8d8' },
  { id: 'memory', label: 'CLAUDE.md + memory', short: 'memory', color: '#d7875f' },
  { id: 'skills', label: 'Skills', short: 'skills', color: '#e5c07b' },
  { id: 'output', label: 'Tool calls + results', short: 'tool output', color: '#c792ea' },
  { id: 'chat', label: 'Messages + attachments', short: 'messages', color: '#5fd068' },
  { id: 'other', label: 'Other', short: 'other', color: '#7f848e' },
]

// Which group each of Claude Code's rows goes in. Deferred tool schemas, the
// compaction buffer and the free space are not in the window, so not in the bar.
const ROW_GROUP = {
  system_prompt: 'system',
  system_tools: 'tools',
  custom_agents: 'tools', // the Agent tool's list of agents
  mcp_tools: 'mcp',
  mcp_instructions: 'mcp',
  memory_files: 'memory',
  skills: 'skills',
  messages: 'chat', // split into tool output and chat below
}

/**
 * The breakdown as the bar's groups, each with its tokens; groups with none left out.
 * The Messages row is split: the tool calls and their results (Claude Code's own
 * `messageBreakdown` figures), and the rest, the conversation. The split is capped
 * at the row, since the row is reconciled to the API's count and its parts are not.
 * @param {Breakdown} b
 * @returns {Group[]}
 */
export function groupsOf(b) {
  /** @type {Record<string, number>} */
  const sums = {}
  for (const row of b.categories ?? []) {
    if (row.kind !== 'used' || !(row.tokens > 0)) continue
    const g = (row.id && ROW_GROUP[row.id]) || 'other'
    sums[g] = (sums[g] ?? 0) + row.tokens
  }
  const mb = b.messageBreakdown
  if (mb && sums.chat) {
    const output = Math.min(sums.chat, (mb.toolCallTokens ?? 0) + (mb.toolResultTokens ?? 0))
    sums.output = output
    sums.chat -= output
  }
  return GROUPS.filter((g) => sums[g.id] > 0).map((g) => ({ ...g, tokens: sums[g.id] }))
}

/**
 * Each thing in the context that can be named, biggest first: memory files,
 * MCP servers, the skill listing, the single biggest tool result (`approx`), and
 * totals (`total`): the system prompt, the built-in tools, each tool's calls.
 * @param {Breakdown} b
 * @param {Item | null} [biggestResult] the one biggest tool result, from the transcript
 * @returns {Item[]}
 */
export function itemsOf(b, biggestResult = null) {
  /** @type {Item[]} */
  const items = []
  const row = (id) => (b.categories ?? []).find((c) => c.id === id && c.kind === 'used')?.tokens ?? 0
  if (row('system_prompt')) items.push({ kind: 'system', name: 'System prompt', tokens: row('system_prompt'), total: true })
  if (row('system_tools')) items.push({ kind: 'tools', name: 'Built-in tools', tokens: row('system_tools'), total: true })
  /** @type {Record<string, { tokens: number, tools: number }>} */
  const servers = {}
  for (const t of b.mcpTools ?? []) {
    if (t.isLoaded === false) continue // deferred: not in the window until searched for
    const s = (servers[t.serverName] ??= { tokens: 0, tools: 0 })
    s.tokens += t.tokens
    s.tools += 1
  }
  for (const [name, s] of Object.entries(servers)) {
    items.push({ kind: 'mcp', name: 'MCP ' + name, tokens: s.tokens, detail: s.tools + (s.tools === 1 ? ' tool' : ' tools') })
  }
  if (row('mcp_instructions')) items.push({ kind: 'mcp', name: 'MCP server instructions', tokens: row('mcp_instructions'), total: true })
  for (const f of b.memoryFiles ?? []) items.push({ kind: 'memory', name: shortPath(f.path), tokens: f.tokens, detail: f.type })
  if (b.skills?.tokens) items.push({ kind: 'skills', name: 'Skill listing', tokens: b.skills.tokens, detail: b.skills.includedSkills + ' skills' })
  for (const t of b.messageBreakdown?.toolCallsByType ?? []) {
    const tokens = (t.callTokens ?? 0) + (t.resultTokens ?? 0)
    if (tokens > 0) items.push({ kind: 'output', name: 'All ' + t.name + ' calls + results', tokens, total: true })
  }
  if (biggestResult) items.push(biggestResult)
  return items.filter((i) => i.tokens > 0).sort((a, b) => b.tokens - a.tokens)
}

/**
 * The single item the band warns about: the biggest one that is one thing you
 * could remove or shrink (a memory file, an MCP server, one tool result, the
 * skill listing), never a total such as the system prompt or all Read calls.
 * @param {Item[]} items
 */
export function biggestOf(items) {
  return items.find((i) => !i.total) ?? null
}

/**
 * What is counted but not in the window: tool schemas that load on demand
 * (tool search), as Claude Code's `deferred` rows have them.
 * @param {Breakdown} b
 * @returns {{ name: string, tokens: number }[]}
 */
export function deferredOf(b) {
  return (b.categories ?? []).filter((c) => c.kind === 'deferred' && c.tokens > 0).map((c) => ({ name: c.name, tokens: c.tokens }))
}

/**
 * The biggest single tool result in these messages, estimated from its text
 * (chars / 4). Null when there is none.
 * @param {import('claude-code').SessionMessage[]} messages
 * @returns {Item | null}
 */
export function biggestResultOf(messages) {
  /** @type {Item | null} */
  let best = null
  for (const m of messages ?? []) {
    for (const u of m.toolUses ?? []) {
      const len = typeof u.text === 'string' ? u.text.length : 0
      const tokens = Math.round(len / 4)
      if (tokens > 0 && (!best || tokens > best.tokens)) {
        best = { kind: 'output', name: u.tool + ' result', tokens, approx: true, detail: describeInput(u.input) }
      }
    }
  }
  return best
}

// What a tool call was about, in a few words: the file, the command, the pattern
function describeInput(input) {
  if (!input || typeof input !== 'object') return undefined
  const v = input.file_path ?? input.path ?? input.command ?? input.pattern ?? input.url ?? input.query
  return typeof v === 'string' ? cut(shortPath(v), 48) : undefined
}

// /home/me/proj/src/a.ts -> proj/src/a.ts (the last three parts)
export function shortPath(p) {
  const parts = String(p).split(/[\\/]/).filter(Boolean)
  return parts.length > 3 ? '…/' + parts.slice(-3).join('/') : String(p)
}

function cut(s, n) {
  return s.length > n ? s.slice(0, n - 1) + '…' : s
}

// 58390 -> 58k, 7409 -> 7.4k, 950 -> 950
export function fmtTokens(n) {
  if (n >= 1_000_000) return +(n / 1_000_000).toFixed(1) + 'M'
  if (n >= 10_000) return Math.round(n / 1000) + 'k'
  if (n >= 1000) return +(n / 1000).toFixed(1) + 'k'
  return String(Math.round(n))
}

/**
 * How many cells of the bar each group gets. Every group with tokens gets at
 * least one cell while there is room; the rest go by largest remainder, so the
 * cells always add up to `width`.
 * @param {number[]} tokens
 * @param {number} width
 */
export function cells(tokens, width) {
  const total = tokens.reduce((a, b) => a + b, 0)
  if (!total || width <= 0) return tokens.map(() => 0)
  const exact = tokens.map((t) => (t / total) * width)
  const out = exact.map((x) => Math.floor(x))
  let left = width - out.reduce((a, b) => a + b, 0)
  const order = exact.map((x, i) => [x - Math.floor(x), i]).sort((a, b) => b[0] - a[0]).map(([, i]) => i)
  for (const i of order) { if (left <= 0) break; out[i] += 1; left -= 1 }
  // A sliver still shows: take a cell from the widest group for each empty one
  for (let i = 0; i < out.length; i++) {
    if (out[i] > 0 || tokens[i] <= 0) continue
    const widest = out.indexOf(Math.max(...out))
    if (out[widest] > 1) { out[widest] -= 1; out[i] = 1 }
  }
  return out
}
