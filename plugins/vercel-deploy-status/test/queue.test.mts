// Run with: node --experimental-strip-types plugins/vercel-deploy-status/test/queue.test.mts
// No runner, no dependencies. Each check is one assert.

import assert from 'node:assert/strict'
import {
  type Deployment,
  type Row,
  isDeployCommand,
  elapsed,
  cut,
  plural,
  num,
  parseList,
  header,
  clock,
  merge,
  findLinkedBelow,
  LABEL_WIDTH,
  eventsUrl,
  splitLines,
  eventText,
  keepLast,
  tellMode,
  shouldTell,
  failureText,
  freshFailures,
} from '../hooks/queue.ts'

let checks = 0
const ok = (cond: boolean, what: string) => {
  checks++
  assert.ok(cond, what)
}

// --- the shell lines that wake the poll loop ------------------------------

const WAKES = [
  'git push',
  'git push origin main',
  'git push -u origin feat/x',
  'git -C /some/repo push',
  'cd apps/web && git push origin HEAD',
  'gh pr merge 1238 --squash --delete-branch',
  'vercel deploy',
  'vercel --prod',
  'npm run build && vercel --prod',
]
const SLEEPS = [
  'git pull',
  'git push --dry-run',
  'git status',
  'vercel ls --format json',
  'vercel logs --since 1h',
  'mygit push', // a different binary that happens to end in "git"
  'gh pr view 12',
  'echo pushing',
]
for (const c of WAKES) ok(isDeployCommand(c), `wakes on: ${c}`)
for (const c of SLEEPS) ok(!isDeployCommand(c), `sleeps on: ${c}`)

// --- formatters -----------------------------------------------------------

ok(elapsed(0) === '0s', 'elapsed 0')
ok(elapsed(-5000) === '0s', 'elapsed never negative')
ok(elapsed(59_000) === '59s', 'elapsed seconds')
ok(elapsed(65_000) === '1m 5s', 'elapsed minutes')
ok(elapsed(3_720_000) === '1h 2m', 'elapsed hours drop the seconds')

ok(cut('first line\nsecond line', 40) === 'first line', 'cut keeps the first line')
ok(cut('  padded  ', 40) === 'padded', 'cut trims')
ok(cut('abcdefghij', 5) === 'abcd…', 'cut ends in one ellipsis inside the limit')
ok(cut('abcde', 5) === 'abcde', 'cut leaves a line that fits')

ok(plural(1, 'more') === '1 more', 'plural one')
ok(plural(2, 'more') === '2 mores', 'plural many')

ok(num('15', 60) === 15, 'num parses a string')
ok(num(0, 60) === 60, 'num rejects zero')
ok(num('no', 60) === 60, 'num rejects junk')
ok(LABEL_WIDTH === 'Initializing'.length, 'label width is the widest label')

// --- parseList ------------------------------------------------------------

const dep = (over: Partial<Deployment>): Deployment => ({
  url: `d-${over.createdAt ?? 0}.vercel.app`,
  name: 'site',
  state: 'READY',
  target: 'production',
  createdAt: 0,
  ...over,
})

const list = parseList(
  'Vercel CLI 48.0.0\nRetrieving project…\n' +
    JSON.stringify({ deployments: [dep({ createdAt: 1 }), dep({ createdAt: 3 }), dep({ createdAt: 2 })] }),
)
ok(list.map((d) => d.createdAt).join() === '3,2,1', 'parseList skips the chatter and sorts newest first')
ok(parseList('{}').length === 0, 'parseList with no deployments is empty')
assert.throws(() => parseList('Error: not logged in'), /no JSON/)
checks++

// --- header ---------------------------------------------------------------

const row = (d: Deployment, finishedAt: number | null = null): Row => ({ d, finishedAt })

ok(header('site', []) === '▲ site', 'header with an empty queue is the project alone')
ok(
  header('site', [
    row(dep({ state: 'BUILDING', createdAt: 5 })),
    row(dep({ state: 'INITIALIZING', createdAt: 4 })),
    row(dep({ state: 'QUEUED', createdAt: 3 })),
    row(dep({ state: 'READY', createdAt: 2 }), 100),
    row(dep({ state: 'ERROR', createdAt: 1 }), 100),
  ]) === '▲ site · 2 building · 1 queued · 2 finished',
  'header counts each phase, initializing counts as building',
)

// --- clock ----------------------------------------------------------------

ok(clock(row(dep({ state: 'BUILDING', createdAt: 10_000 })), 90_000) === '1m 20s', 'clock in flight is time since start')
ok(
  clock(row(dep({ state: 'READY', createdAt: 0, ready: 123_000 }), 200_000), 440_000) === 'took 2m 3s · 4m 0s ago',
  'clock finished shows took and ago',
)
ok(
  clock(row(dep({ state: 'ERROR', createdAt: 0 }), 50_000), 60_000) === 'took 50s · 10s ago',
  'clock finished with no ready stamp uses when it left flight',
)

// --- merge ----------------------------------------------------------------

const HOLD = 5 * 60_000

// A fresh deploy appears: it is started, and it goes on the queue.
let m = merge([], [dep({ url: 'a', state: 'BUILDING', createdAt: 1 })], 1000, HOLD)
ok(m.started.length === 1 && m.started[0].url === 'a', 'merge reports a new in-flight deploy as started')
ok(m.rows.length === 1 && m.rows[0].finishedAt === null, 'merge puts it on the queue with no finish time')
ok(m.finished.length === 0, 'merge reports nothing finished on a fresh queue')

// The same deploy on the next poll: known, so not started again.
m = merge(m.rows, [dep({ url: 'a', state: 'BUILDING', createdAt: 1 })], 2000, HOLD)
ok(m.started.length === 0, 'merge does not report a known deploy twice')

// It turns READY: finished with the final state, and it keeps its line.
m = merge(m.rows, [dep({ url: 'a', state: 'READY', createdAt: 1, ready: 3000 })], 3000, HOLD)
ok(m.finished.length === 1 && m.finished[0].state === 'READY', 'merge reports the deploy finished with its final state')
ok(m.rows.length === 1 && m.rows[0].finishedAt === 3000 && m.rows[0].d.ready === 3000, 'merge keeps the finished row with the final record')

// Inside the hold window it stays; past it, it ages out.
ok(merge(m.rows, [], 3000 + HOLD, HOLD).rows.length === 1, 'merge holds a finished row to the edge of the window')
ok(merge(m.rows, [], 3001 + HOLD, HOLD).rows.length === 0, 'merge drops a finished row past the window')

// One that fails is shown as Error, not Ready.
m = merge(
  [row(dep({ url: 'b', state: 'BUILDING', createdAt: 1 }))],
  [dep({ url: 'b', state: 'ERROR', createdAt: 1 })],
  5000,
  HOLD,
)
ok(m.finished[0]?.state === 'ERROR' && m.rows[0].d.state === 'ERROR', 'merge keeps an Error as Error')

// One that fell off the list is shown as Ready.
m = merge([row(dep({ url: 'c', state: 'QUEUED', createdAt: 1 }))], [], 5000, HOLD)
ok(m.finished[0]?.state === 'READY' && m.rows[0].finishedAt === 5000, 'merge assumes Ready for a deploy that left the list')

// Finished deploys that were never watched do not appear.
m = merge([], [dep({ url: 'old', state: 'READY', createdAt: 1 })], 5000, HOLD)
ok(m.rows.length === 0 && m.finished.length === 0, 'merge ignores a deploy that finished before we looked')

// The queue is newest first, whatever order the list came in.
m = merge(
  [],
  [dep({ url: 'x', state: 'QUEUED', createdAt: 1 }), dep({ url: 'y', state: 'BUILDING', createdAt: 9 }), dep({ url: 'z', state: 'QUEUED', createdAt: 5 })],
  10,
  HOLD,
)
ok(m.rows.map((r) => r.d.url).join('') === 'yzx', 'merge sorts newest first')

// --- the monorepo search ---------------------------------------------------

// A fake disk: each folder's entries, and the link files that exist.
const disk = (tree: Record<string, string[]>, links: string[]) => ({
  list: async (dir: string) => {
    if (!(dir in tree)) throw new Error('ENOENT ' + dir)
    return tree[dir].map((n) => ({ name: n.replace(/\/$/, ''), kind: n.endsWith('/') ? 'dir' : 'file' }))
  },
  exists: async (path: string) => links.includes(path),
})
const walk = (tree: Record<string, string[]>, links: string[], root = 'R') => {
  const d = disk(tree, links)
  return findLinkedBelow(root, d.list, d.exists)
}

ok(
  (await walk({ R: ['apps/', 'package.json'], 'R/apps': ['web/', 'api/'], 'R/apps/web': ['.vercel/'], 'R/apps/api': [] }, ['R/apps/web/.vercel/project.json'])) === 'R/apps/web',
  'walk finds a linked package two levels down',
)
ok(
  (await walk({ R: ['a/'], 'R/a': ['b/'], 'R/a/b': ['c/'], 'R/a/b/c': ['.vercel/'] }, ['R/a/b/c/.vercel/project.json'])) === null,
  'walk stops where find -maxdepth 4 stopped',
)
ok(
  (await walk({ R: ['node_modules/', '.git/', 'web/'], 'R/node_modules': ['x/'], 'R/node_modules/x': ['.vercel/'], 'R/.git': ['.vercel/'], 'R/web': [] }, ['R/node_modules/x/.vercel/project.json', 'R/.git/.vercel/project.json'])) === null,
  'walk skips node_modules and dot folders',
)
ok(
  (await walk({ R: ['a/', 'b/'], 'R/a': ['deep/'], 'R/a/deep': ['.vercel/'], 'R/b': ['.vercel/'] }, ['R/a/deep/.vercel/project.json', 'R/b/.vercel/project.json'])) === 'R/b',
  'walk takes the shallowest link first',
)
ok(
  (await walk({ R: ['web/'], 'R/web': ['.vercel/'] }, [])) === null,
  'a .vercel folder with no project.json is not a link',
)
ok(
  (await walk({ 'C:\\proj': ['web/', 'gone/'], 'C:\\proj/web': ['.vercel/'] }, ['C:\\proj/web/.vercel/project.json'], 'C:\\proj')) === 'C:\\proj/web',
  'walk works from a Windows root, and skips a folder it cannot list',
)

// --- the streamed build log ------------------------------------------------

ok(eventsUrl('demo-abc.vercel.app') === 'https://api.vercel.com/v3/deployments/demo-abc.vercel.app/events?follow=1&builds=1', 'events URL, personal account')
ok(eventsUrl('https://demo-abc.vercel.app', 'team_1') === 'https://api.vercel.com/v3/deployments/demo-abc.vercel.app/events?follow=1&builds=1&teamId=team_1', 'events URL drops the scheme and adds the team')
ok(!eventsUrl('d.vercel.app', 'user_1').includes('teamId'), 'a personal orgId is no team')
{
  const a = splitLines('{"a":1}\n{"b"')
  ok(a.lines.length === 1 && a.rest === '{"b"', 'a line split across two pieces waits for its end')
  const b = splitLines(a.rest + ':2}\r\n\n')
  ok(b.lines.length === 1 && b.lines[0] === '{"b":2}' && b.rest === '', 'CRLF and blank lines')
}
ok(eventText('{"type":"stdout","payload":{"text":"Building..."}}') === 'Building...', 'event text from payload')
ok(eventText(JSON.stringify({ type: 'stderr', text: '\u001b[31mError\u001b[39m  ' })) === 'Error', 'older event text, colours and trailing space gone')
ok(eventText('{"type":"delimiter","payload":{}}') === null, 'a delimiter has no text')
ok(eventText('not json') === null, 'a broken line is skipped')
ok(keepLast(['a', 'b'], ['c', 'd'], 3).join() === 'b,c,d', 'keepLast keeps the newest')

// --- telling Claude --------------------------------------------------------

ok(tellMode(undefined) === 'own' && tellMode('all') === 'all' && tellMode('off') === 'off' && tellMode('x') === 'own', 'tellClaude defaults to own')
{
  const failed: Deployment = { url: 'u1', name: 'n', state: 'ERROR', target: null, createdAt: 0 }
  const ready: Deployment = { ...failed, state: 'READY' }
  ok(shouldTell('own', failed, new Set(['u1'])), 'own: a failed deploy of this session is told')
  ok(!shouldTell('own', failed, new Set()), 'own: someone else\'s is not')
  ok(shouldTell('all', failed, new Set()), 'all: any failed deploy is told')
  ok(!shouldTell('off', failed, new Set(['u1'])), 'off: none is')
  ok(!shouldTell('all', ready, new Set(['u1'])), 'a deploy that is ready is never told')
  ok(!shouldTell('all', { ...failed, state: 'CANCELED' }, new Set(['u1'])), 'a canceled deploy is not a failure')
  const text = failureText('demo', failed, [], '/w')
  ok(text.includes('failed: https://u1.') && !text.includes('build log:') && text.includes('vercel inspect --logs https://u1` in /w'), 'without a log, the message points at vercel inspect')
}

{
  const d = (url: string, state: Deployment['state'], createdAt: number): Deployment => ({ url, name: 'n', state, target: null, createdAt })
  const list = [d('new', 'ERROR', 200), d('old', 'ERROR', 50), d('ok', 'READY', 200), d('queued', 'ERROR', 300), d('done', 'ERROR', 300)]
  const rows: Row[] = [{ d: d('queued', 'BUILDING', 300), finishedAt: null }]
  const got = freshFailures(rows, list, 100, new Set(['done'])).map((x) => x.url)
  ok(got.join() === 'new', 'freshFailures: failed, new enough, not on the queue, not shown before')
}

console.log(`ok  ${checks} checks passed`)
