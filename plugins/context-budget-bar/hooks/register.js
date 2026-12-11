// context-budget-bar: one stacked bar above the prompt that shows what the
// context window is made of, and a pane that lists the biggest items in it.

import { GROUPS, biggestOf, biggestResultOf, cells, deferredOf, fmtTokens, groupsOf, itemsOf } from './budget.js'

const PANE = 'context-budget'
const DEFAULT_WARN_PCT = 10 // the biggest item turns yellow at this share of the context in use
const DEFAULT_BAR_MAX = 48 // widest the bar gets, in cells
const RECENT_ROWS = 300 // transcript rows searched for the biggest single tool result

const cfg = { warnPct: DEFAULT_WARN_PCT, barMax: DEFAULT_BAR_MAX }
let headless = false
/** @type {import('claude-code').SessionContextBreakdown | null} */
let breakdown = null // Claude Code's /context breakdown, null until read or where the engine has none
/** @type {import('claude-code').SessionContextUsage | null} */
let context = null // the plain fill, the fallback when there is no breakdown
let counted = false // the breakdown came from the token-count API (`full`), not the local estimate
/** @type {import('./budget.js').Item | null} */
let biggestResult = null // the biggest single tool result, estimated from its text
/** @type {Promise<void> | null} */
let running = null // the reads in flight, which later calls join
/** @type {'summary' | 'full' | null} */
let wanted = null // the next read to make; `full` outranks `summary`

function number(value, fallback) {
  const n = parseFloat(value ?? '')
  return Number.isFinite(n) && n > 0 ? n : fallback
}

// Read the breakdown again. `summary` is Claude Code's local estimate and sends
// nothing; `full` counts with the token-count API, as /context does. Calls that
// overlap fold into one more read, so a burst of measurements costs two at most.
// A `full` asked while a read runs is never lost to a `summary`: it outranks
// it, and the caller's promise settles once the full count is in.
function refresh($, detail = 'summary') {
  if (wanted !== 'full') wanted = detail === 'full' ? 'full' : 'summary'
  running ??= drain($).finally(() => { running = null })
  return running
}

async function drain($) {
  let didFull = false
  while (wanted) {
    const detail = wanted
    wanted = null
    // A measurement queued behind a full count would only throw the count away
    if (detail === 'summary' && didFull) continue
    await readOnce($, detail)
    didFull ||= detail === 'full'
  }
}

async function readOnce($, detail) {
  try {
    const usage = await $.session.usage({ breakdown: detail })
    context = usage.context
    breakdown = usage.context.breakdown ?? null
    counted = detail === 'full' && !!breakdown
    biggestResult = await readBiggestResult($)
  } catch {
    // An engine that refuses the breakdown: keep the plain fill, quietly
    try { context = (await $.session.usage()).context; breakdown = null } catch {}
  }
  $.ui.invalidate('ui.render')
}

async function readBiggestResult($) {
  if (!breakdown) return null
  try {
    const found = biggestResultOf(await $.session.messages({ last: RECENT_ROWS }))
    // After a compaction the transcript still has results the window no longer
    // holds: one bigger than all of the conversation is not in it.
    const messages = breakdown.categories.find((c) => c.id === 'messages')?.tokens ?? 0
    return found && found.tokens <= messages ? found : null
  } catch {
    return null
  }
}

// Everything the band and the pane draw, from the last reading
export function snapshot() {
  if (!breakdown) {
    if (!context?.tokens) return null
    return { plain: true, used: context.tokens, window: context.window, percent: context.percent ?? Math.round((context.tokens / context.window) * 100), groups: [], items: [], biggest: null }
  }
  const groups = groupsOf(breakdown)
  const items = itemsOf(breakdown, biggestResult)
  const used = groups.reduce((a, g) => a + g.tokens, 0)
  const biggest = biggestOf(items)
  const share = biggest && used ? Math.round((biggest.tokens / used) * 100) : 0
  return {
    plain: false,
    used,
    window: breakdown.rawMaxTokens,
    percent: breakdown.percentage,
    groups,
    items,
    biggest: biggest ? { ...biggest, share, warn: share >= cfg.warnPct } : null,
  }
}

function tokensText(item) {
  return (item.approx ? '≈' : '') + fmtTokens(item.tokens)
}

export function biggestText(b) {
  return 'biggest: ' + b.name + (b.detail && b.approx ? ' (' + b.detail + ')' : '') + ' ' + tokensText(b) + ' · ' + b.share + '%'
}

// The text /context-budget prints. A command's output is kept with the
// session, off this machine while Remote Control is connected, so a path (a
// memory file's, a tool result's file) goes in only when Claude Code says
// the output stays here (`isPersistedOffBox: false`).
export function asText(s, offBox = breakdown?.isPersistedOffBox !== false) {
  if (!s) return 'No context reading yet: send a message first.'
  const head = 'context ' + fmtTokens(s.used) + ' / ' + fmtTokens(s.window) + ' · ' + s.percent + '%'
  if (s.plain) return head + ' (this Claude Code gives no breakdown)'
  const lines = [head + (counted ? ' (counted)' : ' (Claude Code estimate)')]
  for (const g of s.groups) lines.push('  ' + g.label.padEnd(22) + fmtTokens(g.tokens).padStart(6))
  if (s.biggest) lines.push((s.biggest.warn ? '⚠ ' : '') + biggestText(offBox ? withoutPaths(s.biggest) : s.biggest))
  return lines.join('\n')
}

// The biggest item, named without a path: a memory file by where it loads
// from (`Project memory file`), a tool result by its tool alone
export function withoutPaths(b) {
  if (b.kind === 'memory') return { ...b, name: (b.detail ? b.detail + ' ' : '') + 'memory file' }
  if (b.approx) return { ...b, detail: undefined }
  return b
}

async function openPane($) {
  await refresh($)
  await $.ui.open({ id: PANE, title: 'Context budget', focus: true, closeOnEscape: true }).catch(() => undefined)
}

/**
 * @param {import('claude-code').On} on
 */
export function register(on) {
  on('session.start', async ($, e, next) => {
    // Headless (-p, SDK): nobody sees a band, so do nothing at all
    headless = e.isInteractive === false
    if (headless) return next(e)
    cfg.warnPct = number(await $.env.get('CONTEXT_BUDGET_WARN_PCT'), DEFAULT_WARN_PCT)
    cfg.barMax = Math.round(number(await $.env.get('CONTEXT_BUDGET_BAR_MAX'), DEFAULT_BAR_MAX))
    await $.command.register({ name: 'context-budget', description: 'Show what the context window is made of, biggest items first' })
    await refresh($)
    return next(e)
  })

  // Each pushed measurement where the fill moved: read the breakdown again
  on('session.measure', async ($, e, next) => {
    if (!headless && e.changed?.includes('context')) void refresh($)
    return next(e)
  })

  // A turn can end with no new fill (an interrupt), and a compaction moves everything
  on('turn.complete', async ($, e, next) => {
    if (!headless) void refresh($)
    return next(e)
  })

  on('command.run', { command: 'context-budget' }, async ($) => {
    await openPane($)
    return { text: asText(snapshot()) }
  })

  // The band: our own row above the prompt
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (headless || e.props.hasSurvey) return next(e)
    const s = snapshot()
    if (!s) return next(e)
    const { Box, Text, Button } = $.ui.resolve(e)
    const cols = e.props.bodyColumns
    const figures = ' ' + fmtTokens(s.used) + ' / ' + fmtTokens(s.window) + ' · ' + s.percent + '%'
    const warn = s.biggest ? '  ' + (s.biggest.warn ? '⚠ ' : '') + biggestText(s.biggest) : ''
    const prefix = 'context '
    // The bar takes what is left of the line, up to barMax; the warning goes first
    let width = Math.min(cfg.barMax, cols - 2 - prefix.length - figures.length - warn.length)
    let showWarn = !!warn
    if (width < 12) { showWarn = false; width = Math.min(cfg.barMax, cols - 2 - prefix.length - figures.length) }
    if (width < 4) return next(e)
    const groups = s.plain ? [{ ...GROUPS[GROUPS.length - 1], color: '#8a8f98', tokens: s.used }] : s.groups
    const widths = cells(groups.map((g) => g.tokens), width)
    const bar = groups.map((g, i) => h(Text, { color: g.color }, '█'.repeat(widths[i])))
    const line1 = h(Text, { wrap: 'truncate-end' },
      h(Text, { dimColor: true }, prefix), ...bar, h(Text, {}, figures),
      showWarn ? h(Text, s.biggest.warn ? { color: 'warning' } : { dimColor: true }, warn) : '')
    const rows = [line1]
    if (!e.props.isCollapsed && e.props.maxRows >= 2) {
      const legend = s.plain
        ? [h(Text, { dimColor: true }, 'no breakdown from this Claude Code')]
        : groups.flatMap((g) => [h(Text, { color: g.color }, '■ '), h(Text, { dimColor: true }, g.short + ' ' + fmtTokens(g.tokens) + '  ')])
      rows.push(h(Text, { wrap: 'truncate-end' }, ' '.repeat(prefix.length), ...legend, h(Text, { dimColor: true }, '· click or /context-budget for the list')))
    }
    return /** @type {import('claude-code').RenderElement} */ (
      h(Button, { key: 'open', label: 'Context budget', hotkey: 'b', plain: true, onPress: () => openPane($) },
        h(Box, { flexDirection: 'column' }, ...rows)))
  })

  // The pane: every group, then the biggest items
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const s = snapshot()
    const cols = Math.max(30, e.props.bodyColumns ?? 60)
    if (!s) return h(Text, { dimColor: true }, 'No context reading yet: send a message first.')
    const nameW = Math.min(48, Math.max(16, cols - 26))
    const barW = Math.max(4, cols - nameW - 16)
    const top = Math.max(1, ...s.items.map((i) => i.tokens), ...s.groups.map((g) => g.tokens))
    const pct = (n) => (s.used ? Math.round((n / s.used) * 100) : 0)
    // ■ name ......... 7.4k   13% ▇▇▇▇
    const row = (key, color, name, it) => h(Text, { key, wrap: 'truncate-end' },
      h(Text, { color }, '■ '),
      h(Text, {}, cut(name, nameW).padEnd(nameW)),
      h(Text, {}, tokensText(it).padStart(7)),
      h(Text, { dimColor: true }, (pct(it.tokens) + '%').padStart(5) + ' '),
      h(Text, { color }, '▇'.repeat(Math.max(1, Math.round((it.tokens / top) * barW)))))
    const color = (kind) => GROUPS.find((g) => g.id === kind)?.color ?? '#7f848e'
    const lines = [
      h(Text, { weight: 'bold' }, fmtTokens(s.used) + ' of ' + fmtTokens(s.window) + ' in use · ' + s.percent + '%'),
      h(Text, { dimColor: true, wrap: 'wrap' },
        (counted ? 'Counted with the token-count API, as /context does.' : "Claude Code's own estimate (press c to count exactly).") +
        (breakdown?.autoCompactThreshold ? ' Auto-compacts at ' + fmtTokens(breakdown.autoCompactThreshold) + '.' : '')),
      h(Text, {}, ' '),
      h(Text, { weight: 'bold' }, 'By kind'),
      ...s.groups.map((g) => row('g:' + g.id, g.color, g.label, g)),
      h(Text, {}, ' '),
      h(Text, { weight: 'bold' }, 'Biggest items'),
      ...s.items.slice(0, 12).map((it, i) => row('i:' + i, color(it.kind), it.name + (it.detail ? ' · ' + it.detail : ''), it)),
    ]
    const deferred = breakdown ? deferredOf(breakdown) : []
    if (deferred.length) lines.push(h(Text, {}, ' '), h(Text, { dimColor: true, wrap: 'wrap' }, 'Not in the window, loaded on demand: ' + deferred.map((d) => d.name + ' ' + fmtTokens(d.tokens)).join(', ') + '.'))
    if (s.items.some((i) => i.approx)) lines.push(h(Text, { dimColor: true }, '≈ estimated by the mod from the text (4 characters a token)'))
    if (s.biggest?.warn) lines.push(h(Text, { color: 'warning', wrap: 'wrap' }, '⚠ ' + s.biggest.name + ' is ' + s.biggest.share + '% of the context in use.'))
    return /** @type {import('claude-code').RenderElement} */ (h(Box, { flexDirection: 'column' },
      ...lines,
      h(Box, { flexDirection: 'row', gap: 1, marginTop: 1 },
        h(Button, { key: 'count', label: 'Count exactly', hotkey: 'c', autoFocus: true, onPress: () => refresh($, 'full') }),
        h(Button, { key: 'close', label: 'Close', hotkey: 'x', role: 'dismiss', onPress: () => $.ui.close({ id: PANE }) }))))
  })
}

function cut(s, n) {
  return s.length > n ? s.slice(0, n - 1) + '…' : s
}

