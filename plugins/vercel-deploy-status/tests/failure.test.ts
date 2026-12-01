import { expect, mock, test } from 'claude-code/testing'

// A failed deploy is told to Claude with $.prompt.submit({ wait: false }),
// so it enters the running turn at its next step. The `tellClaude` setting
// decides which: `own` (default) only a deploy a push in this session
// started, `all` any, `off` none.

const BUILDING = { url: 'demo-abc.vercel.app', name: 'demo', state: 'BUILDING', target: 'production', createdAt: 1_000_000, meta: { githubCommitRef: 'main', githubCommitMessage: 'Add the checkout' } }
const FAILED = { ...BUILDING, state: 'ERROR', ready: 1_060_000 }
const BAND = { plugin: 'vercel-deploy-status', surface: 'terminal', component: 'AbovePrompt', props: { hasSurvey: false, isWorking: false, maxRows: 10, bodyColumns: 120, scroll: { offset: 0, bodyRows: 10 } } } as never

// A session on a linked project whose `vercel ls` answers `list.now`
function world(on: any, env: Record<string, string> = {}) {
  mock.store(on, {})
  mock.env(on, env)
  const clock = mock.clock(on, { now: 1_000_000 })
  const list: { now: unknown[] } = { now: [] }
  const submitted: any[] = []
  const fetched: any[] = []
  on('session.start', (_$: any, e: any) => ({ cwd: e.cwd }))
  on('fs.exists', () => ({ value: true }) as never)
  on('fs.read', () => ({ value: '{"projectName":"demo","orgId":"team_x"}' }) as never)
  on('ui.invalidate', () => ({ value: undefined }) as never)
  on('ui.toast', () => ({ value: undefined }) as never)
  on('ui.log', () => ({ value: undefined }) as never)
  on('ui.render', () => ({ type: 'Text', children: [''] }) as never)
  const polls = { n: 0 }
  on('process.run', () => { polls.n += 1; return { value: { exitCode: 0, stdout: JSON.stringify({ deployments: list.now }), stderr: '' } } as never })
  on('tool.call', () => ({ result: '' }) as never)
  on('prompt.submit', (_$: any, e: any) => { submitted.push(e); return { text: e.text } as never })
  on('http.fetch', (_$: any, e: any) => {
    fetched.push(e)
    const lines = [
      { type: 'command', payload: { text: 'Running "npm run build"' } },
      { type: 'stderr', payload: { text: "Type error: Property 'total' does not exist" } },
      { type: 'delimiter', payload: {} },
    ]
    return { value: { status: 200, ok: true, headers: {}, text: lines.map((l) => JSON.stringify(l)).join('\n') + '\n' } } as never
  })
  return { clock, list, submitted, fetched, polls }
}

async function pushThenFail($: any, w: ReturnType<typeof world>) {
  await $.session.start({ cwd: '/nowhere', surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  w.list.now = [BUILDING]
  await $.tool.call({ tool: 'Bash', command: 'git push' } as never)
  await w.clock.settle()
  w.list.now = [FAILED]
  await w.clock.advance(61_000) // past the idle poll too
}

test('a failed deploy a push started is told to Claude in the running turn (default: own)', async ($, on) => {
  const w = world(on)
  await pushThenFail($, w)
  expect(w.submitted.length).toBe(1)
  expect(w.submitted[0].wait).toBe(false)
  expect(w.submitted[0].text).toContain('The Vercel deploy of demo (Production · main) for "Add the checkout" failed: https://demo-abc.vercel.app.')
  expect(w.submitted[0].text).toContain('vercel inspect --logs https://demo-abc.vercel.app')
  // Told once, not at every poll after
  await w.clock.advance(120_000)
  expect(w.submitted.length).toBe(1)
})

test('off: a failed deploy is never told to Claude', { options: { tellClaude: 'off' } }, async ($, on) => {
  const w = world(on)
  await pushThenFail($, w)
  expect(w.submitted.length).toBe(0)
})

test('own: a failed deploy no push of this session started is not told', async ($: any, on) => {
  const w = world(on)
  w.list.now = [BUILDING] // already building when the session starts
  await $.session.start({ cwd: '/nowhere', surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  w.list.now = [FAILED]
  await w.clock.advance(61_000)
  expect(w.submitted.length).toBe(0)
})

test('all: any failed deploy of the project is told', { options: { tellClaude: 'all' } }, async ($: any, on) => {
  const w = world(on)
  w.list.now = [BUILDING]
  await $.session.start({ cwd: '/nowhere', surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  w.list.now = [FAILED]
  await w.clock.advance(61_000)
  expect(w.submitted.length).toBe(1)
  expect(w.submitted[0].wait).toBe(false)
})

test('with a token, the build log streams: the band shows its newest line and Claude gets the end of it', { options: { vercelToken: 'tok' } }, async ($: any, on) => {
  const w = world(on)
  await $.session.start({ cwd: '/nowhere', surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  w.list.now = [BUILDING]
  await $.tool.call({ tool: 'Bash', command: 'git push' } as never)
  await w.clock.settle()
  const stream = w.fetched.find((f) => String(f.url).includes('/events'))
  expect(stream.url).toBe('https://api.vercel.com/v3/deployments/demo-abc.vercel.app/events?follow=1&builds=1&teamId=team_x')
  expect(stream.init.headers.Authorization).toBe('Bearer tok')
  const ui = await $.ui.mount(BAND)
  expect(await ui.find({ type: 'Text', text: /└ Type error: Property 'total' does not exist/ } as never)).toBeDefined()
  w.list.now = [FAILED]
  await w.clock.advance(61_000)
  expect(w.submitted.length).toBe(1)
  expect(w.submitted[0].text).toContain("The end of the build log:\n```\nRunning \"npm run build\"\nType error: Property 'total' does not exist\n```")
})

test('without a token there is no stream, only the poll', async ($: any, on) => {
  const w = world(on)
  await pushThenFail($, w)
  expect(w.fetched.length).toBe(0)
})

test('own: a deploy started from the PowerShell tool (Windows) counts as this session\'s', async ($: any, on) => {
  const w = world(on)
  await $.session.start({ cwd: '/nowhere', surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  w.list.now = [BUILDING]
  await $.tool.call({ tool: 'PowerShell', command: 'vercel deploy --prod' } as never)
  await w.clock.settle()
  w.list.now = [FAILED]
  await w.clock.advance(61_000)
  expect(w.submitted.length).toBe(1)
  expect(w.submitted[0].wait).toBe(false)
})

test('a PowerShell push wakes the poll at once, not at the idle poll', async ($: any, on) => {
  const w = world(on)
  await $.session.start({ cwd: '/nowhere', surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const before = w.polls.n
  await $.tool.call({ tool: 'PowerShell', command: 'git push origin main' } as never)
  await w.clock.settle()
  expect(w.polls.n).toBe(before + 1)
})

// The build failed between polls: the first poll that sees the deploy sees Error
const LATE = { ...FAILED, url: 'demo-late.vercel.app', createdAt: 1_000_000 + 5_000 }

test('own: a deploy the push started that is first seen already failed is still told', async ($: any, on) => {
  const w = world(on)
  await $.session.start({ cwd: '/nowhere', surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  await w.clock.advance(10_000)
  w.list.now = [LATE]
  await $.tool.call({ tool: 'Bash', command: 'git push' } as never)
  await w.clock.settle()
  expect(w.submitted.length).toBe(1)
  expect(w.submitted[0].text).toContain('https://demo-late.vercel.app')
  // Once, though it stays on the list
  await w.clock.advance(10 * 60_000)
  expect(w.submitted.length).toBe(1)
})

test('own: a failed deploy first seen with no push waiting is not told', async ($: any, on) => {
  const w = world(on)
  await $.session.start({ cwd: '/nowhere', surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  w.list.now = [LATE]
  await w.clock.advance(61_000)
  expect(w.submitted.length).toBe(0)
})

test('all: a new deploy first seen already failed is told; one older than the session is not', { options: { tellClaude: 'all' } }, async ($: any, on) => {
  const w = world(on)
  const OLD = { ...FAILED, url: 'demo-old.vercel.app', createdAt: 1_000_000 - 60 * 60_000 }
  w.list.now = [OLD]
  await $.session.start({ cwd: '/nowhere', surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  expect(w.submitted.length).toBe(0)
  w.list.now = [LATE, OLD]
  await w.clock.advance(61_000)
  expect(w.submitted.length).toBe(1)
  expect(w.submitted[0].text).toContain('https://demo-late.vercel.app')
})
