import { expect, mock, test } from 'claude-code/testing'

import { causeText, handoffPath, lastLines, missText, newMiss, pickAction, tailCommand } from '../hooks/register'

test('the band draws one line', async ($, on) => {
  on('clock.now', () => ({ value: 1_000_000 }))
  on('ui.render', () => ({ type: 'Text', children: [''] }) as never)
  const ui = await $.ui.mount({ plugin: 'cache-clock', surface: 'terminal', component: 'AbovePrompt', props: { hasSurvey: false, isWorking: false, maxRows: 10, bodyColumns: 120, scroll: { offset: 0, bodyRows: 10 } } } as any)
  expect(await ui.find({ type: 'Text', text: /cache/ } as any)).toBeDefined()
})

const BAND = { plugin: 'cache-clock', surface: 'terminal', component: 'AbovePrompt', props: { hasSurvey: false, isWorking: false, maxRows: 10, bodyColumns: 120, scroll: { offset: 0, bodyRows: 10 } } } as any
const MIN = 60_000
// The band's first piece: '◷ cache 10:00 left'
async function cachePiece($: any) {
  const text = (await (await $.ui.mount(BAND)).find({ type: 'Text', text: /◷/ } as any))?.text
  return String(text).split('  ·  ')[0]
}

for (const [command, args] of [['recap', ''], ['btw', 'what word did you reply with?']]) {
  test(`/${command} restarts the main cache clock, though no turn.step fires for it (#15)`, async ($, on) => {
    let now = 1_000_000
    on('clock.now', () => ({ value: now }))
    on('ui.render', () => ({ type: 'Text', children: [''] }) as never)
    on('turn.step', async function* (_$, e) { return { turnId: e.turnId, index: e.index, answer: '', toolUses: [] } as any })
    on('command.run', () => ({ text: 'side answer' }))

    // Before any main request there is nothing cached to keep warm
    await $.command.run({ command, args } as any)
    expect(await cachePiece($)).toBe('◷ cache: no request yet')

    // A main turn starts the hour; 50 minutes later 10 are left
    const step = $.turn.step({ turnId: 't1', index: 0, model: 'm', messageCount: 1 } as any)
    for await (const _ of step);
    now += 50 * MIN
    expect(await cachePiece($)).toBe('◷ cache 10:00 left')

    // The side request reads the cache: a full hour again
    await $.command.run({ command, args } as any)
    expect(await cachePiece($)).toBe('◷ cache 60:00 left')
  })
}

test('a side request on a cold cache, or a bare /btw, leaves the clock alone', async ($, on) => {
  let now = 1_000_000
  on('clock.now', () => ({ value: now }))
  on('ui.render', () => ({ type: 'Text', children: [''] }) as never)
  on('turn.step', async function* (_$, e) { return { turnId: e.turnId, index: e.index, answer: '', toolUses: [] } as any })
  on('command.run', () => ({ text: 'ok' }))
  const step = $.turn.step({ turnId: 't1', index: 0, model: 'm', messageCount: 1 } as any)
  for await (const _ of step);
  now += 50 * MIN
  await $.command.run({ command: 'btw', args: '  ' } as any)
  expect(await cachePiece($)).toBe('◷ cache 10:00 left')
  now += 20 * MIN
  await $.command.run({ command: 'recap', args: '' } as any)
  expect(await cachePiece($)).toBe('◷ cache cold')
})

test('another command leaves the cache clock alone', async ($, on) => {
  let now = 1_000_000
  on('clock.now', () => ({ value: now }))
  on('ui.render', () => ({ type: 'Text', children: [''] }) as never)
  on('turn.step', async function* (_$, e) { return { turnId: e.turnId, index: e.index, answer: '', toolUses: [] } as any })
  on('command.run', () => ({ text: 'ok' }))
  const step = $.turn.step({ turnId: 't1', index: 0, model: 'm', messageCount: 1 } as any)
  for await (const _ of step);
  now += 50 * MIN
  await $.command.run({ command: 'cost', args: '' } as any)
  expect(await cachePiece($)).toBe('◷ cache 10:00 left')
})

test('the warning action comes from the env var, then the old switch, then the setting', async () => {
  expect(pickAction(undefined, undefined, undefined)).toBe('handoff')
  expect(pickAction(undefined, undefined, 'off')).toBe('off')
  expect(pickAction(undefined, '0', 'handoff')).toBe('off')
  expect(pickAction('handoff', '0', 'off')).toBe('handoff')
  // compact is gone (Claude Code's idle compaction does it); an old saved value means off
  expect(pickAction(undefined, undefined, 'compact')).toBe('off')
  expect(pickAction('compact', undefined, 'handoff')).toBe('off')
  expect(pickAction('nonsense', undefined, undefined)).toBe('handoff')
})

test('each session gets its own handoff note', async () => {
  expect(handoffPath('/w/proj', '1a2b3c4d-5e6f-7a8b-9c0d-ef0123456789')).toBe('/w/proj/HANDOFF-1a2b3c4d.md')
  expect(handoffPath('/w/notes/', '9f8e7d6c-0000')).toBe('/w/notes/HANDOFF-9f8e7d6c.md')
})

test('a Windows handoff folder with a trailing backslash gets one separator', async () => {
  expect(handoffPath('C:\\proj\\', '1a2b3c4d-0000')).toBe('C:\\proj/HANDOFF-1a2b3c4d.md')
})

test('lastLines takes the end of LF and CRLF text, like tail -n', async () => {
  expect(lastLines('a\nb\nc\n', 2)).toEqual(['b', 'c'])
  expect(lastLines('a\r\nb\r\nc\r\n', 2)).toEqual(['b', 'c'])
  expect(lastLines('a\nb', 5)).toEqual(['a', 'b'])
  expect(lastLines('', 3)).toEqual([])
})

test('tail reads the end on Mac and Linux; PowerShell on Windows, with the path in an env var', async () => {
  expect(tailCommand(false, '/t/s.jsonl')).toEqual([['tail', '-n', '300', '/t/s.jsonl'], {}])
  const path = "C:\\Users\\U\\.claude\\projects\\p\\a'b.jsonl"
  const [argv, init] = tailCommand(true, path) as [string[], unknown]
  expect(argv.slice(0, 4)).toEqual(['powershell', '-NoProfile', '-NonInteractive', '-Command'])
  expect(argv[4]).not.toContain(path)
  expect(init).toEqual({ env: { CACHE_CLOCK_FILE: path } })
})

// Headless (-p, SDK): no band timer and no /cache-clock command. The timer is
// what would submit handoff turns, so it must not exist without a person.
test('headless session starts no timer and no command', async ($, on) => {
  mock.store(on, {})
  mock.env(on, {})
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  let timers = 0
  let commands = 0
  on('clock.every', () => { timers += 1; return { value: undefined } as never })
  on('command.register', () => { commands += 1; return { value: undefined } as never })
  await $.session.start({ cwd: '/nowhere', surface: 'terminal', isInteractive: false })
  expect(timers).toBe(0)
  expect(commands).toBe(0)
})

// Positive control: the same probes fire in an interactive session, so the
// headless test above cannot pass just because the event names are wrong.
test('interactive session starts the timer and the command', async ($, on) => {
  mock.store(on, {})
  mock.env(on, {})
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('session.usage', () => ({ value: { context: 0 } }) as never)
  let timers = 0
  let commands = 0
  on('clock.every', () => { timers += 1; return { value: undefined } as never })
  on('command.register', () => { commands += 1; return { value: undefined } as never })
  await $.session.start({ cwd: '/nowhere', surface: 'terminal', isInteractive: true })
  expect(timers).toBe(1)
  expect(commands).toBe(1)
})

// classic.SessionStart fires before session.start, so it must not read the
// transcript itself: in a headless session that read is a wasted tail/PowerShell spawn
for (const isInteractive of [false, true]) {
  test(`${isInteractive ? 'interactive' : 'headless'} session ${isInteractive ? 'reads' : 'never reads'} the transcript at start`, async ($: any, on) => {
    mock.store(on, {})
    mock.env(on, {})
    on('session.start', (_$, e) => ({ cwd: e.cwd }))
    on('clock.every', () => ({ value: undefined }) as never)
    on('clock.now', () => ({ value: 1_000_000 }) as never)
    on('command.register', () => ({ value: undefined }) as never)
    let runs = 0
    on('process.run', () => { runs += 1; return { value: { exitCode: 0, stdout: '', stderr: '' } } as never })
    on('session.usage', () => ({ value: { context: {}, rateLimits: [] } }) as never)
    on('classic.SessionStart', () => ({}) as never)
    await $.classic.SessionStart({ transcript_path: '/nowhere/t.jsonl' })
    await $.session.start({ cwd: '/nowhere', surface: 'terminal', isInteractive })
    expect(runs).toBe(isInteractive ? 1 : 0)
  })
}

// 2.1.333: Claude Code's promptCache figures

// A session whose start the engine answered with these usage figures, on a mocked clock
async function startWith($: any, on: any, promptCache: any, env: Record<string, string> = {}) {
  mock.store(on, {})
  mock.env(on, env)
  const clock = mock.clock(on, { now: 1_000_000 })
  on('command.register', () => ({ value: undefined }) as never)
  on('ui.render', () => ({ type: 'Text', children: [''] }) as never)
  on('session.start', (_$: any, e: any) => ({ cwd: e.cwd }))
  on('session.measure', (_$: any, e: any) => ({ changed: e.changed }))
  on('session.root', () => ({ value: '/nowhere' }) as never)
  on('session.id', () => ({ value: '1a2b3c4d-0000' }) as never)
  on('prompt.submit', (_$: any, e: any) => ({ text: e.text }) as never)
  on('turn.step', async function* (_$: any, e: any) { return { turnId: e.turnId, index: e.index, answer: '', toolUses: [] } as any })
  on('session.usage', () => ({ value: { context: {}, rateLimits: [], promptCache: typeof promptCache === 'function' ? promptCache(clock.now()) : promptCache } }) as never)
  const toasts: any[] = []
  on('ui.toast', (_$: any, e: any) => { toasts.push(e); return { value: undefined } as never })
  let runs = 0
  on('process.run', () => { runs += 1; return { value: { exitCode: 0, stdout: '', stderr: '' } } as never })
  on('classic.SessionStart', () => ({}) as never)
  await $.classic.SessionStart({ transcript_path: '/nowhere/t.jsonl' })
  await $.session.start({ cwd: '/nowhere', surface: 'terminal', isInteractive: true })
  return { toasts, runs: () => runs, clock }
}
async function measure($: any, promptCache: any) {
  await $.session.measure({ context: {}, rateLimits: [], promptCache, changed: ['promptCache'] })
}
async function bandText($: any) {
  return String((await (await $.ui.mount(BAND)).find({ type: 'Text', text: /◷/ } as any))?.text)
}
const T0 = 1_000_000

test('Claude Code\'s expiry and TTL win over the transcript, which is not read', async ($: any, on) => {
  const s = await startWith($, on, { isWarm: true, ttl: '5m', expiresAt: T0 + 3 * MIN })
  expect(s.runs()).toBe(0)
  expect(await cachePiece($)).toBe('◷ cache 3:00 left')
  expect(await bandText($)).toContain('5m ttl measured')
})

test('without promptCache (before 2.1.333) the transcript is still read', async ($: any, on) => {
  const s = await startWith($, on, undefined)
  expect(s.runs()).toBe(1)
})

test('a pinned TTL keeps its own clock', async ($: any, on) => {
  await startWith($, on, { isWarm: true, ttl: '1h', expiresAt: T0 + 59 * MIN }, { CACHE_CLOCK_MAIN_TTL_MIN: '2' })
  for await (const _ of $.turn.step({ turnId: 't1', index: 0, model: 'm', messageCount: 1 } as any));
  expect(await cachePiece($)).toBe('◷ cache 2:00 left')
})

test('a miss shows its reason and the tokens re-sent on the band and in a floating toast', async ($: any, on) => {
  const s = await startWith($, on, { isWarm: true, ttl: '1h', expiresAt: T0 + 30 * MIN, recacheTokens: 182_000 })
  expect(await bandText($)).not.toContain('missed')
  await s.clock.advance(MIN)
  await measure($, { isWarm: true, ttl: '1h', expiresAt: s.clock.now() + 60 * MIN, lastMissCauses: ['tools_changed'], recacheTokens: 183_000 })
  expect(await bandText($)).toContain('missed: tools changed, 182k re-sent')
  const line = s.toasts.find((t) => /missed/.test(String(t.text)))
  expect(line.text).toBe('Prompt cache missed: tools changed, 182k re-sent at full price.')
  // A floating toast, not a bar line: Claude Code's own idle tip holds the bar line and hid ours
  expect(line.place).toBeUndefined()
  expect(line.key).toBeUndefined()
  expect(line.timeoutMs).toBe(10_000)
  // The same miss read again (another figure moved) is no new miss
  const count = s.toasts.length
  await measure($, { isWarm: true, ttl: '1h', expiresAt: s.clock.now() + 61 * MIN, lastMissCauses: ['tools_changed'], recacheTokens: 190_000 })
  expect(s.toasts.length).toBe(count)
  // Your next prompt clears it from the band
  await $.prompt.submit({ text: 'next thing' } as any)
  expect(await bandText($)).not.toContain('missed')
})

test('idle: the warning, then the cold line, each once, as floating toasts that leave on their own', async ($: any, on) => {
  const s = await startWith($, on, { isWarm: true, ttl: '1h', expiresAt: T0 + 10 * MIN, recacheTokens: 50_000 }, { CACHE_CLOCK_ON_WARNING: 'off' })
  // A long idle stretch, a minute at a time: the clock ticks on, but nothing piles up
  for (let i = 0; i < 40; i++) await s.clock.advance(MIN)
  const ours = s.toasts.filter((t) => /Prompt cache/.test(String(t.text)))
  expect(ours.map((t) => t.text)).toEqual([
    'Prompt cache goes cold in 5:00. Send something to keep it warm.',
    'Prompt cache is cold. The next message re-sends the whole context (50k tokens) at full price.',
  ])
  expect(ours.every((t) => t.place === undefined && t.key === undefined && t.timeoutMs === 10_000)).toBe(true)
})

test('repro from Windows: a 23 min pinned TTL, warn at 1 min, one prompt, then idle', async ($: any, on) => {
  const s = await startWith($, on, { isWarm: true, ttl: '1h', expiresAt: T0 + 59 * MIN, recacheTokens: 40_000 }, { CACHE_CLOCK_MAIN_TTL_MIN: '23', CACHE_CLOCK_WARN_MIN: '1', CACHE_CLOCK_ON_WARNING: 'off' })
  for await (const _ of $.turn.step({ turnId: 't1', index: 0, model: 'm', messageCount: 1 } as any));
  const at = (n: number) => s.toasts.filter((t) => /Prompt cache/.test(String(t.text))).length === n
  await s.clock.advance(21 * MIN)
  expect(at(0)).toBe(true)
  await s.clock.advance(1 * MIN)
  expect(s.toasts.map((t) => t.text)).toContain('Prompt cache goes cold in 1:00. Send something to keep it warm.')
  await s.clock.advance(1 * MIN)
  expect(at(2)).toBe(true)
  expect(s.toasts.at(-1).text).toMatch(/^Prompt cache is cold\./)
  for (let i = 0; i < 30; i++) await s.clock.advance(MIN)
  expect(at(2)).toBe(true)
  expect(s.toasts.every((t) => t.place === undefined)).toBe(true)
})

test('miss causes read as words', async () => {
  expect(causeText('system_prompt_changed')).toBe('system prompt changed')
  expect(causeText('ttl_expired_5m')).toBe('expired after 5m')
  expect(causeText('likely_server_side')).toBe('server side')
  expect(missText({ causes: ['model_changed', 'effort_changed'] })).toBe('missed: model changed, effort changed')
})

test('a new miss: new causes, or the same causes after a cold reading', async () => {
  expect(newMiss(null, { isWarm: true, ttl: '1h' } as any)).toBe(null)
  expect(newMiss(null, { isWarm: true, ttl: '1h', lastMissCauses: ['tools_changed'] } as any)).toEqual({ causes: ['tools_changed'], tokens: undefined })
  const warmAfterMiss = { isWarm: true, ttl: '5m', lastMissCauses: ['ttl_expired_5m'], recacheTokens: 9000 }
  expect(newMiss(warmAfterMiss as any, { ...warmAfterMiss } as any)).toBe(null)
  // It expired again: the reading before was cold
  expect(newMiss({ ...warmAfterMiss, isWarm: false } as any, { ...warmAfterMiss, recacheTokens: 9500 } as any)).toEqual({ causes: ['ttl_expired_5m'], tokens: 9000 })
})
