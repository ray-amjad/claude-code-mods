import { expect, test } from 'claude-code/testing'

import { keepSecret } from '../hooks/detect.ts'
import { envRefs, hostsOf, keyFor, nameKey, resetLedger, targetOf } from '../hooks/ledger.jsx'

// A fake Stripe test key, built at run time so no key-shaped string sits in the repo
const FAKE = ['sk', 'test', 'DEMO' + 'a1B2c3D4e5F6g7H8i9J0k1L2'].join('_')
const TAG = /\[REDACTED-SECRET-[0-9a-f]{8}\]/

type Answer = { deny?: string; result?: unknown }
const call = async ($: any, input: Record<string, unknown>) => (await $.tool.call(input as never)) as Answer

test('hostsOf reads the host and port of every URL, without a user part', async () => {
  expect(hostsOf('curl -u [x]: https://API.Stripe.com./v1/balance')).toEqual(['api.stripe.com'])
  expect(hostsOf('curl http://user:pw@localhost:4243/v1/charges && curl https://api.stripe.com/x https://api.stripe.com/y')).toEqual(['localhost:4243', 'api.stripe.com'])
  expect(hostsOf('wget "https://[::1]:8080/a"')).toEqual(['[::1]:8080'])
  expect(hostsOf('node billing.js')).toEqual([])
})

test('targetOf names the hosts, else the file, else the command', async () => {
  expect(targetOf({ tool: 'Bash', command: 'curl https://api.stripe.com/v1' })).toEqual({ hosts: ['api.stripe.com'], target: 'api.stripe.com' })
  expect(targetOf({ tool: 'Write', file_path: '/repo/config.json' })).toEqual({ hosts: [], target: '/repo/config.json' })
  expect(targetOf({ tool: 'Bash', command: 'STRIPE=[x] node billing.js --live' })).toEqual({ hosts: [], target: 'STRIPE=[x] node billing.js' })
})

test('envRefs finds secret variables a shell command reads by name', async () => {
  const known = new Set(['STRIPE_SECRET_KEY', 'DB_PASSWORD'])
  expect(envRefs({ tool: 'Bash', command: 'set -a && . ./.env && curl -u "$STRIPE_SECRET_KEY:" https://x.io ${DB_PASSWORD} $PORT' }, known)).toEqual(['STRIPE_SECRET_KEY', 'DB_PASSWORD'])
  expect(envRefs({ tool: 'PowerShell', command: 'curl.exe -u "$env:STRIPE_SECRET_KEY:" https://x.io' }, known)).toEqual(['STRIPE_SECRET_KEY'])
  expect(envRefs({ tool: 'Write', command: '$STRIPE_SECRET_KEY' }, known)).toEqual([])
})

// Claude Code beneath the mod: .env holds the fake key, a tool "prints" what
// it was given, and the plugin's store, toasts and row notices are kept
function world(on: any, store: Record<string, unknown> = {}) {
  resetLedger() // one module serves every test in this file
  const seen: string[] = []
  const said: string[] = []
  on('ui.open', () => ({ value: { isPlaced: true } }) as never)
  // The plugin's store, with versions, as the engine's answers
  const versions = new Map<string, number>(Object.keys(store).map(k => [k, 1]))
  on('store.get', (_$: unknown, e: { key: string; isVersioned?: true }) =>
    ({ value: store[e.key], version: versions.get(e.key) ?? 0 }) as never)
  on('store.set', (_$: unknown, e: { key: string; value: unknown; ifVersion?: number }) => {
    const now = versions.get(e.key) ?? 0
    if (e.ifVersion !== undefined && e.ifVersion !== now) return { value: { isSet: false, version: now } } as never
    store[e.key] = JSON.parse(JSON.stringify(e.value))
    versions.set(e.key, now + 1)
    return { value: e.ifVersion === undefined ? undefined : { isSet: true, version: now + 1 } } as never
  })
  on('tool.call', (_$: unknown, e: Record<string, unknown>) => {
    seen.push(String(e.command ?? ''))
    return { result: e.tool === 'Read' ? `PORT=3000\nSTRIPE_SECRET_KEY=${FAKE}\n` : 'ok' }
  })
  on('process.run', () => ({ value: { exitCode: 0, stdout: '', stderr: '' } }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('session.root', () => ({ value: '/repo' }))
  on('session.id', () => ({ value: 'session-1' }))
  on('fs.exists', () => ({ value: true }))
  on('fs.read', () => ({ value: `PORT=3000\nSTRIPE_SECRET_KEY=${FAKE}\n` }))
  on('ui.toast', (_$: unknown, e: { text?: string }) => { said.push(`toast ${e.text}`); return { value: undefined } })
  on('ui.notice', (_$: unknown, e: { text?: string }) => { said.push(`notice ${e.text}`); return { value: undefined } })
  return { seen, said }
}

// Reads .env through a tool, as Claude would: the key comes back as a placeholder
async function placeholder($: any) {
  const shown = String((await call($, { tool: 'Read', file_path: '/repo/.env' })).result)
  expect(shown).not.toContain(FAKE)
  return shown.match(TAG)![0]
}

async function paneText($: any) {
  await $.command.run({ command: 'secrets', args: 'ledger' } as never)
  const ui = await $.ui.mount({
    plugin: 'secret-box', surface: 'terminal', component: 'Pane', requestId: 'secret-box-ledger',
    props: { title: 'Secret ledger', isFocused: true, bodyColumns: 120, placement: 'dock' } as never,
  })
  return (await ui.findAll({ type: 'Text' } as never)).map((one: any) => String(one.text)).join('\n')
}

test('a key sent to a second host is flagged on the row and in the pane, and the ledger holds no value', async ($, on) => {
  const w = world(on)
  const tag = await placeholder($)
  await call($, { tool: 'Bash', command: `curl -s -u ${tag}: https://api.stripe.com/v1/balance` })
  expect(w.seen.at(-1)).toContain(FAKE) // the swap still happens
  expect(w.said.join('\n')).not.toContain('new host') // the first host is the expected one

  await call($, { tool: 'Bash', command: `curl -s -u ${tag}: http://localhost:4243/v1/balance` })
  expect(w.said.join('\n')).toContain('STRIPE_SECRET_KEY → localhost:4243')

  const pane = await paneText($)
  expect(pane).toContain('STRIPE_SECRET_KEY')
  expect(pane).toContain('api.stripe.com')
  expect(pane).toContain('⚠ localhost:4243 (new host)')
  expect(pane).toContain(`curl -s -u ${tag}: http://localhost:4243/v1/balance`) // the command as Claude wrote it
  expect(pane).toContain('main')
  expect(pane).not.toContain(FAKE)
})

test('a subagent\'s call is listed under its agent id', async ($, on) => {
  world(on)
  const tag = await placeholder($)
  await call($, { tool: 'Bash', command: `curl -u ${tag}: https://api.stripe.com/v1/customers`, agentId: 'a1b2c3d4e5f6' })
  expect(await paneText($)).toContain('subagent a1b2c3d4')
})

test('a call that is not handed the value (a git commit keeps the placeholder) is not in the ledger', async ($, on) => {
  world(on)
  const tag = await placeholder($)
  await call($, { tool: 'Bash', command: `git commit -m "uses ${tag} at https://example.com"` })
  expect(await paneText($)).not.toContain('example.com')
})

test('the ledger is saved to the store at the turn\'s end without the value, and a later session flags a new host at once', async ($, on) => {
  const store: Record<string, unknown> = { 'ledger:/repo': { known: { STRIPE_SECRET_KEY: ['api.stripe.com'] }, entries: [] } }
  const w = world(on, store)
  on('tool.register', () => ({ value: undefined }) as never)
  on('command.register', () => ({ value: undefined }) as never)
  on('session.start', (_$: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  on('turn.complete', (_$: unknown, e: { answer: string }) => ({ text: e.answer }))
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)

  const tag = await placeholder($)
  await call($, { tool: 'Bash', command: `curl -u ${tag}: http://localhost:4243/v1/balance` })
  // api.stripe.com came from the store, so the first call is already to a new host
  expect(w.said.join('\n')).toContain('STRIPE_SECRET_KEY → localhost:4243')

  await $.turn.complete({ turnId: 't', answer: 'ok', durationMs: 1, isAborted: false, reason: 'answer' } as never)
  const ledger = store['ledger:/repo']
  expect(JSON.stringify(ledger)).toContain('localhost:4243')
  expect(JSON.stringify(ledger)).not.toContain(FAKE)
})

test('a command that loads .env and reads $STRIPE_SECRET_KEY is in the ledger too', async ($, on) => {
  const w = world(on)
  await placeholder($) // the .env read teaches the mod which names hold secrets
  await call($, { tool: 'Bash', command: 'set -a && . ./.env && set +a && curl -s -u "$STRIPE_SECRET_KEY:" https://api.stripe.com/v1/balance' })
  await call($, { tool: 'Bash', command: 'set -a && . ./.env && set +a && curl -s -u "$STRIPE_SECRET_KEY:" http://localhost:4243/v1/balance' })
  expect(w.said.join('\n')).toContain('STRIPE_SECRET_KEY → localhost:4243')
  const pane = await paneText($)
  expect(pane).toContain('as $STRIPE_SECRET_KEY')
  expect(pane).toContain('⚠ localhost:4243 (new host)')
})

test('a command with no secret in it is not in the ledger', async ($, on) => {
  world(on)
  await placeholder($)
  await call($, { tool: 'Bash', command: 'curl -s https://example.com/$PORT' })
  expect(await paneText($)).toContain('0 secret uses this session')
})

test('a placeholder minted later around a named key (a subagent\'s "key:") is named after that key', async () => {
  resetLedger()
  const named = keepSecret(FAKE)
  nameKey(named, 'STRIPE_SECRET_KEY')
  expect(keyFor(keepSecret(`${FAKE}:`))).toBe('STRIPE_SECRET_KEY')
  const other = keepSecret(['zz', 'Q9w8E7r6T5y4U3i2O1p0Aa'].join('_'))
  expect(keyFor(other)).toBe(other) // no named key inside: shown as its placeholder
})
