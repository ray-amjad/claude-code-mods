import { expect, mock, test } from 'claude-code/testing'

import { reader } from '../hooks/reader'
import { biggestOf, biggestResultOf, cells, deferredOf, fmtTokens, groupsOf, itemsOf, shortPath } from '../hooks/budget'

// A breakdown shaped like the one 2.1.341 returned for the demo session
const ROW = (id: string, tokens: number, kind = 'used') => ({ id, name: id, tokens, color: 'inactive', isDeferred: kind === 'deferred', kind })
function breakdown(over: Record<string, unknown> = {}) {
  return {
    categories: [
      ROW('system_prompt', 3500), ROW('system_tools', 9700), ROW('mcp_tools', 7300), ROW('mcp_instructions', 1000),
      ROW('mcp_tools_deferred', 26_000, 'deferred'), ROW('memory_files', 8200), ROW('skills', 2300), ROW('messages', 27_000),
      ROW('autocompact_buffer', 33_000, 'buffer'), ROW('free_space', 300_000, 'free'),
    ],
    totalTokens: 59_000, maxTokens: 400_000, rawMaxTokens: 400_000, percentage: 15, model: 'claude-haiku-5-5',
    memoryFiles: [{ path: '/home/me/demo/budget/CLAUDE.md', type: 'Project', tokens: 8200 }],
    mcpTools: [
      { name: 'mcp__warehouse__a', serverName: 'warehouse', tokens: 4000, isLoaded: true },
      { name: 'mcp__warehouse__b', serverName: 'warehouse', tokens: 3300, isLoaded: true },
      { name: 'mcp__big__c', serverName: 'big', tokens: 26_000, isLoaded: false },
    ],
    agents: [], skills: { totalSkills: 14, includedSkills: 14, tokens: 2300, skillFrontmatter: [] },
    isAutoCompactEnabled: true, autoCompactThreshold: 367_000, apiUsage: null,
    messageBreakdown: {
      toolCallTokens: 40, toolResultTokens: 10_000, attachmentTokens: 37_000, assistantMessageTokens: 200, userMessageTokens: 30,
      redirectedContextTokens: 0, unattributedTokens: 0, toolCallsByType: [{ name: 'Read', callTokens: 40, resultTokens: 10_000 }], attachmentsByType: [],
    },
    ...over,
  } as any
}

test('the rows become the bar groups; Messages is split into tool output and the rest', async () => {
  const g = groupsOf(breakdown())
  expect(g.map((x) => [x.id, x.tokens])).toEqual([
    ['system', 3500], ['tools', 9700], ['mcp', 8300], ['memory', 8200], ['skills', 2300], ['output', 10_040], ['chat', 16_960],
  ])
  // Deferred schemas, the buffer and the free space are not in the window
  expect(g.reduce((a, x) => a + x.tokens, 0)).toBe(59_000)
})

test('tool output is capped at the Messages row it is part of', async () => {
  const b = breakdown()
  b.categories.find((c: any) => c.id === 'messages').tokens = 6000
  const g = groupsOf(b)
  expect(g.find((x) => x.id === 'output')?.tokens).toBe(6000)
  expect(g.find((x) => x.id === 'chat')).toBeUndefined()
})

test('a row this build does not know goes in Other; no messageBreakdown keeps Messages whole', async () => {
  const b = breakdown({ messageBreakdown: undefined })
  b.categories.push({ name: 'Something new', tokens: 500, color: 'inactive', isDeferred: false, kind: 'used' })
  const g = groupsOf(b)
  expect(g.find((x) => x.id === 'chat')?.tokens).toBe(27_000)
  expect(g.find((x) => x.id === 'other')?.tokens).toBe(500)
})

test('items: MCP tools add up per server, deferred ones left out; the warning never names a total', async () => {
  const items = itemsOf(breakdown())
  expect(items.find((i) => i.name === 'MCP warehouse')).toEqual({ kind: 'mcp', name: 'MCP warehouse', tokens: 7300, detail: '2 tools' })
  expect(items.find((i) => i.name === 'MCP big')).toBeUndefined()
  // All Read calls (10k) and the built-in tools (9.7k) are bigger, but they are totals
  expect(items[0].name).toBe('All Read calls + results')
  expect(biggestOf(items)?.name).toBe('…/demo/budget/CLAUDE.md')
  // One huge tool result wins over the CLAUDE.md
  const big = { kind: 'output', name: 'Read result', tokens: 9000, approx: true, detail: 'src/server.log' }
  expect(biggestOf(itemsOf(breakdown(), big))).toEqual(big)
})

test('the biggest single tool result is estimated from its text, 4 characters a token', async () => {
  const messages = [
    { role: 'assistant', text: '', toolUses: [{ tool_use_id: '1', tool: 'Read', input: { file_path: '/home/me/demo/budget/src/server.log' }, text: 'x'.repeat(40_000) }] },
    { role: 'assistant', text: '', toolUses: [{ tool_use_id: '2', tool: 'Bash', input: { command: 'ls' }, text: 'x'.repeat(400) }] },
    { role: 'user', text: 'hi', toolUses: [] },
  ] as any
  expect(biggestResultOf(messages)).toEqual({ kind: 'output', name: 'Read result', tokens: 10_000, approx: true, detail: '…/budget/src/server.log' })
  expect(biggestResultOf([])).toBe(null)
})

test('cells always add up to the width, and a sliver still gets one', async () => {
  expect(cells([50, 30, 20], 10)).toEqual([5, 3, 2])
  const c = cells([10_000, 10, 5000], 20)
  expect(c.reduce((a, b) => a + b, 0)).toBe(20)
  expect(c[1]).toBe(1)
  expect(cells([], 10)).toEqual([])
  expect(cells([0, 0], 10)).toEqual([0, 0])
})

test('numbers and paths read short', async () => {
  expect(fmtTokens(58_390)).toBe('58k')
  expect(fmtTokens(7409)).toBe('7.4k')
  expect(fmtTokens(950)).toBe('950')
  expect(fmtTokens(1_000_000)).toBe('1M')
  expect(shortPath('/home/me/demo/budget/CLAUDE.md')).toBe('…/demo/budget/CLAUDE.md')
  expect(shortPath('CLAUDE.md')).toBe('CLAUDE.md')
  expect(deferredOf(breakdown())).toEqual([{ name: 'mcp_tools_deferred', tokens: 26_000 }])
})

// The hooks, against a session that answers with a breakdown

const BAND = { plugin: 'context-budget-bar', surface: 'terminal', component: 'AbovePrompt', props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 150, scroll: { offset: 0, bodyRows: 10 } } } as any
const PANE = { plugin: 'context-budget-bar', surface: 'terminal', component: 'Pane', requestId: 'context-budget', props: { title: 'Context budget', isFocused: true, bodyColumns: 70, placement: 'dock', scroll: { offset: 0, bodyRows: 40 } } } as any

async function start($: any, on: any, opts: { breakdown?: any, refuse?: boolean, interactive?: boolean, messages?: any[], hold?: (detail: string) => Promise<void> | undefined } = {}) {
  mock.store(on, {})
  mock.env(on, {})
  const asked: any[] = []
  const opened: any[] = []
  let commands = 0
  on('session.start', (_$: any, e: any) => ({ cwd: e.cwd }))
  on('command.register', () => { commands += 1; return { value: undefined } as never })
  on('ui.render', () => ({ type: 'Text', children: [''] }) as never)
  on('ui.open', (_$: any, e: any) => { opened.push(e); return { value: { isPlaced: true } } as never })
  on('session.messages', () => ({ value: opts.messages ?? [] }) as never)
  on('command.run', () => ({ text: '' }) as never)
  on('session.measure', (_$: any, e: any) => ({ changed: e.changed }) as never)
  on('session.usage', async (_$: any, e: any) => {
    asked.push(e?.breakdown)
    await opts.hold?.(e?.breakdown)
    if (e?.breakdown && opts.refuse) throw new Error('no breakdown here')
    const context: any = { tokens: 58_390, window: 1_000_000, percent: 6 }
    if (e?.breakdown && opts.breakdown !== null) context.breakdown = opts.breakdown ?? breakdown()
    return { value: { startedAt: 0, context, rateLimits: [] } } as never
  })
  await $.session.start({ cwd: '/nowhere', surface: 'terminal', isInteractive: opts.interactive ?? true })
  return { asked, opened, commands: () => commands }
}
async function band($: any) {
  const ui = await $.ui.mount(BAND)
  return String((await ui.find({ type: 'Text', text: /context/ } as any))?.text ?? '')
}

test('the band shows the totals, the legend and the biggest item, from Claude Code\'s own breakdown', async ($: any, on) => {
  const s = await start($, on)
  expect(s.asked[0]).toBe('summary') // the local estimate: it sends nothing
  const text = await band($)
  expect(text).toContain('59k / 400k · 15%')
  expect(text).toContain('⚠ biggest: …/demo/budget/CLAUDE.md 8.2k · 14%')
  const ui = await $.ui.mount(BAND)
  expect(String((await ui.find({ type: 'Text', text: /■ / } as any))?.text)).toContain('MCP 8.3k')
})

test('a huge tool result is the warning, marked ≈', async ($: any, on) => {
  await start($, on, { messages: [{ role: 'assistant', text: '', toolUses: [{ tool_use_id: '1', tool: 'Read', input: { file_path: 'src/server.log' }, text: 'x'.repeat(40_000) }] }] })
  expect(await band($)).toContain('biggest: Read result (src/server.log) ≈10k · 17%')
})

test('an engine that refuses the breakdown: the plain fill, quietly', async ($: any, on) => {
  await start($, on, { refuse: true })
  const text = await band($)
  expect(text).toContain('58k / 1M · 6%')
  expect(text).not.toContain('biggest')
})

test('an engine with no breakdown field: the plain fill too', async ($: any, on) => {
  await start($, on, { breakdown: null })
  expect(await band($)).toContain('58k / 1M · 6%')
})

test('/context-budget opens the pane, which lists the biggest items; Count exactly asks for a full count', async ($: any, on) => {
  const s = await start($, on)
  const r: any = await $.command.run({ command: 'context-budget', args: '' } as any)
  expect(s.opened.map((o) => o.id)).toEqual(['context-budget'])
  // No isPersistedOffBox: the output may be stored off the machine, so no path
  expect(String(r.text)).toContain('⚠ biggest: Project memory file 8.2k')
  expect(String(r.text)).not.toContain('demo/budget')
  const pane = await $.ui.mount(PANE)
  expect(await pane.find({ type: 'Text', text: /Biggest items/ } as any)).toBeDefined()
  expect(await pane.find({ type: 'Text', text: /MCP warehouse · 2 tools/ } as any)).toBeDefined()
  expect(await pane.find({ type: 'Text', text: /loaded on demand: mcp_tools_deferred 26k/ } as any)).toBeDefined()
  await pane.press({ key: 'count' })
  expect(s.asked.at(-1)).toBe('full')
  expect(await pane.find({ type: 'Text', text: /Counted with the token-count API/ } as any)).toBeDefined()
})

test('a click on the band opens the pane', async ($: any, on) => {
  const s = await start($, on)
  const ui = await $.ui.mount(BAND)
  await ui.press({ key: 'open' })
  expect(s.opened.map((o) => o.id)).toEqual(['context-budget'])
})

test('headless: no command and no reading', async ($: any, on) => {
  const s = await start($, on, { interactive: false })
  expect(s.commands()).toBe(0)
  expect(s.asked).toEqual([])
})

// Positive control for the test above
test('interactive: the command and one reading', async ($: any, on) => {
  const s = await start($, on)
  expect(s.commands()).toBe(1)
  expect(s.asked).toEqual(['summary'])
})

test('/context-budget names the memory file by path only when its output stays on this machine', async ($: any, on) => {
  await start($, on, { breakdown: breakdown({ isPersistedOffBox: false }) })
  const r: any = await $.command.run({ command: 'context-budget', args: '' } as any)
  expect(String(r.text)).toContain('⚠ biggest: …/demo/budget/CLAUDE.md 8.2k')
})

test('/context-budget leaves a tool result\'s file out while Remote Control keeps the output', async ($: any, on) => {
  await start($, on, {
    breakdown: breakdown({ isPersistedOffBox: true }),
    messages: [{ role: 'assistant', text: '', toolUses: [{ tool_use_id: '1', tool: 'Read', input: { file_path: '/home/me/secret-client/notes.txt' }, text: 'x'.repeat(40_000) }] }],
  })
  const r: any = await $.command.run({ command: 'context-budget', args: '' } as any)
  expect(String(r.text)).toContain('biggest: Read result ≈10k')
  expect(String(r.text)).not.toContain('secret-client')
  // The band is drawn here, not stored: it keeps the file
  expect(await band($)).toContain('Read result (…/me/secret-client/notes.txt)')
})

test('Count exactly pressed while a measurement is being read still counts in full', async ($: any, on) => {
  let release: () => void = () => {}
  let holding = false
  const s = await start($, on, { hold: (detail) => (holding && detail === 'summary' ? new Promise<void>((r) => { release = r }) : undefined) })
  const pane = await $.ui.mount(PANE)
  holding = true
  // A measurement starts a summary read that has not answered yet
  await $.session.measure({ context: { tokens: 60_000, window: 1_000_000 }, rateLimits: [], changed: ['context'] } as any)
  expect(s.asked.at(-1)).toBe('summary')
  holding = false
  const press = pane.press({ key: 'count' })
  release()
  await press
  expect(s.asked.at(-1)).toBe('full')
  expect(await pane.find({ type: 'Text', text: /Counted with the token-count API/ } as any)).toBeDefined()
  // and a summary queued behind it does not throw the count away
  expect(s.asked.filter((d) => d === 'full').length).toBe(1)
})


// Codex round 2: a request that arrives after the last read finished, while the
// reader is still clearing up, must start its own read, not join the finished
// one. Sweep the arrival over every microtask around the end of a read.
test('a full count asked just as a read finishes still runs', async () => {
  const tick = async (n: number) => { for (let i = 0; i < n; i++) await Promise.resolve() }
  for (let k = 0; k < 20; k++) {
    const calls: string[] = []
    const refresh = reader(async (d) => { calls.push(d); await tick(2) })
    void refresh('summary')
    await tick(k)
    await refresh('full')
    expect([k, calls]).toEqual([k, ['summary', 'full']])
  }
})

test('the reader folds a burst into two reads, and a full outranks summaries', async () => {
  const calls: string[] = []
  const refresh = reader(async (d) => { calls.push(d); await Promise.resolve() })
  await Promise.all([refresh(), refresh(), refresh(), refresh()])
  expect(calls).toEqual(['summary', 'summary'])
  calls.length = 0
  await Promise.all([refresh(), refresh('full'), refresh()])
  // the second summary would throw the full count away: dropped
  expect(calls).toEqual(['summary', 'full'])
})
