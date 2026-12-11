import { expect, mock, test } from 'claude-code/testing'
import { clip, previewPrompt, previewRisks, sumUsage, tokenNote } from '../hooks/register.jsx'

const USAGE = { input_tokens: 40, output_tokens: 52, cache_read_input_tokens: 18000, cache_creation_input_tokens: 360 }

const QUESTION = 'I can store the notes three ways:\n\n1. A JSON file\n2. SQLite\n3. Postgres\n\nWhich one should I use?'
const tree = (labels: string[]) => JSON.stringify({
  question: 'Which storage?',
  context: 'Notes need to survive restarts.',
  options: labels.map(label => ({ label, detail: 'use ' + label, leadsTo: 'x', pros: [], cons: [] })),
  recommendation: { label: labels[1], why: 'simple' },
})

// previewRisks takes the mod's $; these two only need its model.complete
const fake = (complete: (e: any) => unknown) => ({ model: { complete: async (e: any) => complete(e) } })

test('a preview is a side question on the main conversation, one per option, in parallel', async () => {
  const asked: any[] = []
  const $ = fake(e => {
    asked.push(e)
    return { isAnswered: true, text: 'Two writers at once corrupt the file.\nNo queries.\nThird line dropped', usage: USAGE }
  })
  const out = await previewRisks($, [{ label: 'A JSON file' }, { label: 'SQLite', detail: 'one file, WAL mode' }])

  expect(asked.length).toBe(2)
  expect(asked[0].from).toEqual({})
  expect(asked[0].model).toBeUndefined()
  expect(asked[0].tools).toBeUndefined()
  expect(asked[1].prompt).toContain('"SQLite" (one file, WAL mode)')
  expect(out[0]).toEqual({ status: 'ready', text: 'Two writers at once corrupt the file. No queries. Third line dropped', usage: USAGE })
})

test('a refused or unanswered preview fails quietly instead of throwing', async () => {
  let n = 0
  const $ = fake(() => {
    n += 1
    if (n === 1) throw new Error('from is refused: silent since a compaction')
    return { isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded', usage: USAGE }
  })
  const out = await previewRisks($, [{ label: 'A' }, { label: 'B' }])

  expect(out.map(r => r.status)).toEqual(['failed', 'failed'])
  expect(out[1]).toEqual({ status: 'failed', reason: 'api-error' })
})

test('clip keeps a preview to one short paragraph', async () => {
  const long = 'The file lives on one disk. '.repeat(12)
  expect(clip(long).length).toBeLessThanOrEqual(200)
  expect(clip(long).endsWith('disk.')).toBe(true)
  expect(clip('a\n\n b')).toBe('a b')
  expect(clip('x'.repeat(150) + ' ' + 'y'.repeat(100))).toBe('x'.repeat(150) + '...')
})

test('tokenNote and sumUsage', async () => {
  expect(tokenNote(USAGE)).toBe('18.4k in, 98% cached · 52 out')
  expect(tokenNote({ input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 })).toBe('0 in · 0 out')
  expect(sumUsage([USAGE, USAGE]).output_tokens).toBe(104)
  expect(previewPrompt({ label: 'Redis' })).toContain('what breaks first')
})

// The whole turn, in a -p run that waits: regex, gate, fork, then previews
// fail: labels whose preview fails once with a 529; hold: a promise the fork waits on
async function turn($: any, on: any, labels: string[], refuse = false, { fail = [] as string[], hold = null as null | Promise<void>, started = () => {} } = {}) {
  mock.store(on, {})
  mock.env(on, { DECISION_TREE_WAIT: '1' })
  on('session.start', (_$: any, e: any) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'main-session' }) as never)
  const sides: any[] = []
  on('model.complete', (_$: any, e: any) => {
    if (!e.from) return { value: { isAnswered: true, text: 'YES', usage: USAGE } } as never
    sides.push(e)
    if (refuse) throw new Error('from refused')
    const label = e.prompt.match(/"([^"]+)"/)[1]
    if (fail.includes(label)) {
      fail = fail.filter((l, n) => n !== fail.indexOf(label))
      return { value: { isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded', usage: USAGE } } as never
    }
    return { value: { isAnswered: true, text: 'Risk for ' + e.prompt.match(/"([^"]+)"/)[1], usage: USAGE } } as never
  })
  const forks: any[] = []
  on('model.fork', async (_$: any, e: any) => {
    forks.push(e)
    started()
    if (hold) await hold
    return { value: { isAnswered: true, text: tree(labels), usage: USAGE } } as never
  })
  on('turn.complete', (_$: any, e: any) => ({ text: e.answer }) as never)
  await $.session.start({ cwd: '/w', surface: null, isInteractive: false })
  const done = $.turn.complete({ turnId: 't', answer: QUESTION, durationMs: 1, isAborted: false, reason: 'answer' } as never)
  if (!hold) await done
  return { sides, forks, done }
}

test('a question with 4 or fewer options gets a preview per option after the explanation', async ($, on) => {
  const { sides, forks } = await turn($, on, ['A JSON file', 'SQLite', 'Postgres'])

  expect(forks.length).toBe(1)
  expect(sides.length).toBe(3)
  expect(sides.map(e => e.from)).toEqual([{}, {}, {}])
  expect(sides[2].prompt).toContain('"Postgres"')
})

test('a question with more than 4 options waits for /explain preview', async ($, on) => {
  const { sides, forks } = await turn($, on, ['A', 'B', 'C', 'D', 'E'])

  expect(forks.length).toBe(1)
  expect(sides.length).toBe(0)
})

test('a refused from leaves the explanation as it was', async ($, on) => {
  const { sides, forks } = await turn($, on, ['A JSON file', 'SQLite'], true)

  expect(forks.length).toBe(1)
  expect(sides.length).toBe(2)
})

test('/explain preview while the question is still being explained runs once it is ready', async ($, on) => {
  let release = () => {}
  const hold = new Promise<void>(r => { release = r })
  let started = () => {}
  const forkStarted = new Promise<void>(r => { started = r })
  const { sides, done } = await turn($, on, ['A', 'B', 'C', 'D', 'E'], false, { hold, started })
  await forkStarted
  await $.command.run({ command: 'explain', args: 'preview' } as never)
  expect(sides.length).toBe(0)
  release()
  await done

  expect(sides.length).toBe(5)
})

test('a failed preview is tried again by /explain preview, and only that one', async ($, on) => {
  const { sides } = await turn($, on, ['A JSON file', 'SQLite', 'Postgres'], false, { fail: ['SQLite'] })
  expect(sides.length).toBe(3)
  await $.command.run({ command: 'explain', args: 'preview' } as never)

  expect(sides.length).toBe(4)
  expect(sides[3].prompt).toContain('"SQLite"')
})

test('a retry that fails again keeps the previews that worked', async ($, on) => {
  const { sides } = await turn($, on, ['A JSON file', 'SQLite', 'Postgres'], false, { fail: ['SQLite', 'SQLite'] })
  await $.command.run({ command: 'explain', args: 'preview' } as never)
  expect(sides.length).toBe(4)
  // A and C still stand, so the failed B is still offered for another try
  await $.command.run({ command: 'explain', args: 'preview' } as never)

  expect(sides.length).toBe(5)
  expect(sides[4].prompt).toContain('"SQLite"')
})
