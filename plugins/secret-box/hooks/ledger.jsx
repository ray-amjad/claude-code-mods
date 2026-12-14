// The usage ledger: every tool call that was handed a secret, which key, which
// tool, where it went (the host for a command or a fetch, else the file or the
// command), which agent made it, and when. A key sent to a host it has not been
// sent to before is flagged on the tool's row and in a toast.
//
// It never holds a secret value. The redactor (./redact.ts) calls recordUse
// for every call, with the call as Claude wrote it (placeholders, not values)
// and the placeholders it swapped for real values. A shell command that reads
// a secret-named .env variable by name ($STRIPE_SECRET_KEY) counts too. The
// command the ledger keeps is the placeholder version.
//
// This session's entries live in memory. At each turn's end they are added to
// the plugin's $.store (a JSON file under the user's Claude Code config folder,
// not in the project), one ledger per project folder, with the hosts each named
// key has gone to, so a host seen in an earlier session is not new.

import { restore } from './detect.ts'

const PANE = 'secret-box-ledger'
const MAX_ENTRIES = 200 // kept per project in $.store
const MAX_HOSTS = 50 // per key

// Placeholder -> the variable name it stands for (STRIPE_SECRET_KEY), learned
// from .env and from request_secret. Placeholders are random per session, so
// only names are kept between sessions.
const names = new Map()
export const nameKey = (tag, name) => { if (tag && name) names.set(tag, name) }

// The name for a placeholder. One the redactor minted later around a named key
// (a subagent's task holding '[REDACTED-SECRET-…]:' gets a placeholder of its
// own for "key:") is named after the key it holds. Values are compared here
// in memory only, never kept.
export function keyFor(tag) {
  const named = names.get(tag)
  if (named) return named
  const value = restore(tag)
  if (value === tag) return tag
  let best
  for (const [t, name] of names) {
    const v = restore(t)
    if (v !== t && v.length >= 8 && value.includes(v) && (!best || v.length > best.length)) best = { name, length: v.length }
  }
  return best ? best.name : tag
}

// This session: its id, its entries, the ones not yet in the store, and the
// hosts each key has gone to (from the store at session start, then this session)
const state = { session: '', entries: [], unsaved: [], known: {} }

// For tests: start from nothing
export const resetLedger = () => {
  names.clear()
  Object.assign(state, { session: '', entries: [], unsaved: [], known: {} })
}
export const ledgerEntries = () => state.entries

// Hosts a command or a URL names: scheme://[user[:pass]@]host[:port]
const URL_HOST = /\b(?:https?|wss?|ftp):\/\/(?:[^\s/@'"`<>]*@)?(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+)(?::(\d{1,5}))?/g
export function hostsOf(text) {
  const out = []
  for (const m of String(text || '').matchAll(URL_HOST)) {
    const host = m[1].toLowerCase().replace(/\.$/, '') + (m[2] ? `:${m[2]}` : '')
    if (!out.includes(host)) out.push(host)
  }
  return out
}

// Where a call sends what it was handed: the hosts of any URL it names, else
// the file it writes or reads, else the start of the command
export function targetOf(e) {
  const command = typeof e.command === 'string' ? e.command : ''
  const hosts = hostsOf([command, e.url, e.file_path, e.path].filter(x => typeof x === 'string').join(' '))
  if (hosts.length) return { hosts, target: hosts.join(', ') }
  const file = [e.file_path, e.notebook_path, e.path].find(x => typeof x === 'string' && x)
  if (file) return { hosts: [], target: file }
  const first = command.trim().split(/\s+/).slice(0, 3).join(' ')
  return { hosts: [], target: first || e.tool }
}

// The secret-named .env variables a shell command reads by name: $NAME,
// ${NAME}, or PowerShell's $env:NAME. A command that loads .env and uses
// "$STRIPE_SECRET_KEY" hands the key over as surely as a placeholder does.
// The command with its literal text blanked: single-quoted strings (outside
// double quotes) and an escaped $ (\$ in bash, `$ in PowerShell) print a name,
// they don't expand it. So echo '$STRIPE_SECRET_KEY' is no use of the key.
// Comments are blanked too, so a quote inside one (# don't) hides nothing.
export function expandable(command, isPowerShell) {
  const escape = isPowerShell ? '`' : '\\'
  let out = ''
  let inDouble = false
  // Whether the next character starts a word, as the shell reads it: an
  // escaped space (a\ #b) joins the word, so the # after it is no comment
  let atWordStart = true
  for (let i = 0; i < command.length; i++) {
    const c = command[i]
    const wasWordStart = atWordStart
    atWordStart = !inDouble && /[\s;&|()]/.test(c)
    // An escaped newline is a line continuation: the shell drops both, so the
    // next character starts a word exactly when the one before the escape did.
    // PowerShell takes `<CR><LF> as one too; bash does not (\<CR> escapes the CR)
    if (c === escape && (command[i + 1] === '\n' || (isPowerShell && command[i + 1] === '\r' && command[i + 2] === '\n'))) {
      const n = command[i + 1] === '\r' ? 2 : 1
      out += ' '.repeat(n + 1)
      i += n
      atWordStart = wasWordStart
      continue
    }
    if (c === escape) { i++; out += '  '; atWordStart = false; continue }
    if (c === '"') { inDouble = !inDouble; out += c; continue }
    // A comment expands nothing, and a quote in it (# don't) opens no string.
    // It starts a word: a#b and ${#NAME} are not comments.
    if (!inDouble && isPowerShell && c === '<' && command[i + 1] === '#') {
      const close = command.indexOf('#>', i + 2)
      const end = close < 0 ? command.length - 1 : close + 1
      out += ' '.repeat(end - i + 1)
      i = end
      continue
    }
    if (!inDouble && c === '#' && wasWordStart) {
      const newline = command.indexOf('\n', i)
      const end = newline < 0 ? command.length : newline
      out += ' '.repeat(end - i)
      i = end - 1
      continue
    }
    if (c === "'" && !inDouble) {
      let end = command.indexOf("'", i + 1)
      // PowerShell doubles a quote inside a single-quoted string: 'it''s'
      while (isPowerShell && end >= 0 && command[end + 1] === "'") end = command.indexOf("'", end + 2)
      // A quote that never closes is no string (the shell would refuse the
      // command): blank nothing rather than hide what follows
      if (end < 0) { out += c; continue }
      out += ' '.repeat(end - i + 1)
      i = end
      continue
    }
    out += c
  }
  return out
}

const refsIn = (text, known) => {
  const out = []
  for (const m of text.matchAll(/\$(?:env:)?\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g)) {
    if (known.has(m[1]) && !out.includes(m[1])) out.push(m[1])
  }
  return out
}

// The names the shell surely expands
export function envRefs(e, known) {
  if (e.tool !== 'Bash' && e.tool !== 'PowerShell') return []
  return refsIn(expandable(typeof e.command === 'string' ? e.command : '', e.tool === 'PowerShell'), known)
}

// Every secret name in a shell command, and whether the reading above is sure
// it expands. Shell parsing has edge cases, so the ledger errs towards a
// warning: a name it thinks is literal (in single quotes, escaped, in a
// comment) is still a use, but only a sure use teaches a host.
export function envUses(e, known) {
  if (e.tool !== 'Bash' && e.tool !== 'PowerShell') return []
  const sure = envRefs(e, known)
  const all = refsIn(typeof e.command === 'string' ? e.command : '', known)
  return all.map(name => ({ name, isSure: sure.includes(name) }))
}

const shorten = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

// The redactor's onUse. Synchronous on purpose: the hook API never hands `$`
// to a callback, so the store write waits for the turn's end (saveLedger).
// Returns the line to show when a key went to a host that is new for it.
export function recordUse(e, tags, isRefused) {
  // Placeholders swapped for values, then secret variables read by name
  const viaTags = [...new Set(tags.map(keyFor))]
  const byName = envUses(e, new Set(names.values())).filter(use => !viaTags.includes(use.name))
  const uses = [
    ...viaTags.map(key => ({ key, via: 'placeholder', isSure: true })),
    ...byName.map(use => ({ key: use.name, via: 'env', isSure: use.isSure })),
  ]
  if (uses.length === 0) return undefined
  const { hosts, target } = targetOf(e)
  const command = typeof e.command === 'string' ? shorten(e.command.replace(/\s+/g, ' ').trim(), 160) : ''
  const flagged = []
  for (const { key, via, isSure } of uses) {
    const seen = state.known[key] || []
    // The first host a key goes to is where it is expected to go; a later different one is new.
    // A refused call sent nothing, so it teaches nothing and flags nothing.
    // A use that may not be one (the name looked literal) can warn but never teaches.
    const newHosts = isRefused ? [] : hosts.filter(h => seen.length > 0 && !seen.includes(h))
    if (!isRefused && isSure && hosts.length) state.known[key] = [...seen, ...hosts.filter(h => !seen.includes(h))].slice(-MAX_HOSTS)
    const entry = { at: Date.now(), session: state.session, key, via, tool: e.tool, hosts, newHosts, target, command, agent: e.agentId || 'main', refused: isRefused, ...(isSure ? {} : { maybe: true }) }
    state.entries.push(entry)
    state.unsaved.push(entry)
    if (newHosts.length) flagged.push(`${key}${isSure ? '' : ' (maybe)'} → ${newHosts.join(', ')}`)
  }
  if (state.entries.length > MAX_ENTRIES) state.entries.splice(0, state.entries.length - MAX_ENTRIES)
  return flagged.length ? `secret-box: ⚠ sent to a new host: ${flagged.join('; ')} (/secrets ledger)` : undefined
}

const storeKey = root => `ledger:${root}`
async function projectRoot($) {
  return (await $.session.root().catch(() => '')) || (await $.session.cwd())
}

async function readStore($, root) {
  const held = await $.store.get(storeKey(root), { isVersioned: true })
  const value = held && held.value && typeof held.value === 'object' ? held.value : {}
  return { known: value.known || {}, entries: Array.isArray(value.entries) ? value.entries : [], version: held ? held.version : 0 }
}

// At session start: which hosts each named key has gone to in this project
export async function loadLedger($) {
  try {
    state.session = await $.session.id().catch(() => '')
    const stored = await readStore($, await projectRoot($))
    // Placeholders from an earlier session mean nothing now: names only
    for (const [key, hosts] of Object.entries(stored.known)) {
      if (!key.startsWith('[REDACTED-') && Array.isArray(hosts)) state.known[key] = [...new Set([...(state.known[key] || []), ...hosts])]
    }
  } catch {}
}

// Adds this session's new entries and hosts to the store: a compare-and-set,
// tried a few times, since parallel sessions in one project share the ledger
// One save at a time: a second turn's end waits for the first
let saving = Promise.resolve()
export function saveLedger($) {
  saving = saving.then(() => saveOnce($)).catch(() => undefined)
  return saving
}

async function saveOnce($) {
  if (state.unsaved.length === 0) return
  // The entries this save carries. A use recorded while it is in flight (a
  // subagent's call) joins state.unsaved after them and waits for the next save.
  const batch = state.unsaved.slice()
  const root = await projectRoot($)
  for (let tries = 0; tries < 4; tries++) {
    const stored = await readStore($, root)
    const known = { ...stored.known }
    for (const [key, hosts] of Object.entries(state.known)) {
      if (!key.startsWith('[REDACTED-')) known[key] = [...new Set([...(known[key] || []), ...hosts])].slice(-MAX_HOSTS)
    }
    const value = { known, entries: [...stored.entries, ...batch].slice(-MAX_ENTRIES) }
    const r = await $.store.set(storeKey(root), value, { ifVersion: stored.version })
    if (!r || r.isSet !== false) {
      state.unsaved = state.unsaved.filter(entry => !batch.includes(entry))
      return
    }
  }
}

// /clear (and /resume, /branch, a rewind) swaps the conversation and raises no
// session.start: save what the old one used, then start the list over for the
// new one (a resumed session gets its own entries back from the store). The
// hosts each key has gone to belong to the project, so they stay. Runs from
// session.load and, in case the id changed without it, at a turn's end and
// when the pane draws.
async function switchSession($, loaded) {
  try {
    const id = loaded || (await $.session.id().catch(() => ''))
    if (!id || id === state.session) return
    if (!state.session) {
      // The id was not known yet (no session.start seen): it is this session
      state.session = id
      for (const entry of state.entries) if (!entry.session) entry.session = id
      return
    }
    await saveLedger($)
    const stored = await readStore($, await projectRoot($))
    state.session = id
    // An entry the save could not write stays in state.unsaved: it carries its
    // own session, so a later turn's end writes it once the store takes writes
    state.entries = [...stored.entries, ...state.unsaved].filter(entry => entry.session === id)
    $.ui.invalidate('ui.render')
  } catch {}
}

export function registerLedgerPane(on) {
  on('command.run', { command: 'secrets' }, async ($, e) => {
    const arg = String(e.args || '').trim()
    if (arg && arg !== 'ledger') return { text: 'Usage: /secrets ledger' }
    await $.ui.open({ id: PANE, title: 'Secret ledger' })
    return { text: 'Secret ledger opened.' }
  })

  on('session.load', async ($, e, next) => {
    await saveLedger($)
    const r = await next(e)
    await switchSession($, r && r.id)
    return r
  })

  // The store write waits for the turn's end, off the tool call's path
  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    await saveLedger($).catch(() => undefined)
    await switchSession($)
    return r
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    await switchSession($)
    const { Box, Text } = $.ui.resolve(e)
    const mine = state.entries
    const flagged = mine.filter(entry => entry.newHosts.length)
    const room = Math.max(1, Math.floor((((e.viewport && e.viewport.rows) || 24) - 8) / 2))
    const keys = Object.entries(state.known).filter(([key]) => !key.startsWith('[REDACTED-') || mine.some(entry => entry.key === key))
    const time = at => new Date(at).toTimeString().slice(0, 8)
    return (
      <Box flexDirection="column" paddingX={1}>
        <Box>
          <Text bold>{`${mine.length} secret use${mine.length === 1 ? '' : 's'} this session`}</Text>
          {flagged.length > 0 && <Text color="red" bold>{`  ⚠ ${flagged.length} to a new host`}</Text>}
        </Box>
        {mine.length === 0 && <Text dimColor>No tool call has been handed a secret yet.</Text>}
        {mine.slice(-room).reverse().map(entry => (
          <Box flexDirection="column" marginTop={1}>
            <Text>
              <Text dimColor>{`${time(entry.at)} `}</Text>
              <Text color="yellow">{entry.key}</Text>
              <Text>{` → ${entry.tool} · `}</Text>
              {entry.hosts.length
                ? entry.hosts.map(host => (entry.newHosts.includes(host)
                    ? <Text color="red" bold>{`⚠ ${host} (new host) `}</Text>
                    : <Text color="green">{`${host} `}</Text>))
                : <Text>{`${entry.target} `}</Text>}
              <Text dimColor>{`· ${entry.agent === 'main' ? 'main' : `subagent ${String(entry.agent).slice(0, 8)}`}`}</Text>
              {entry.via === 'env' && <Text dimColor>{` · ${entry.maybe ? 'maybe ' : ''}as $${entry.key}`}</Text>}
              {entry.refused && <Text color="red"> · refused</Text>}
            </Text>
            {entry.command && <Text dimColor>{`   $ ${entry.command}`}</Text>}
          </Box>
        ))}
        {keys.length > 0 && (
          <Box flexDirection="column" marginTop={1}>
            <Text bold>Hosts each key has gone to in this project</Text>
            {keys.map(([key, hosts]) => (
              <Text>
                <Text color="yellow">{key}</Text>
                <Text dimColor>{` ${hosts.join(', ')}`}</Text>
              </Text>
            ))}
          </Box>
        )}
      </Box>
    )
  })
}
