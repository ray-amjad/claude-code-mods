// cache-clock: one line above the prompt that shows how full the context is
// and how long until the prompt cache goes cold.

// Defaults, in minutes. Each can be changed with an environment variable.
const DEFAULT_MAIN_TTL_MIN = 60 // main session cache (matches what the transcripts record)
const DEFAULT_SUB_TTL_MIN = 5 // subagent cache
const DEFAULT_WARN_MIN = 5 // toast (and the onWarning action) when this much is left

const MIN = 60_000

// State shared by the hooks below
const cfg = { mainTtl: DEFAULT_MAIN_TTL_MIN * MIN, subTtl: DEFAULT_SUB_TTL_MIN * MIN, warn: DEFAULT_WARN_MIN * MIN, sound: false, pinned: false, onWarning: 'handoff', handoffDir: '' }
let ttlSource = 'assumed' // 'measured' once Claude Code or the transcript says which TTL
let mainAt = 0 // when the main session last sent a request (ms)
let subAt = 0 // when a subagent last sent one
let warned = false // toast already shown for this warm period
let wentCold = false // "went cold" already shown
let working = false // a turn is running
let handedOff = false // handoff done since the user last sent something
/** @type {import('claude-code').SessionContextUsage | null} */
let context = null // { tokens, window, percent } from $.session.usage()
/** @type {string | null} */
let transcript = null // path to this session's .jsonl
let headless = false // -p / SDK session: no band, so skip the transcript reads too
/** @type {import('claude-code').SessionPromptCache | null} */
let cache = null // Claude Code's own promptCache figures (2.1.333+), null on older versions
/** @type {{ causes: import('claude-code').PromptCacheMissCause[], tokens?: number } | null} */
let miss = null // { causes, tokens } of the newest miss, shown until the user's next prompt

// Read a number of minutes from an env var, or keep the default
function minutes(value, fallback) {
  const n = parseFloat(value ?? '')
  return Number.isFinite(n) && n > 0 ? n * MIN : fallback
}

const ACTIONS = ['handoff', 'off']

// What the warning does: the env var, then the old CACHE_CLOCK_AUTO_HANDOFF=0, then the setting.
// The old 'compact' choice means 'off' now: Claude Code's own idle compaction does that job.
export function pickAction(envAction, envAutoHandoff, setting) {
  let action = envAction ?? (envAutoHandoff === '0' ? 'off' : setting)
  if (action === 'compact') action = 'off'
  return ACTIONS.includes(action) ? action : 'handoff'
}

async function loadConfig($, options) {
  const main = await $.env.get('CACHE_CLOCK_MAIN_TTL_MIN')
  const pinned = minutes(main, null)
  cfg.mainTtl = pinned ?? DEFAULT_MAIN_TTL_MIN * MIN
  cfg.pinned = pinned !== null // a valid value you set wins over the transcript
  cfg.subTtl = minutes(await $.env.get('CACHE_CLOCK_SUB_TTL_MIN'), DEFAULT_SUB_TTL_MIN * MIN)
  cfg.warn = minutes(await $.env.get('CACHE_CLOCK_WARN_MIN'), DEFAULT_WARN_MIN * MIN)
  cfg.sound = (await $.env.get('CACHE_CLOCK_SOUND')) === '1'
  cfg.handoffDir = (await $.env.get('CACHE_CLOCK_HANDOFF_DIR')) ?? ''
  // The plugin setting, unless an env var overrides it. CACHE_CLOCK_AUTO_HANDOFF=0 still means off.
  cfg.onWarning = pickAction(await $.env.get('CACHE_CLOCK_ON_WARNING'), await $.env.get('CACHE_CLOCK_AUTO_HANDOFF'), options?.onWarning)
}

// On 2.1.333+, Claude Code says itself how the cache stands: warm or not, when
// it expires, its TTL and why it last missed. Read it from $.session.usage()
// and session.measure. Older versions leave it out: then the transcript (below).
export function causeText(cause) {
  if (cause === 'ttl_expired_5m') return 'expired after 5m'
  if (cause === 'ttl_expired_1h') return 'expired after 1h'
  if (cause === 'likely_server_side') return 'server side'
  return String(cause).replace(/_/g, ' ')
}

// One line for the band, the toast and /cache-clock: 'missed: tools changed, 182k re-sent'
export function missText(m) {
  return 'missed: ' + m.causes.map(causeText).join(', ') + (m.tokens ? ', ' + fmtTokens(m.tokens) + ' re-sent' : '')
}

// Was this reading a new miss? A new list of causes, or the same list after a
// reading that was cold (two expiries in a row). Returns the miss, or null.
// The tokens re-sent are what the reading before said a cold request would cache again.
export function newMiss(before, after) {
  const causes = after?.lastMissCauses
  if (!causes?.length) return null
  const same = JSON.stringify(before?.lastMissCauses ?? null) === JSON.stringify(causes)
  if (same && before?.isWarm !== false) return null
  return { causes, tokens: before?.recacheTokens }
}

async function readCache($, next) {
  if (!next) return
  const before = cache
  const endBefore = deadline()
  cache = next
  if (!cfg.pinned) {
    cfg.mainTtl = next.ttl === '5m' ? 5 * MIN : 60 * MIN
    ttlSource = 'measured'
  }
  // Claude Code moved the expiry later (a request no turn.step told us of): warn again
  if (deadline() > endBefore + 1000) { warned = false; wentCold = false }
  const m = newMiss(before, next)
  if (m && !headless) {
    miss = m
    toast($, 'Prompt cache ' + missText(m) + (m.tokens ? ' at full price.' : '.'))
  }
}

// Our notices are floating toasts, not a line on the notification bar
// (`place: "bar"`): a bar line waits behind Claude Code's own notices that stay
// until resolved, such as the /remote-control tip it puts there after about
// 20 idle minutes, so on a real 1h cache the warning never showed and `cache
// cold` showed only once typing began (seen on Windows, 2.1.333). Each notice
// fires once: the warning and `cache cold` once per warm stretch, a miss once
// per new miss, so they do not pile up, and each leaves after its timeout.
function toast($, text, opts = {}) {
  $.ui.toast(text, { timeoutMs: opts.timeoutMs ?? 10_000 })
}

// When the main cache goes cold: Claude Code's expiry where it has one, else
// the last request plus the TTL. A request in flight has moved neither yet,
// so the later of the two wins. A pinned TTL (CACHE_CLOCK_MAIN_TTL_MIN) is
// your own clock, so it ignores Claude Code's.
function deadline() {
  const ours = mainAt ? mainAt + cfg.mainTtl : 0
  if (cfg.pinned || !cache) return ours
  return Math.max(ours, cache.expiresAt ?? 0)
}

// The real TTL: each assistant row in the transcript says which cache bucket
// it wrote to (ephemeral_1h or ephemeral_5m). Read the newest main-thread one.
async function readTtl($) {
  if (!transcript || cfg.pinned || cache) return // Claude Code's own figure wins
  for (const row of (await lastRows($, transcript)).reverse()) {
    if (!row.includes('"cache_creation"')) continue
    let msg
    try { msg = JSON.parse(row) } catch { continue }
    if (msg.type !== 'assistant' || msg.isSidechain) continue
    const cc = msg.message?.usage?.cache_creation ?? {}
    if (cc.ephemeral_1h_input_tokens > 0) { cfg.mainTtl = 60 * MIN; ttlSource = 'measured'; return }
    if (cc.ephemeral_5m_input_tokens > 0) { cfg.mainTtl = 5 * MIN; ttlSource = 'measured'; return }
    // a pure cache read does not say which bucket; look further back
  }
}

const TAIL_ROWS = 300

// The transcript's last TAIL_ROWS rows. A long session's transcript is past the
// 4 MiB $.fs.read takes, so a command reads its end: `tail` on Mac and Linux,
// PowerShell on Windows, which has no tail (the path goes in an env var, not
// the script). If the command fails, $.fs.read is the last resort.
export function tailCommand(isWindows, path) {
  if (!isWindows) return [['tail', '-n', String(TAIL_ROWS), path], {}]
  const script =
    '$r = New-Object IO.StreamReader((New-Object IO.FileStream($env:CACHE_CLOCK_FILE, "Open", "Read", "ReadWrite")), [Text.Encoding]::UTF8); ' +
    '$q = New-Object System.Collections.Generic.Queue[string]; ' +
    'while ($null -ne ($l = $r.ReadLine())) { $q.Enqueue($l); if ($q.Count -gt ' + TAIL_ROWS + ') { [void]$q.Dequeue() } }; ' +
    '$b = [Text.Encoding]::UTF8.GetBytes(($q -join "`n") + "`n"); [Console]::OpenStandardOutput().Write($b, 0, $b.Length)'
  return [['powershell', '-NoProfile', '-NonInteractive', '-Command', script], { env: { CACHE_CLOCK_FILE: path } }]
}
async function lastRows($, path) {
  try {
    const [argv, init] = tailCommand((await $.env.get('OS')) === 'Windows_NT', path)
    const r = await $.process.run(argv, init)
    if (r.exitCode === 0) return lastLines(r.stdout, TAIL_ROWS)
  } catch {}
  return lastLines(await $.fs.read(path).catch(() => ''), TAIL_ROWS)
}

// The last n lines of a file's text, CRLF or LF
export function lastLines(text, n) {
  const lines = String(text).split(/\r?\n/)
  if (lines[lines.length - 1] === '') lines.pop()
  return lines.slice(-n)
}

// 47:05 or 3:09
function clock(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000))
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0')
}

function fmtTokens(n) {
  if (n >= 1_000_000) return +(n / 1_000_000).toFixed(1) + 'M'
  return n >= 1000 ? Math.round(n / 1000) + 'k' : String(n)
}

// Everything the band shows, as plain pieces so /cache-clock can print it too
function snapshot(now) {
  const end = deadline()
  const left = end ? end - now : 0
  const subLeft = subAt ? subAt + cfg.subTtl - now : 0
  // Colour: green, then yellow in the last quarter, red inside the warning window
  let color = 'green'
  if (!end || left <= 0) color = 'gray'
  else if (left <= cfg.warn) color = 'red'
  else if (left <= cfg.mainTtl / 4) color = 'yellow'
  const ttl = (cfg.mainTtl >= 60 * MIN ? cfg.mainTtl / (60 * MIN) + 'h' : cfg.mainTtl / MIN + 'm') + ' ttl ' + (cfg.pinned ? 'set' : ttlSource)
  const cacheText = !end ? 'cache: no request yet' : left > 0 ? 'cache ' + clock(left) + ' left' : 'cache cold'
  let ctx = 'ctx --'
  if (context?.tokens) {
    const pct = context.percent ?? Math.round((context.tokens / context.window) * 100)
    const filled = Math.round(pct / 10)
    ctx = 'ctx ' + fmtTokens(context.tokens) + '/' + fmtTokens(context.window) + ' ' + pct + '% ' + '▰'.repeat(filled) + '▱'.repeat(10 - filled)
  }
  const sub = subLeft > 0 ? 'sub ' + clock(subLeft) : null
  return { color, cache: cacheText, ttl, ctx, sub, left, missed: miss ? missText(miss) : null }
}

function asText(s) {
  return [s.cache + ' (' + s.ttl + ')', s.missed, s.ctx, s.sub].filter(Boolean).join('  |  ')
}

// The handoff prompt. The marker lets prompt.submit tell it from the user's own prompts.
const HANDOFF_MARKER = 'cache-clock handoff'

// One note per session, so parallel sessions in one folder never overwrite
// each other's. It goes to CACHE_CLOCK_HANDOFF_DIR, else the project root
// (not the shell's current folder, which a `cd` can move into a nested repo).
export function handoffPath(dir, sessionId) {
  return dir.replace(/[\\/]+$/, '') + '/HANDOFF-' + String(sessionId).slice(0, 8) + '.md'
}
function handoffText(file) {
  return '(' + HANDOFF_MARKER + ') The prompt cache goes cold soon and the user has not replied. While the cache is still warm, write a short handoff note to ' + file + ': the goal, what is done, what is next, open questions, and the key files. Keep it brief, and write it even if the session has been short. Do nothing else. A fresh session will start from it if the user does not come back.'
}

// A main-session request just read or wrote the cache: a full TTL again
function restartMain(now) {
  mainAt = now
  warned = false
  wentCold = false
}

// /recap and /btw send the whole conversation to the model as a side request.
// It reads the main cache, so it keeps it warm, but it is no turn, so no
// turn.step fires for it (#15). Only a warm cache counts: a cold one the side
// request may not write back at the main TTL, so the band stays honest. A bare
// /btw asks nothing and sends nothing.
async function sideRequest($, e, next) {
  const now = await $.clock.now()
  const asks = e.command !== 'btw' || String(e.args ?? '').trim() !== ''
  if (asks && deadline() > now) restartMain(now)
  return next(e)
}

// Once a second: warn near expiry, note when it goes cold, redraw the band
async function tick($) {
  const s = snapshot(await $.clock.now())
  const started = deadline() > 0
  if (started && s.left > 0 && s.left <= cfg.warn && !warned) {
    warned = true
    // Idle and nothing done since the user's last message: act while the cache is warm
    if (cfg.onWarning !== 'off' && !working && !handedOff) {
      handedOff = true
      const file = handoffPath(cfg.handoffDir || (await $.session.root()), await $.session.id())
      toast($, 'Prompt cache goes cold in ' + clock(s.left) + '. No reply, so Claude is writing ' + file.split(/[\\/]/).pop() + ' while it is warm.', { timeoutMs: 10_000 })
      $.prompt.submit({ text: handoffText(file) }).catch(() => {}) // waits for idle; don't await in the tick
    } else {
      toast($, 'Prompt cache goes cold in ' + clock(s.left) + '. Send something to keep it warm.', { timeoutMs: 10_000 })
    }
    if (cfg.sound) $.audio.play({ asset: 'sounds/cooling.wav' }).catch(() => {})
  }
  if (started && s.left <= 0 && !wentCold) {
    wentCold = true
    const tokens = cache?.recacheTokens ? ' (' + fmtTokens(cache.recacheTokens) + ' tokens)' : ''
    toast($, 'Prompt cache is cold. The next message re-sends the whole context' + tokens + ' at full price.', { timeoutMs: 10_000 })
  }
  $.ui.invalidate('ui.render')
}

/**
 * @param {import('claude-code').On} on
 * @param {import('claude-code').PluginOptions} options
 */
export function register(on, options) {
  on('session.start', async ($, e, next) => {
    // Headless (-p, SDK): no band, and the timer would submit handoff turns
    // or compact with nobody at the prompt. Do nothing.
    headless = e.isInteractive === false
    if (headless) return next(e)
    await loadConfig($, options)
    const usage = await $.session.usage()
    context = usage.context
    await readCache($, usage.promptCache)
    // classic.SessionStart fires before this, so the transcript path is known: read the TTL
    // here, unless Claude Code already said it
    await readTtl($).catch(() => undefined)
    await $.command.register({ name: 'cache-clock', description: 'Print the cache countdown and context use' })
    $.clock.every(1000, () => tick($))
    return next(e)
  })

  // On a resume, the session tells us how long ago the last answer was,
  // so the clock picks up where it left off. This fires before session.start, so
  // it can't tell a headless session yet: session.start does the TTL read.
  on('classic.SessionStart', async ($, e, next) => {
    transcript = e.transcript_path ?? transcript
    if (e.seconds_since_last_response != null) mainAt = (await $.clock.now()) - e.seconds_since_last_response * 1000
    return next(e)
  }).catch(($, e, next) => (next.called ? undefined : next(e))) // never block the session on our error

  // Track whether a turn is running, so the warning action never queues behind one
  on('turn.start', async ($, e, next) => { working = true; return next(e) })
  on('turn.complete', async ($, e, next) => { working = false; return next(e) })

  // A prompt from the user (not our own handoff) re-arms the warning action
  on('prompt.submit', async ($, e, next) => {
    if (!String(e.text ?? '').includes(HANDOFF_MARKER)) { handedOff = false; miss = null }
    return next(e)
  })

  // Every request to the model refreshes its cache: restart the right clock
  on('turn.step', async function* ($, e, next) {
    const now = await $.clock.now()
    if (e.agentId) subAt = now
    else restartMain(now)
    yield* next(e)
  })

  // /recap and /btw: a side request that keeps the main cache warm
  // (a hook that fails is skipped and the command still runs)
  on('command.run', { command: 'recap' }, sideRequest)
  on('command.run', { command: 'btw' }, sideRequest)

  // After each turn, check which TTL the API actually used
  on('classic.Stop', async ($, e, next) => {
    transcript = e.transcript_path ?? transcript
    if (!headless) await readTtl($)
    return next(e)
  }).catch(($, e, next) => (next.called ? undefined : next(e)))

  // Context and prompt cache figures, pushed as they move
  on('session.measure', async ($, e, next) => {
    context = e.context
    if (!headless) await readCache($, e.promptCache)
    return next(e)
  })

  // The band itself: our own row above the prompt. Each mod has its own row
  // there (AbovePromptList stacks them), so the other mods' bands are not ours to draw.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    const s = snapshot(await $.clock.now())
    // Pieces in order of importance; drop from the end until it fits one line
    /** @type {{ text: string, style: Record<string, unknown> }[]} */
    const pieces = [{ text: '◷ ' + s.cache, style: { color: s.color, weight: s.color === 'red' ? 'bold' : 'regular' } }]
    if (s.missed) pieces.push({ text: s.missed, style: { color: 'yellow' } })
    pieces.push({ text: s.ctx, style: {} })
    if (s.sub) pieces.push({ text: s.sub, style: { dimColor: true } })
    pieces.push({ text: s.ttl, style: { dimColor: true } })
    const SEP = '  ·  '
    while (pieces.length > 1 && pieces.map((p) => p.text).join(SEP).length > e.props.bodyColumns) pieces.pop()
    const parts = pieces.flatMap((p, i) => i ? [h(Text, { dimColor: true }, SEP), h(Text, p.style, p.text)] : [h(Text, p.style, p.text)])
    return /** @type {import('claude-code').RenderElement} */ (h(Box, {}, h(Text, { wrap: 'truncate-end' }, ...parts)))
  })

  on('command.run', { command: 'cache-clock' }, async ($) => {
    await readTtl($)
    return { text: asText(snapshot(await $.clock.now())) }
  })
}
