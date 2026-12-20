import { expect, mock, test } from 'claude-code/testing'

// One map per subagent: every few of a subagent's tool calls, the agent itself
// is asked for its map with $.model.complete({ from: { agentId } }), and the pane
// gets a tab for it. When `from` is refused, the pane stays the single map.

const USAGE = { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }
const AGENTS = [
  { id: 'a1', description: 'Review auth module', type: 'Explore', status: 'running', kind: 'local_agent', taskStatus: 'running', label: 'x', startTime: 1, cwd: '/r' },
  { id: 'a2', description: 'Write tests for cart', type: 'general-purpose', status: 'running', kind: 'local_agent', taskStatus: 'running', label: 'y', startTime: 2, cwd: '/r' },
]
const mapOf = (id: string) => JSON.stringify({
  title: `${id} work`,
  nodes: [{ id: 'f', label: `${id}-file.js`, kind: 'file' }, { id: 's', label: `${id} step`, kind: 'step', now: true }],
  edges: [{ from: 'f', to: 's' }],
})

type Ask = { from?: { agentId?: string }; tools?: unknown; schema?: unknown; thinking?: unknown; model?: string; maxTokens?: number; effort?: string; prompt: unknown }

function world(on: any, answer: (ask: Ask) => unknown) {
  const asks: Ask[] = []
  mock.store(on)
  mock.env(on, { DIAGRAM_PANE_SYNC: '1' })
  mock.clock(on)
  on('session.id', () => ({ value: 's1' }))
  on('session.messages', () => ({ value: [{ role: 'user', text: 'review auth and test the cart', toolUses: [] }] }))
  on('ui.panes', () => ({ value: [{ id: 'diagrams', title: 'Diagrams', isPlaced: true }] }))
  on('ui.log', () => ({ value: undefined }))
  on('agent.list', () => ({ value: AGENTS }) as never)
  on('model.complete', async (_$: any, e: Ask) => {
    asks.push(e)
    return { value: await answer(e) } as never
  })
  on('tool.call', { tool: 'Read' }, () => ({ result: 'file text' }) as never)
  return asks
}

const read = ($: any, agentId?: string) => $.tool.call({ tool: 'Read', file_path: '/r/x.js', ...(agentId ? { agentId } : {}) } as never)
const mount = ($: any) => $.ui.mount({
  plugin: 'diagram-pane', surface: 'terminal', component: 'Pane', requestId: 'diagrams',
  props: { title: 'Diagrams', isFocused: true, bodyColumns: 60, placement: 'dock' } as never,
})
const answered = (ask: Ask) => ({ isAnswered: true, text: mapOf(ask.from!.agentId!), content: [], usage: USAGE })

test('every 4 tool calls a subagent draws its own map, and it gets a tab', async ($, on) => {
  const asks = world(on, answered)
  for (let i = 0; i < 4; i++) {
    await read($, 'a1')
    await read($, 'a2')
  }
  expect(asks.map(a => a.from?.agentId).sort()).toEqual(['a1', 'a2'])
  // `from` refuses tools, schema and thinking, and picks the agent's own model
  for (const a of asks) {
    expect(a.tools).toBeUndefined()
    expect(a.schema).toBeUndefined()
    expect(a.thinking).toBeUndefined()
    expect(a.model || undefined).toBeUndefined()
    // The agent's thinking spends from the cap: a small one cut the JSON short live
    expect(a.maxTokens || undefined).toBeUndefined()
    expect(a.effort).toBe('low')
    expect(String(a.prompt)).toContain('diagram pane the user opened')
  }

  const ui = await mount($)
  expect(await ui.find({ key: 'tab:main' })).toBeDefined()
  expect((await ui.find({ key: 'tab:a1' }))?.text).toContain('Review auth module')
  expect((await ui.find({ key: 'tab:a2' }))?.text).toContain('Write tests for')

  // A click opens the agent's tab: its map, drawn by itself
  await ui.press({ key: 'tab:a1' } as never)
  expect(await ui.find({ type: 'Text', text: /AGENT MAP/ } as never)).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /a1-file\.js/ } as never)).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /drawn by the agent itself after 4 tool calls/ } as never)).toBeDefined()
  // Running, the agent's map marks the box it is on
  expect(await ui.find({ type: 'Text', text: /▶ a1 step/ } as never)).toBeDefined()

  // ] moves to the next tab, m back to main
  await ui.press({ key: 'tab-next' } as never)
  expect(await ui.find({ type: 'Text', text: /a2-file\.js/ } as never)).toBeDefined()
  await ui.press({ key: 'tab-next' } as never)
  expect(await ui.find({ type: 'Text', text: /LIVE WORK MAP/ } as never)).toBeDefined()
  await ui.press({ key: 'tab:a2' } as never)
  await ui.press({ key: 'tab:main' } as never)
  expect(await ui.find({ type: 'Text', text: /LIVE WORK MAP/ } as never)).toBeDefined()
})

test('a refused `from` leaves the pane as the single map, with no tabs', async ($, on) => {
  const asks = world(on, () => { throw new Error('from: agent silent since a compaction') })
  for (let i = 0; i < 24; i++) await read($, 'a1')
  // Asked again at the next checks, then given up after 3 refusals in a row
  expect(asks.length).toBe(3)
  const ui = await mount($)
  expect(await ui.find({ key: 'tab:main' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /LIVE WORK MAP/ } as never)).toBeDefined()
})

test('an empty reply gives no tab, and is tried again at the next check', async ($, on) => {
  let n = 0
  const asks = world(on, ask => (n++ ? answered(ask) : { isAnswered: false, reason: 'empty-reply', usage: USAGE }))
  for (let i = 0; i < 4; i++) await read($, 'a2')
  expect(asks.length).toBe(1)
  const ui = await mount($)
  expect(await ui.find({ key: 'tab:a2' })).toBeUndefined()
  for (let i = 0; i < 4; i++) await read($, 'a2')
  expect(asks.length).toBe(2)
  expect(await ui.find({ key: 'tab:a2' })).toBeDefined()
})

test('map draws per agent are capped, and the main loop never asks', async ($, on) => {
  const asks = world(on, answered)
  for (let i = 0; i < 10; i++) await read($)
  expect(asks.length).toBe(0)
  for (let i = 0; i < 60; i++) await read($, 'a1')
  expect(asks.length).toBe(5)
  // An id no agent list names (a workflow agent, an engine fork) gets nothing
  for (let i = 0; i < 8; i++) await read($, 'not-listed')
  expect(asks.length).toBe(5)
})

test('the agent ending its turn draws one last map; diagram_get lists it', async ($, on) => {
  const asks = world(on, answered)
  on('turn.complete', (_$: any, e: any) => ({ text: e.answer }) as never)
  await read($, 'a2')
  await $.turn.complete({ turnId: 't', answer: 'done', durationMs: 1, isAborted: false, reason: 'answer', agentId: 'a2' } as never)
  expect(asks.map(a => a.from?.agentId)).toEqual(['a2'])
  // Nothing new since: a second end asks nothing
  await $.turn.complete({ turnId: 't', answer: 'done', durationMs: 1, isAborted: false, reason: 'answer', agentId: 'a2' } as never)
  expect(asks.length).toBe(1)
  const got = String(((await $.tool.call({ tool: 'mcp__diagram-pane__diagram_get' } as never)) as { result?: unknown }).result)
  expect(got).toContain('## agent a2: "Write tests for cart"')
  expect(got).toContain('f --> s')
})

test('a finished agent\'s map marks no box as now', async ($, on) => {
  world(on, answered)
  AGENTS[0].status = 'completed'
  try {
    for (let i = 0; i < 4; i++) await read($, 'a1')
    const ui = await mount($)
    await ui.press({ key: 'tab:a1' } as never)
    expect(await ui.find({ type: 'Text', text: /a1 step/ } as never)).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /▶ a1 step/ } as never)).toBeUndefined()
  } finally {
    AGENTS[0].status = 'running'
  }
})

test('an agent that ends while its map is being drawn is asked once more', async ($, on) => {
  let release = () => {}
  const held = new Promise<void>(r => (release = r))
  let n = 0
  // The first ask waits until the agent has ended; later ones answer at once
  const asks = world(on, async ask => {
    if (!n++) await held
    return answered(ask)
  })
  on('turn.complete', (_$: any, e: any) => ({ text: e.answer }) as never)
  for (let i = 0; i < 3; i++) await read($, 'a1')
  const first = read($, 'a1')
  await read($, 'a1')
  const end = $.turn.complete({ turnId: 't', answer: 'done', durationMs: 1, isAborted: false, reason: 'answer', agentId: 'a1' } as never)
  release()
  await first
  await end
  expect(asks.length).toBe(2)
  const got = String(((await $.tool.call({ tool: 'mcp__diagram-pane__diagram_get' } as never)) as { result?: unknown }).result)
  expect(got).toContain('after 5 tool calls')
})

const end = ($: any, agentId?: string) =>
  $.turn.complete({ turnId: 't', answer: 'done', durationMs: 1, isAborted: false, reason: 'answer', ...(agentId ? { agentId } : {}) } as never)
const get = async ($: any) => String(((await $.tool.call({ tool: 'mcp__diagram-pane__diagram_get' } as never)) as { result?: unknown }).result)

test('after /clear, a subagent map made before the main turn ends is kept', async ($, on) => {
  let sid = 'A'
  const asks: Ask[] = []
  mock.store(on)
  mock.env(on, { DIAGRAM_PANE_SYNC: '1' })
  mock.clock(on)
  on('session.id', () => ({ value: sid }))
  on('session.messages', () => ({ value: [{ role: 'user', text: 'go', toolUses: [] }] }))
  on('ui.panes', () => ({ value: [{ id: 'diagrams', title: 'Diagrams', isPlaced: true }] }))
  on('ui.log', () => ({ value: undefined }))
  on('agent.list', () => ({ value: AGENTS }) as never)
  on('model.complete', (_$: any, e: Ask) => (asks.push(e), { value: answered(e) }) as never)
  on('tool.call', { tool: 'Read' }, () => ({ result: 'file text' }) as never)
  on('turn.complete', (_$: any, e: any) => ({ text: e.answer }) as never)
  // A main turn in session A, then /clear: session B
  await end($)
  sid = 'B'
  // B's first turn runs a subagent that finishes before the main turn does
  for (let i = 0; i < 4; i++) await read($, 'a1')
  await end($, 'a1')
  expect(asks.length).toBeGreaterThan(0)
  await end($)
  expect(await get($)).toContain('## agent a1: "Review auth module"')
})

test('the end draws again even when no tool call came after the last map', async ($, on) => {
  // The map at call 4 read the request before call 4's result came back
  const asks = world(on, answered)
  on('turn.complete', (_$: any, e: any) => ({ text: e.answer }) as never)
  for (let i = 0; i < 4; i++) await read($, 'a1')
  expect(asks.length).toBe(1)
  await end($, 'a1')
  expect(asks.length).toBe(2)
  // A second end with no new work is not asked again
  await end($, 'a1')
  expect(asks.length).toBe(2)
})

test('an agent that ends while a refused ask is out still gets its end draw', async ($, on) => {
  let release = () => {}
  const held = new Promise<void>(r => (release = r))
  let started = () => {}
  const asking = new Promise<void>(r => (started = r))
  let n = 0
  const asks = world(on, async ask => {
    if (!n++) {
      started()
      await held
      throw new Error('model.complete: nothing to read yet')
    }
    return answered(ask)
  })
  on('turn.complete', (_$: any, e: any) => ({ text: e.answer }) as never)
  for (let i = 0; i < 3; i++) await read($, 'a1')
  const first = read($, 'a1')
  await asking
  const done = end($, 'a1')
  // Let the end hook find the ask out (and queue its draw) before the refusal lands
  await new Promise(r => setTimeout(r, 50))
  release()
  await first
  await done
  expect(asks.length).toBe(2)
  const ui = await mount($)
  expect(await ui.find({ key: 'tab:a1' })).toBeDefined()
})
