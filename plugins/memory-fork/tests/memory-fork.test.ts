import { expect, mock, test } from 'claude-code/testing'

import { diff, isInside, lastExchange, lineDiff, mergeIndex, parseOps, totals } from '../hooks/register'

test('diff names added, updated and deleted memories with their line counts', async () => {
  const before = new Map([['a.md', 'one\ntwo\n'], ['b.md', 'one\ntwo\nthree\n'], ['c.md', 'gone\nalso gone\n']])
  const after = new Map([['a.md', 'one\ntwo\n'], ['b.md', 'one\n2\nthree\nfour\n'], ['d.md', 'new\n']])

  expect(diff(before, after)).toEqual([
    { name: 'b.md', kind: 'updated', added: 2, removed: 1 },
    { name: 'd.md', kind: 'added', added: 1, removed: 0 },
    { name: 'c.md', kind: 'deleted', added: 0, removed: 2 },
  ])
  expect(totals(diff(before, after))).toEqual({ added: 3, removed: 3 })
})

test('lineDiff counts a moved line as one removed and one added', async () => {
  expect(lineDiff('a\nb\nc', 'b\nc\na')).toEqual({ added: 1, removed: 1 })
  expect(lineDiff('', '')).toEqual({ added: 0, removed: 0 })
  expect(lineDiff('same\n', 'same')).toEqual({ added: 0, removed: 0 })
})

test('lastExchange starts at the latest typed prompt', async () => {
  const text = lastExchange([
    { role: 'user', text: 'old prompt', toolUses: [] },
    { role: 'assistant', text: 'old answer', toolUses: [] },
    { role: 'user', text: 'remember I prefer bun', toolUses: [] },
    { role: 'assistant', text: '', toolUses: [{ tool_use_id: 't', tool: 'Read', input: {} }] },
    { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 't', text: 'x', isError: false } as never] },
    { role: 'assistant', text: 'Noted.', toolUses: [] },
  ])

  expect(text).toBe('USER: remember I prefer bun\nTOOL: Read\nASSISTANT: Noted.')
})

test('the main session may not write the memory folder', async ($, on) => {
  mock.env(on, { HOME: '/home/r' })
  on('session.cwd', () => ({ value: '/w/proj' }))
  on('tool.call', () => ({ result: 'written' }) as never)

  const blocked = await $.tool.call({ tool: 'Write', file_path: '/home/r/.claude/projects/-w-proj/memory/x.md', content: 'x' })
  const allowed = await $.tool.call({ tool: 'Write', file_path: '/w/proj/x.md', content: 'x' })

  expect(blocked.deny ?? blocked.text).toContain('memory-fork')
  expect(allowed.deny).toBeUndefined()
})

test('MultiEdit and NotebookEdit into the memory folder are blocked too', async ($, on) => {
  mock.env(on, { HOME: '/home/r' })
  on('session.cwd', () => ({ value: '/w/proj' }))
  on('tool.call', () => ({ result: 'written' }) as never)

  const multi = await $.tool.call({ tool: 'MultiEdit', file_path: '/home/r/.claude/projects/-w-proj/memory/x.md', edits: [] } as never)
  const notebook = await $.tool.call({ tool: 'NotebookEdit', notebook_path: '/home/r/.claude/projects/-w-proj/memory/x.ipynb', new_source: 'x' } as never)
  const allowed = await $.tool.call({ tool: 'MultiEdit', file_path: '/w/proj/x.md', edits: [] } as never)

  expect(multi.deny ?? multi.text).toContain('memory-fork')
  expect(notebook.deny ?? notebook.text).toContain('memory-fork')
  expect(allowed.deny).toBeUndefined()
})

test('parseOps keeps bare memory names and never deletes the index', async () => {
  const ops = parseOps(`Here: {"write": [{"name": "a.md", "content": "x"}, {"name": "../evil.md", "content": "x"}, {"name": "b.txt", "content": "x"}], "delete": ["MEMORY.md", "c.md", "/etc/d.md"]}`)

  expect(ops).toEqual({ write: [{ name: 'a.md', content: 'x' }], delete: ['c.md'] })
})

test('on Windows the memory folder comes from USERPROFILE, and a backslash path is still blocked', async ($, on) => {
  mock.env(on, { USERPROFILE: 'C:\\Users\\User' })
  on('session.cwd', () => ({ value: 'C:\\proj' }))
  on('tool.call', () => ({ result: 'written' }) as never)

  const blocked = await $.tool.call({ tool: 'Write', file_path: 'C:\\Users\\User\\.claude\\projects\\C--proj\\memory\\x.md', content: 'x' })
  const allowed = await $.tool.call({ tool: 'Write', file_path: 'C:\\proj\\x.md', content: 'x' })

  expect(blocked.deny ?? blocked.text).toContain('memory-fork')
  expect(allowed.deny).toBeUndefined()
})

test('isInside takes / or \\ on Windows, and only / elsewhere', async () => {
  const win = 'C:\\Users\\User/.claude/projects/C--proj/memory'
  expect(isInside('C:\\Users\\User\\.claude\\projects\\C--proj\\memory\\a.md', win)).toBe(true)
  expect(isInside('c:/users/user/.claude/projects/C--proj/memory/a.md', win)).toBe(true)
  expect(isInside('C:\\Users\\User\\.claude\\projects\\C--proj\\memory-old\\a.md', win)).toBe(false)
  expect(isInside('/home/r/.claude/projects/-w/memory/a.md', '/home/r/.claude/projects/-w/memory')).toBe(true)
  expect(isInside('/home/r/.claude/projects/-w/memoryx/a.md', '/home/r/.claude/projects/-w/memory')).toBe(false)
})

test('isInside normalises a share path too', async () => {
  expect(isInside('\\\\srv\\share\\.claude\\projects\\p\\memory\\a.md', '//srv/share/.claude/projects/p/memory')).toBe(true)
  expect(isInside('C:\\Users\\U\\.claude\\projects\\p\\memory\\a.md', 'C:/Users/U/.claude/projects/p/memory')).toBe(true)
})

// A memory folder in memory: each file has a version that every write moves,
// and $.fs's compare-and-set answers as the engine's does
function memoryFs(on: any, files: Record<string, string>) {
  const disk = new Map(Object.entries(files).map(([path, text]) => [path, { text, version: 1 }]))
  let tick = 1
  const calls: string[] = []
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
    calls.push(`write ${e.path} ${e.ifVersion}`)
    const now = disk.get(e.path)?.version ?? 0
    if (e.ifVersion !== undefined && e.ifVersion !== now) return { value: { isSet: false, version: now } } as never
    disk.set(e.path, { text: e.text, version: ++tick + 100 })
    return { value: e.ifVersion === undefined ? undefined : { isSet: true, version: tick + 100 } } as never
  })
  on('fs.remove', (_$: any, e: any) => {
    calls.push(`remove ${e.path} ${e.ifVersion}`)
    const now = disk.get(e.path)?.version ?? 0
    if (e.ifVersion !== undefined && e.ifVersion !== now) return { value: { isDeleted: false, version: now } } as never
    disk.delete(e.path)
    return { value: e.ifVersion === undefined ? undefined : { isDeleted: true, version: 0 } } as never
  })
  let runs = 0
  on('process.run', () => { runs += 1; return { value: { exitCode: 0, stdout: '', stderr: '' } } as never })
  // Another writer (a parallel session, a dream pass) changes a file
  const change = (path: string, text: string) => disk.set(path, { text, version: ++tick + 100 })
  return { disk, calls, change, runs: () => runs }
}

const DIR = '/home/r/.claude/projects/-w-proj/memory'

// One turn end through the mod: Haiku says UPDATE, each fork answers the next
// of `drafts`, and `meanwhile(n)` runs as fork n drafts (another writer).
// MEMORY_FORK_WAIT=1 makes the turn hold until the write has landed.
async function turn($: any, on: any, files: Record<string, string>, drafts: object[], meanwhile: (n: number, fs: ReturnType<typeof memoryFs>) => void = () => {}) {
  mock.env(on, { HOME: '/home/r', MEMORY_FORK_WAIT: '1' })
  const fs = memoryFs(on, Object.fromEntries(Object.entries(files).map(([name, text]) => [`${DIR}/${name}`, text])))
  on('session.cwd', () => ({ value: '/w/proj' }) as never)
  on('session.messages', () => ({ value: [{ role: 'user', text: 'remember this', toolUses: [] }, { role: 'assistant', text: 'ok', toolUses: [] }] }) as never)
  on('model.complete', () => ({ value: { isAnswered: true, text: 'UPDATE: the new fact' } }) as never)
  const prompts: string[] = []
  on('model.fork', (_$: any, e: any) => {
    prompts.push(e.prompt)
    meanwhile(prompts.length, fs)
    return { value: { isAnswered: true, text: JSON.stringify(drafts[Math.min(prompts.length, drafts.length) - 1]) } } as never
  })
  const waited: unknown[] = []
  on('session.waitUntil', (_$: any, e: any) => { waited.push(e); return { value: undefined } as never })
  on('turn.complete', (_$: any, e: any) => ({ text: e.answer }) as never)
  await $.turn.complete({ turnId: 't', answer: 'ok', durationMs: 1, isAborted: false, reason: 'answer' } as never)
  const text = (name: string) => fs.disk.get(`${DIR}/${name}`)?.text
  return { fs, prompts, waited, text }
}

test('mergeIndex keeps the other writer\'s lines and applies the fork\'s adds and removals', async () => {
  const base = '- [A](a.md)\n- [B](b.md)\n'
  const ours = '- [A](a.md)\n- [C](c.md)\n' // the fork removed B and added C
  const theirs = '- [A](a.md)\n- [B](b.md)\n- [D](d.md)\n' // another session added D
  expect(mergeIndex(base, ours, theirs)).toBe('- [A](a.md)\n- [D](d.md)\n- [C](c.md)\n')
  // An add the other writer made too comes in once
  expect(mergeIndex('', '- [X](x.md)\n', '- [X](x.md)\n')).toBe('- [X](x.md)\n')
})

test('a write to MEMORY.md that another session beat re-reads, merges and writes again', async ($, on) => {
  const t = await turn($, on, { 'MEMORY.md': '- [A](a.md)\n', 'a.md': 'a' },
    [{ write: [{ name: 'c.md', content: 'c' }, { name: 'MEMORY.md', content: '- [A](a.md)\n- [C](c.md)\n' }], delete: [] }],
    (_n, fs) => fs.change(`${DIR}/MEMORY.md`, '- [A](a.md)\n- [D](d.md)\n')) // another session added its own memory
  expect(t.prompts.length).toBe(1) // the index merges; no second draft
  expect(t.text('MEMORY.md')).toBe('- [A](a.md)\n- [D](d.md)\n- [C](c.md)\n')
  expect(t.text('c.md')).toBe('c')
  expect(t.fs.calls).toContain(`write ${DIR}/c.md 0`) // a new file is created only while absent
})

test('CAS conflict on a memory file: the fork drafts again from the files as they stand, and the index waits', async ($, on) => {
  const t = await turn($, on, { 'MEMORY.md': '- [A](a.md)\n', 'a.md': 'a1' },
    [{ write: [{ name: 'a.md', content: 'a2' }, { name: 'MEMORY.md', content: '- [A](a.md) now a2\n' }], delete: [] }],
    (n, fs) => { if (n === 1) fs.change(`${DIR}/a.md`, 'a1 (theirs)') })
  expect(t.prompts.length).toBe(2)
  expect(t.prompts[1]).toContain('a1 (theirs)') // the second draft saw the other session's file
  expect(t.text('a.md')).toBe('a2')
  expect(t.text('MEMORY.md')).toBe('- [A](a.md) now a2\n')
})

test('a conflict on both drafts leaves the other session\'s files as they are', async ($, on) => {
  const t = await turn($, on, { 'MEMORY.md': '- [A](a.md)\n', 'a.md': 'a1' },
    [{ write: [{ name: 'a.md', content: 'ours' }, { name: 'MEMORY.md', content: '- [A](a.md) ours\n' }], delete: [] }],
    (n, fs) => fs.change(`${DIR}/a.md`, `theirs ${n}`))
  expect(t.prompts.length).toBe(2)
  expect(t.text('a.md')).toBe('theirs 2')
  expect(t.text('MEMORY.md')).toBe('- [A](a.md)\n')
})

test('a removal is $.fs.remove at the version read: no rm, no PowerShell', async ($, on) => {
  const t = await turn($, on, { 'MEMORY.md': '- [A](a.md)\n- [B](b.md)\n', 'a.md': 'a', 'b.md': 'b' },
    [{ write: [{ name: 'MEMORY.md', content: '- [A](a.md)\n' }], delete: ['b.md'] }])
  expect(t.fs.disk.has(`${DIR}/b.md`)).toBe(false)
  expect(t.fs.calls).toContain(`remove ${DIR}/b.md 1`)
  expect(t.fs.runs()).toBe(0)
  expect(t.text('MEMORY.md')).toBe('- [A](a.md)\n')
})

test('a removal of a file another session changed is a conflict: it stays', async ($, on) => {
  const t = await turn($, on, { 'MEMORY.md': '- [B](b.md)\n', 'b.md': 'b' },
    [{ write: [{ name: 'MEMORY.md', content: '' }], delete: ['b.md'] }],
    (_n, fs) => fs.change(`${DIR}/b.md`, 'b, rewritten'))
  expect(t.text('b.md')).toBe('b, rewritten')
  expect(t.text('MEMORY.md')).toBe('- [B](b.md)\n')
})

test('the turn registers its memory work with $.session.waitUntil, so a -p exit waits for it', async ($, on) => {
  const t = await turn($, on, { 'MEMORY.md': '' }, [{ write: [], delete: [] }])
  expect(t.waited.length).toBe(1)
  expect((t.waited[0] as any).label).toBe('memory write')
})
