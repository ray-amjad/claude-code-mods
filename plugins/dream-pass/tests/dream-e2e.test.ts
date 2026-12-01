import { expect, mock, test } from 'claude-code/testing'

// /dream end to end over an in-memory folder, with a stubbed fork reply
const memo = (d: string) => `---\nname: x\ndescription: ${d}\nmetadata:\n  type: feedback\n---\nbody\n`

// An in-memory folder behind $.fs, with versions and compare-and-set as the
// engine answers them. `meanwhile` runs while the fork drafts: another writer.
function folder(on: any, files: Record<string, string>) {
  const fs = new Map(Object.entries(files).map(([p, text]) => [p, { text, version: 1 }]))
  let tick = 100
  const calls: string[] = []
  const under = (dir: string) => [...fs.keys()].filter((p) => p.startsWith(dir + '/'))
  const children = (dir: string) => {
    const names = new Map<string, string>()
    for (const p of under(dir)) {
      const rest = p.slice(dir.length + 1)
      names.set(rest.split('/')[0]!, rest.includes('/') ? 'dir' : 'file')
    }
    return [...names].map(([name, kind]) => ({ name, kind, mtimeMs: 0, size: 1, isLink: false }))
  }
  on('fs.exists', (_$: unknown, e: any) => ({ value: fs.has(e.path) || under(e.path).length > 0 }))
  on('fs.list', (_$: unknown, e: any) => ({ value: children(e.path) }))
  on('fs.read', (_$: unknown, e: any) => { if (!fs.has(e.path)) throw new Error('ENOENT ' + e.path); return { value: fs.get(e.path)!.text } })
  on('fs.stat', (_$: unknown, e: any) => {
    if (!fs.has(e.path)) throw new Error('ENOENT ' + e.path)
    return { value: { kind: 'file', size: 1, mtimeMs: 0, isLink: false, version: fs.get(e.path)!.version } }
  })
  on('fs.write', (_$: unknown, e: any) => {
    calls.push('write ' + e.path)
    const now = fs.get(e.path)?.version ?? 0
    if (e.ifVersion !== undefined && e.ifVersion !== now) return { value: { isSet: false, version: now } }
    fs.set(e.path, { text: e.text, version: ++tick })
    return { value: e.ifVersion === undefined ? undefined : { isSet: true, version: tick } }
  })
  on('fs.remove', (_$: unknown, e: any) => {
    calls.push('remove ' + e.path)
    const now = fs.get(e.path)?.version ?? 0
    if (e.ifVersion !== undefined && e.ifVersion !== now) return { value: { isDeleted: false, version: now } }
    if (!fs.has(e.path) && under(e.path).length) throw new Error('ENOTEMPTY ' + e.path)
    fs.delete(e.path)
    return { value: e.ifVersion === undefined ? undefined : { isDeleted: true, version: 0 } }
  })
  on('fs.rename', (_$: unknown, e: any) => {
    calls.push('rename ' + e.from + ' ' + e.to)
    const one = fs.get(e.from)
    if (!one) throw new Error('ENOENT ' + e.from)
    fs.delete(e.from)
    fs.set(e.to, { ...one, version: ++tick })
    return { value: undefined }
  })
  let runs = 0
  on('process.run', () => { runs += 1; return { value: { exitCode: 1, stdout: '', stderr: '' } } })
  const change = (path: string, text: string) => fs.set(path, { text, version: ++tick })
  const text = (path: string) => fs.get(path)?.text
  return { fs, calls, change, text, runs: () => runs }
}

function session(on: any, reply: object, meanwhile: () => void = () => {}) {
  mock.env(on, { DREAM_PASS_MEMORY_DIR: '/mem', HOME: '/home/u', DREAM_PASS_SYNC: '1' })
  mock.clock(on, { now: Date.UTC(2026, 11, 1) })
  on('command.run', () => ({}) as never)
  on('session.id', () => ({ value: 's1' }) as never)
  on('session.messages', () => ({ value: [] }) as never)
  on('ui.toast', () => ({ value: undefined }) as never)
  on('model.fork', () => { meanwhile(); return { value: { isAnswered: true, text: JSON.stringify(reply) } } as never })
}

test('a dropped overlapping merge keeps its survivor in the index, links redirected', async ($, on) => {
  const f = folder(on, {
    '/mem/MEMORY.md': '# Feedback\n- [a](a.md) - about a, see [[b]]\n- [b](b.md) - about b\n- [c](c.md) - about c\n',
    '/mem/a.md': memo('a'), '/mem/b.md': memo('b'), '/mem/c.md': memo('c'),
  })
  mock.store(on, {})
  session(on, {
    merged: [{ into: 'a.md', from: ['b.md'], content: memo('a and b') }, { into: 'c.md', from: ['a.md'], content: memo('all') }],
    index: '# Feedback\n- [c](c.md) - everything\n',
  })
  await $.command.run({ command: 'dream', args: '' } as never)
  const index = f.text('/mem/MEMORY.md')
  expect(index).toContain('(a.md)')
  expect(index).not.toContain('[[b]]')
  // Removals are $.fs.remove now: no rm, no PowerShell
  expect(f.fs.has('/mem/b.md')).toBe(false)
  expect(f.runs()).toBe(0)
})

test('CAS conflict: a memory another session changed while the fork drafted is kept, and its new index line stays', async ($, on) => {
  const f = folder(on, {
    '/mem/MEMORY.md': '- [a](a.md) - about a\n- [b](b.md) - about b\n',
    '/mem/a.md': memo('a'), '/mem/b.md': memo('b'),
  })
  mock.store(on, {})
  session(on, {
    rewritten: [{ file: 'a.md', content: memo('a, rewritten by the dream'), why: 'stale' }],
    removed: [{ file: 'b.md', why: 'dead' }],
    index: '- [a](a.md) - a, tidied\n',
  }, () => {
    // memory-fork in a parallel session: a.md updated, a new memory added
    f.change('/mem/a.md', memo('a, from the other session'))
    f.change('/mem/n.md', memo('new'))
    f.change('/mem/MEMORY.md', '- [a](a.md) - about a\n- [b](b.md) - about b\n- [n](n.md) - new\n')
  })
  await $.command.run({ command: 'dream', args: '' } as never)
  expect(f.text('/mem/a.md')).toBe(memo('a, from the other session')) // not clobbered
  expect(f.fs.has('/mem/b.md')).toBe(false) // untouched by the other writer, so the removal went ahead
  const index = f.text('/mem/MEMORY.md')!
  expect(index).toContain('- [a](a.md) - a, tidied')
  expect(index).toContain('(n.md)') // the other session's memory keeps its line
  expect(index).not.toContain('(b.md)')
  // What the dream did not do is in its log
  const log = [...f.fs].find(([p]) => p.endsWith('/DREAM.md'))![1].text
  expect(log).toContain('kept a.md: changed in another session meanwhile')
})

test('a removal of a file changed meanwhile does not happen', async ($, on) => {
  const f = folder(on, { '/mem/MEMORY.md': '- [b](b.md) - about b\n', '/mem/b.md': memo('b') })
  mock.store(on, {})
  session(on, { removed: [{ file: 'b.md', why: 'dead' }], index: '' }, () => f.change('/mem/b.md', memo('b, still alive')))
  await $.command.run({ command: 'dream', args: '' } as never)
  expect(f.text('/mem/b.md')).toBe(memo('b, still alive'))
  expect(f.text('/mem/MEMORY.md')).toContain('(b.md)')
})

test('store CAS: while another session holds the folder, a dream does not start', async ($, on) => {
  const f = folder(on, { '/mem/MEMORY.md': '- [a](a.md) - about a\n', '/mem/a.md': memo('a') })
  mock.store(on, { 'dreaming:/mem': { sid: 'other-session', at: Date.UTC(2026, 11, 1) - 60_000 } })
  let forks = 0
  session(on, { removed: [{ file: 'a.md' }], index: '' }, () => { forks += 1 })
  await $.command.run({ command: 'dream', args: '' } as never)
  expect(forks).toBe(0)
  expect(f.fs.has('/mem/a.md')).toBe(true)
})

test('store CAS: a claim older than the lease is a crashed session\'s, and is taken over, then given up', async ($, on) => {
  const f = folder(on, { '/mem/MEMORY.md': '- [a](a.md) - about a\n', '/mem/a.md': memo('a') })
  mock.store(on, { 'dreaming:/mem': { sid: 'crashed', at: Date.UTC(2026, 11, 1) - 60 * 60_000 } })
  let forks = 0
  session(on, { rewritten: [{ file: 'a.md', content: memo('a2'), why: 'x' }], index: '- [a](a.md) - a2\n' }, () => { forks += 1 })
  await $.command.run({ command: 'dream', args: '' } as never)
  expect(forks).toBe(1)
  expect(f.text('/mem/a.md')).toBe(memo('a2'))
  // Given up at the end: a second dream starts
  await $.command.run({ command: 'dream', args: '' } as never)
  expect(forks).toBe(2)
})

test('undo restores the backup with $.fs and retires it with $.fs.rename: no mv, no rm', async ($, on) => {
  const f = folder(on, { '/mem/MEMORY.md': '- [a](a.md) - about a\n- [b](b.md) - about b\n', '/mem/a.md': memo('a'), '/mem/b.md': memo('b') })
  mock.store(on, {})
  session(on, { merged: [{ into: 'a.md', from: ['b.md'], content: memo('a and b') }], index: '- [a](a.md) - a and b\n' })
  await $.command.run({ command: 'dream', args: '' } as never)
  expect(f.fs.has('/mem/b.md')).toBe(false)
  await $.command.run({ command: 'dream', args: 'undo' } as never)
  expect(f.text('/mem/b.md')).toBe(memo('b'))
  expect(f.text('/mem/a.md')).toBe(memo('a'))
  const backups = [...f.fs.keys()].filter((p) => p.startsWith('/mem/.dream-backup/'))
  expect(backups.length).toBeGreaterThan(0)
  expect(backups.every((p) => p.startsWith('/mem/.dream-backup/undone-'))).toBe(true)
  expect(f.runs()).toBe(0)
})

test('store CAS: the turn counter counts each turn once, and the gate runs every N', async ($, on) => {
  folder(on, { '/mem/MEMORY.md': '- [a](a.md) - about a\n', '/mem/a.md': memo('a') })
  mock.store(on, {})
  mock.env(on, { DREAM_PASS_MEMORY_DIR: '/mem', HOME: '/home/u', DREAM_PASS_SYNC: '1', DREAM_PASS_EVERY: '2' })
  mock.clock(on, { now: Date.UTC(2026, 11, 1) })
  on('session.id', () => ({ value: 's1' }) as never)
  on('session.messages', () => ({ value: [] }) as never)
  let gates = 0
  on('model.complete', () => { gates += 1; return { value: { isAnswered: true, text: 'NO' } } as never })
  on('turn.complete', (_$: any, e: any) => ({ text: e.answer }) as never)
  const end = () => $.turn.complete({ turnId: 't', answer: 'ok', durationMs: 1, isAborted: false, reason: 'answer' } as never)
  await end()
  expect(gates).toBe(0)
  await end()
  expect(gates).toBe(1)
  await end()
  await end()
  expect(gates).toBe(2)
})
