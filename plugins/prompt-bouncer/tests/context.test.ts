import { expect, mock, test } from 'claude-code/testing'
import { judgePrompt, leansOnContext, readVerdict } from '../hooks/register.js'

const USAGE = { input_tokens: 30, output_tokens: 40, cache_read_input_tokens: 9000, cache_creation_input_tokens: 0 }
const HISTORY = [
  { role: 'user', text: 'run the tests and tell me what fails', toolUses: [] },
  { role: 'assistant', text: 'Two fail: add() in math.js subtracts, and divide() does not throw on zero.', toolUses: [] },
]

test('which prompts lean on the conversation', async () => {
  expect(leansOnContext('fix it')).toBe(true)
  expect(leansOnContext('fix that bug too')).toBe(true)
  expect(leansOnContext('do it')).toBe(false) // answers Claude's own question
  expect(leansOnContext('yes')).toBe(false)
  expect(leansOnContext('fix add() in math.js')).toBe(false) // names a file
  expect(leansOnContext('add a dark mode toggle to the settings')).toBe(false) // nothing vague
  expect(judgePrompt('fix it')).toContain('<prompt>\nfix it\n</prompt>')
})

test('readVerdict takes the judge JSON and nothing else', async () => {
  expect(readVerdict('{"clear": true, "word": "it", "referent": "the add() bug"}')).toEqual({ clear: true, word: 'it', referent: 'the add() bug' })
  expect(readVerdict('Sure: {"clear": false, "word": "it", "reason": "two bugs", "rewrites": ["a", "b", "c", "d"]}')).toEqual({ clear: false, word: 'it', reason: 'two bugs', rewrites: ['a', 'b', 'c'] })
  expect(readVerdict('{"clear": false, "rewrites": []}')).toBe(null)
  expect(readVerdict('no idea')).toBe(null)
})

// A session mid-conversation, in quick mode; the judge answers `reply`, or throws (a refused `from`)
function wire(on: any, reply: string | Error, seen: { asks: any[]; toasts: string[]; fills: string[]; questions: string[] }, messages: unknown[] = HISTORY) {
  mock.env(on, {})
  const clock = mock.clock(on)
  on('session.start', (_$: any, e: any) => ({ cwd: e.cwd }))
  on('command.register', () => ({ value: undefined }) as never)
  on('ui.log', () => ({ value: undefined }) as never)
  on('ui.status', () => ({ value: undefined }) as never)
  on('session.messages', () => ({ value: messages }) as never)
  on('prompt.submit', (_$: any, e: any) => ({ text: e.text }))
  on('ui.toast', (_$: any, e: any) => { seen.toasts.push(e.text); return { value: undefined } as never })
  on('model.complete', (_$: any, e: any) => {
    seen.asks.push(e)
    if (reply instanceof Error) throw reply
    return { value: { isAnswered: true, text: reply, usage: USAGE } } as never
  })
  // $.ui.ask is a tool.call of AskUserQuestion
  on('tool.call', { tool: 'AskUserQuestion' }, (_$: any, e: any) => {
    const q = e.questions[0]
    seen.questions.push(q.question)
    return { result: { questions: e.questions, answers: { [q.question]: q.options[1].label } } } as never
  })
  on('prompt.fill', (_$: any, e: any) => { seen.fills.push(e.text); return { isFilled: true } as never })
  return clock
}
const fresh = () => ({ asks: [] as any[], toasts: [] as string[], fills: [] as string[], questions: [] as string[] })

test('a clear "it" passes, and the toast says what it was taken to mean', async ($, on) => {
  const seen = fresh()
  wire(on, '{"clear": true, "word": "it", "referent": "divide() not throwing on zero"}', seen)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  const r = await $.prompt.submit({ text: 'fix it' })

  expect('drop' in r).toBe(false)
  expect(seen.asks.length).toBe(1)
  expect(seen.asks[0].from).toEqual({})
  expect(seen.asks[0].model).toBeFalsy() // the conversation's own model, so the prefix is a cache read
  expect(seen.toasts).toEqual(['"it" = divide() not throwing on zero'])
})

test('an ambiguous "it" is bounced, and the picked rewrite fills the prompt box', async ($, on) => {
  const seen = fresh()
  const clock = wire(on, '{"clear": false, "word": "it", "reason": "Two tests fail.", "rewrites": ["Fix add() in math.js", "Fix divide() in math.js", "Fix both failing tests"]}', seen)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  const r = await $.prompt.submit({ text: 'fix it' })
  await clock.advance(100)

  expect('drop' in r && r.drop).toContain('Fix divide() in math.js')
  expect(seen.questions).toEqual(['Which one did you mean?'])
  expect(seen.fills).toEqual(['', 'Fix divide() in math.js'])
})

test('a refused side question falls back to the rules: a mid-conversation "it" passes, "the thing" bounces', async ($, on) => {
  const seen = fresh()
  wire(on, new Error('from is refused'), seen)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  const it = await $.prompt.submit({ text: 'fix it' })
  const thing = await $.prompt.submit({ text: 'fix the thing' })

  expect(seen.asks.length).toBe(2)
  expect('drop' in it).toBe(false)
  expect('drop' in thing).toBe(true)
})

test('the first prompt and a plain "do it" ask no model', async ($, on) => {
  const seen = fresh()
  wire(on, '{"clear": true, "word": "it", "referent": "x"}', seen, [])
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  const first = await $.prompt.submit({ text: 'fix it' })

  expect('drop' in first).toBe(true)
  expect(seen.asks.length).toBe(0)
})
