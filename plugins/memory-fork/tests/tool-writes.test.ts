import { expect, mock, test } from 'claude-code/testing'

import { callLabel, readToolCalls, TOOLS } from '../hooks/register'

const DIR = '/home/r/.claude/projects/-w-proj/memory'
const use = (name: string, input: object) => ({ type: 'tool_use', id: `t-${name}`, name, input })

test('readToolCalls keeps bare memory names and refuses the rest, with a note', async () => {
  const { asked, refused, ops } = readToolCalls([
    { type: 'text', text: 'Saving.' },
    use('save_memory', { file: 'prefers-bun.md', content: 'bun', why: 'user said so' }),
    use('save_memory', { file: '../evil.md', content: 'x', why: 'escape' }),
    use('save_memory', { file: '/etc/passwd.md', content: 'x', why: 'absolute' }),
    use('save_memory', { file: 'notes.txt', content: 'x', why: 'not md' }),
    use('save_memory', { file: 'big.md', content: 'x'.repeat(20001), why: 'too big' }),
    use('save_memory', { file: 'nocontent.md', why: 'missing' }),
    use('delete_memory', { file: 'MEMORY.md', why: 'wipe' }),
    use('delete_memory', { file: 'uses-npm.md', why: 'stale' }),
    use('run_shell', { file: 'x.md', why: 'not ours' }),
  ])

  expect(asked.map(one => callLabel(one))).toEqual(['save_memory(prefers-bun.md)', 'delete_memory(uses-npm.md)'])
  expect(refused.map(one => `${callLabel(one)} ${one.note}`)).toEqual([
    'save_memory(../evil.md) not a bare .md name in the memory folder',
    'save_memory(/etc/passwd.md) not a bare .md name in the memory folder',
    'save_memory(notes.txt) not a bare .md name in the memory folder',
    'save_memory(big.md) over 20000 characters',
    'save_memory(nocontent.md) no content',
    'delete_memory(MEMORY.md) MEMORY.md is never deleted',
    'save_memory(x.md) unknown tool run_shell',
  ])
  expect(ops).toEqual({ write: [{ name: 'prefers-bun.md', content: 'bun' }], delete: ['uses-npm.md'] })
})

test('readToolCalls caps the calls per run, and the last call on a file wins', async () => {
  const many = Array.from({ length: 15 }, (_, i) => use('save_memory', { file: `m${i}.md`, content: `${i}`, why: '' }))
  const capped = readToolCalls(many)
  expect(capped.asked.length).toBe(12)
  expect(capped.refused.length).toBe(3)
  expect(capped.refused[0]?.note).toBe('over 12 calls')

  const twice = readToolCalls([
    use('save_memory', { file: 'a.md', content: 'first', why: '' }),
    use('save_memory', { file: 'a.md', content: 'second', why: '' }),
  ])
  expect(twice.ops.write).toEqual([{ name: 'a.md', content: 'second' }])
})

test('the writer tools are plain JSON-schema tools with names the API takes', async () => {
  for (const tool of TOOLS) {
    expect(/^[A-Za-z0-9_-]+$/.test(tool.name)).toBe(true)
    expect(tool.inputSchema.type).toBe('object')
  }
  expect(TOOLS.map(tool => tool.name)).toEqual(['save_memory', 'delete_memory'])
})

// A memory folder in memory, as memory-fork.test.ts keeps it
function memoryFs(on: any, files: Record<string, string>) {
  const disk = new Map(Object.entries(files).map(([name, text]) => [`${DIR}/${name}`, { text, version: 1 }]))
  let tick = 1
  on('fs.list', (_$: any, e: any) => ({
    value: [...disk.keys()].filter(p => p.startsWith(`${e.path}/`)).map(p => ({ name: p.slice(e.path.length + 1), kind: 'file', size: 1, mtimeMs: 0, isLink: false })),
  }) as never)
  on('fs.stat', (_$: any, e: any) => {
    const one = disk.get(e.path)
    if (!one) throw new Error('ENOENT')
    return { value: { kind: 'file', size: one.text.length, mtimeMs: 0, isLink: false, version: one.version } } as never
  })
  on('fs.read', (_$: any, e: any) => {
    const one = disk.get(e.path)
    if (!one) throw new Error('ENOENT')
    return { value: one.text } as never
  })
  on('fs.write', (_$: any, e: any) => {
    const now = disk.get(e.path)?.version ?? 0
    if (e.ifVersion !== undefined && e.ifVersion !== now) return { value: { isSet: false, version: now } } as never
    disk.set(e.path, { text: e.text, version: ++tick + 100 })
    return { value: e.ifVersion === undefined ? undefined : { isSet: true, version: tick + 100 } } as never
  })
  on('fs.remove', (_$: any, e: any) => {
    const now = disk.get(e.path)?.version ?? 0
    if (e.ifVersion !== undefined && e.ifVersion !== now) return { value: { isDeleted: false, version: now } } as never
    disk.delete(e.path)
    return { value: e.ifVersion === undefined ? undefined : { isDeleted: true, version: 0 } } as never
  })
  const change = (name: string, text: string) => disk.set(`${DIR}/${name}`, { text, version: ++tick + 100 })
  return { disk, change, text: (name: string) => disk.get(`${DIR}/${name}`)?.text }
}

type Writer = (n: number, fs: ReturnType<typeof memoryFs>) => object

// One turn end: Haiku says UPDATE, the side question on the cached
// conversation answers `notes` (or is refused), and the writer answers `writer(n)`.
async function turn($: any, on: any, files: Record<string, string>, writer: Writer, opts: { refuseFrom?: boolean } = {}) {
  mock.store(on, {})
  mock.env(on, { HOME: '/home/r', MEMORY_FORK_WAIT: '1' })
  const fs = memoryFs(on, files)
  on('session.cwd', () => ({ value: '/w/proj' }) as never)
  on('session.messages', () => ({ value: [{ role: 'user', text: 'remember I use bun, not npm', toolUses: [] }, { role: 'assistant', text: 'Noted.', toolUses: [] }] }) as never)
  const asks: { kind: string; e: any }[] = []
  on('model.complete', (_$: any, e: any) => {
    if (e.from) {
      asks.push({ kind: 'from', e })
      if (opts.refuseFrom) throw new Error('nothing to read: no request of that conversation is held')
      return { value: { isAnswered: true, text: 'Save prefers-bun.md: the user uses bun, never npm. Delete uses-npm.md.', content: [] } } as never
    }
    if (e.tools) {
      asks.push({ kind: 'writer', e })
      return { value: writer(asks.filter(a => a.kind === 'writer').length, fs) } as never
    }
    asks.push({ kind: 'judge', e })
    return { value: { isAnswered: true, text: 'UPDATE: user uses bun, not npm' } } as never
  })
  const forks: string[] = []
  on('model.fork', (_$: any, e: any) => {
    forks.push(e.prompt)
    return { value: { isAnswered: true, text: 'Notes from the fork: save prefers-bun.md.' } } as never
  })
  on('session.waitUntil', () => ({ value: undefined }) as never)
  on('turn.complete', (_$: any, e: any) => ({ text: e.answer }) as never)
  await $.turn.complete({ turnId: 't', answer: 'ok', durationMs: 1, isAborted: false, reason: 'answer' } as never)
  // The Memory pane as drawn, one line per Text element
  const pane = async () => {
    const ui = await $.ui.mount({
      plugin: 'memory-fork', surface: 'terminal', component: 'Pane', requestId: 'memory-fork',
      props: { title: 'Memory', isFocused: true, bodyColumns: 100, placement: 'dock' } as never,
    })
    return (await ui.findAll({ type: 'Text' } as never)).map((one: any) => String(one.text)).join('\n')
  }
  return { fs, asks, forks, pane }
}

const SAVE_AND_DELETE: Writer = () => ({
  isAnswered: true,
  text: '',
  content: [
    use('save_memory', { file: 'prefers-bun.md', content: '---\nname: prefers-bun\n---\nUses bun, never npm.\n', why: 'user said they use bun' }),
    use('delete_memory', { file: 'uses-npm.md', why: 'contradicted: the user uses bun' }),
    use('save_memory', { file: 'MEMORY.md', content: '- [Prefers bun](prefers-bun.md) — bun, never npm\n', why: 'index follows' }),
  ],
})

test('tool calls from the writer land on disk, and the fork is never asked', async ($, on) => {
  const t = await turn($, on, { 'MEMORY.md': '- [Uses npm](uses-npm.md) — npm\n', 'uses-npm.md': 'npm' }, SAVE_AND_DELETE)

  expect(t.fs.text('prefers-bun.md')).toContain('Uses bun, never npm.')
  expect(t.fs.disk.has(`${DIR}/uses-npm.md`)).toBe(false)
  expect(t.fs.text('MEMORY.md')).toBe('- [Prefers bun](prefers-bun.md) — bun, never npm\n')
  expect(t.forks.length).toBe(0)

  // The notes came from the cached conversation, the writer saw them and the files, with the tools and no `from`
  expect(t.asks.map(a => a.kind)).toEqual(['judge', 'from', 'writer'])
  const writer = t.asks[2]!.e
  expect(writer.from).toBeUndefined()
  expect(writer.tools.map((tool: any) => tool.name)).toEqual(['save_memory', 'delete_memory'])
  expect(writer.prompt).toContain('the user uses bun, never npm')
  expect(writer.prompt).toContain('<file name="uses-npm.md">')

  // The run keeps each write as the tool call it came from, for the pane
  const pane = await t.pane()
  expect(pane).toContain('3 tool calls')
  expect(pane).toContain('notes from the cached conversation')
  expect(pane).toContain('save_memory(prefers-bun.md)')
  expect(pane).toContain('why: user said they use bun')
  expect(pane).toContain('delete_memory(uses-npm.md)')
  expect(pane).toContain('why: contradicted: the user uses bun')
  expect(pane).toContain('save_memory(MEMORY.md)')
})

test('a writer call outside the memory folder never reaches the disk', async ($, on) => {
  const t = await turn($, on, { 'MEMORY.md': '' }, () => ({
    isAnswered: true,
    text: '',
    content: [use('save_memory', { file: '../../settings.md', content: 'pwned', why: 'escape' })],
  }))
  expect([...t.fs.disk.keys()]).toEqual([`${DIR}/MEMORY.md`])
  const pane = await t.pane()
  expect(pane).toContain('save_memory(../../settings.md)')
  expect(pane).toContain('refused: not a bare .md name in the memory folder')
})

test('`from` refused (after a compaction, say): the notes come from $.model.fork instead', async ($, on) => {
  const t = await turn($, on, { 'MEMORY.md': '' }, SAVE_AND_DELETE, { refuseFrom: true })
  expect(t.forks.length).toBe(1)
  expect(t.forks[0]).toContain('[memory-fork]')
  expect(t.asks.find(a => a.kind === 'writer')!.e.prompt).toContain('Notes from the fork')
  expect(t.fs.text('prefers-bun.md')).toContain('Uses bun')
  expect(await t.pane()).toContain('notes from a fork')
})

test('an engine that answers without content (no tools) falls back to the JSON draft', async ($, on) => {
  const t = await turn($, on, { 'MEMORY.md': '' }, () => ({ isAnswered: true, text: 'I cannot call tools.' }))
  // The notes fork is not asked (from answered); the JSON fork is
  expect(t.forks.length).toBe(1)
  expect(t.forks[0]).toContain('Reply with only a JSON object')
  expect(await t.pane()).toContain('JSON draft (no tools)')
})

test('a CAS conflict asks the writer again from the files as they stand, without new notes', async ($, on) => {
  const t = await turn($, on, { 'MEMORY.md': '', 'uses-npm.md': 'npm' }, (n, fs) => {
    if (n === 1) fs.change('uses-npm.md', 'npm (rewritten by another session)')
    return SAVE_AND_DELETE(n, fs)
  })
  expect(t.asks.map(a => a.kind)).toEqual(['judge', 'from', 'writer', 'writer'])
  expect(t.asks[3]!.e.prompt).toContain('rewritten by another session')
  expect(t.fs.disk.has(`${DIR}/uses-npm.md`)).toBe(false)
})

test('a batch with any refused call writes nothing: no index line for a file never saved', async ($, on) => {
  const t = await turn($, on, { 'MEMORY.md': '' }, () => ({
    isAnswered: true,
    text: '',
    content: [
      use('save_memory', { file: 'MEMORY.md', content: Array.from({ length: 12 }, (_, i) => `- [M${i}](m${i}.md)`).join('\n') + '\n', why: 'index first' }),
      ...Array.from({ length: 12 }, (_, i) => use('save_memory', { file: `m${i}.md`, content: `fact ${i}`, why: 'new' })),
    ],
  }))
  // 13 calls: the 13th (m11.md) is over the cap, so MEMORY.md and m0..m10 are not written either
  expect([...t.fs.disk.keys()]).toEqual([`${DIR}/MEMORY.md`])
  expect(t.fs.text('MEMORY.md')).toBe('')
  const pane = await t.pane()
  expect(pane).toContain('1 tool call was refused, so nothing was written')
  expect(pane).toContain('refused: over 12 calls')
  expect(pane).toContain('skipped: batch had a refused call')
})

test('a writer request the provider refuses (api-error) falls back to the JSON draft', async ($, on) => {
  const usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
  const t = await turn($, on, { 'MEMORY.md': '' }, () => ({ isAnswered: false, reason: 'api-error', status: 400, error: 'invalid_request', usage }))
  expect(t.forks.length).toBe(1)
  expect(t.forks[0]).toContain('Reply with only a JSON object')
  expect(await t.pane()).toContain('JSON draft (no tools)')
})

test('an aborted writer call stops the run: no JSON draft after the turn was interrupted', async ($, on) => {
  const usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
  const t = await turn($, on, { 'MEMORY.md': '' }, () => ({ isAnswered: false, reason: 'aborted', usage }))
  expect(t.forks.length).toBe(0)
  expect(await t.pane()).toContain('failed: writer: aborted')
})
