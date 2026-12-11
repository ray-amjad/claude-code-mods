// secret-box: Claude can use a secret without ever seeing it.
//
// Pattern: guard what you can't undo. A secret in the conversation is in the
// transcript for good, so it must never get there:
//   - In: Claude calls request_secret, you paste the value into a masked box,
//     the mod writes it to .env and hands Claude a placeholder.
//   - Out: every secret a tool would show Claude (a `cat .env`, an API answer,
//     a key you paste) is swapped for a placeholder like [REDACTED-SECRET-1a2b3c4d].
//   - Use: a placeholder in a tool's input becomes the real value as the tool
//     runs, so `curl -H "Authorization: Bearer [REDACTED-SECRET-...]"` works.
//   - Never: committing .env is refused, since a pushed key can't be taken back.
//
// The redaction is transcript-redactor, unchanged (./redact.ts, ./detect.ts):
// its hooks do the In, Out and Use. This file adds the box, teaches the vault
// the values in .env, and guards commits (./commit-guard.js). Nothing is written but the env file
// the secret goes to (.env by default) and its .gitignore line.

import { psPlain, redact } from './redact.ts'
import { keepSecret } from './detect.ts'
import { commitBlockReason, isAbsolute, isEnvFile, isWindows } from './commit-guard.js'
import { loadLedger, nameKey, recordUse, registerLedgerPane } from './ledger.jsx'

const TOOL = 'mcp__secret-box__request_secret'
const PANE = 'secret-box'
const DOT = '•'

// The one request being collected right now. The real value lives only here,
// in the mod's memory, until it is saved.
let pending = null // { name, reason, file, value, answer, isInBand, startedAt }

// How long the box waits for the person before it gives up
const WAIT_MS = 10 * 60_000

// A .env key whose name says it holds a secret
const SECRET_NAME = /KEY|TOKEN|SECRET|PASS|PWD|CREDENTIAL|AUTH|PRIVATE|DSN|SALT|SIGNING|WEBHOOK/i
// NAME=, export NAME= or NAME = : the head of a .env line, read and rewritten the same way
const ASSIGNMENT_HEAD = String.raw`(\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*)`
const ASSIGNMENT = new RegExp(`^${ASSIGNMENT_HEAD}(.*)$`, 'gm')
const HEAD = new RegExp(`^${ASSIGNMENT_HEAD}`)
// PowerShell's own ways to move to another folder or repository, read with quoted
// text taken out. Short aliases and a drive switch (D:) count only as a command.
const PS_MOVES = /\b(?:set-location|push-location|pop-location|start-process|setenvironmentvariable)\b|currentdirectory|-workingdirectory|(?:^|[;&|{(])[ \t]*(?:(?:sl|chdir|saps|start)(?![\w-])|[a-z]:[ \t]*(?:$|;|#))/im
// Here-strings, quoted strings (e.g. a commit message) and # comments, set aside as "" and #
const PS_QUOTED = /@(['"])\r?\n[\s\S]*?\r?\n\1@|"[^"]*"|'[^'\n]*'|(?<![^\s;|&{(])#[^\n]*/g
// A quoted path to git run with & stays git: & "C:\Program Files\Git\cmd\git.exe" @a
const psMasked = command => command.replace(PS_QUOTED, (m, _, at) => m[0] === '#' ? '#' : /&[ \t]*$/.test(command.slice(0, at)) && /(?:^["']|[\\/])git(?:\.exe)?["']$/i.test(m) ? 'git' : '""')
// The same call read as the plain git it runs, for the commit guard: & 'git.exe' add .env is git add .env
const psCalledGit = command => command.replace(/&[ \t]*(["'])(?:[^"'\n]*[\\/])?git(?:\.exe)?\1(?![^\s;|&)}])/gi, 'git')

export function register(on, options) {
  // request_secret answers with a live placeholder: keep it live.
  // Each call handed a real value goes into the usage ledger (./ledger.jsx).
  redact(on, options || {}, { name: 'secret-box', liveTools: [TOOL], onUse: recordUse })
  registerLedgerPane(on)

  // 1. Give Claude the tool, and teach the vault the secrets already in .env
  on('session.start', async ($, e, next) => {
    // The box needs a person to paste into, so a headless run gets no request_secret tool
    if (e.isInteractive !== false) {
      await registerBox($)
      await registerLedgerCommand($)
    }
    await learnDotenv($, ['.env'])
    await loadLedger($)
    return next(e)
  })

  // The desktop app and the editors start the session headless (through the
  // SDK) and attach their surface after: the box can draw there, so the tool
  // comes now. A -p run never attaches. A name registered again is replaced.
  on('session.attach', async ($, e, next) => {
    await registerBox($)
    await registerLedgerCommand($)
    return next(e)
  })

  // 2. The guard: .env may be read (its secrets come back hidden), never committed
  //    PowerShell too: read the bash way, with its \ paths as /. A commit after
  //    a move the bash reading can't follow (Set-Location, $env:GIT_DIR) blocks.
  on('tool.call', { tool: /^(Bash|PowerShell)$/ }, async ($, e, next) => {
    const ps = e.tool === 'PowerShell'
    // PowerShell read plainly (see psPlain); it finds Git as git, CD as cd
    const command = ps ? psPlain(String(e.command || '')) : String(e.command || '')
    // git run as a command with splatted arguments (git @a) or an argument array (git $a): the guard can't see what it runs
    if (ps && /(?:^|[;&|{(=])[ \t]*(?:[^\s"';&|]*[\\/])?git(?:\.exe)?(?![\w+.-])(?:[^;|&\n]*?[ \t]@|[ \t]+\$)\w/im.test(psMasked(command))) {
      return { deny: "secret-box: the guard can't read git arguments passed as @array, so it can't check for a commit. Write the git arguments out in full." }
    }
    // $env:GIT_DIR and the like are checked with quotes kept: 'Env:GIT_INDEX_FILE' is a move too
    if (ps && /\bcommit\b/.test(command) && (/env:[\\/]?GIT_(?!(?:AUTHOR|COMMITTER)_(?:NAME|EMAIL|DATE)\b)/i.test(command) || PS_MOVES.test(psMasked(command)))) {
      return { deny: "secret-box: this command changes folder in a way the guard can't follow, so it can't check this commit. Commit in a separate call, or name the folder with git -C." }
    }
    const why = await commitBlockReason($, ps ? psCalledGit(command).replace(/\\/g, '/').replace(/\b(?:git(?:\.exe)?|cd|pushd|popd)\b/gi, w => w.toLowerCase()) : command)
    return why ? { deny: `secret-box: ${why} A pushed key can't be taken back.` } : next(e)
  }).catch(() => ({ deny: 'secret-box: the .env guard failed, so this call is blocked to be safe.' }))

  // 3. A call that reads a .env file: learn its secret values before it runs,
  //    so the redactor hides them in the output even when they look weak
  //    (a word password). Reading .env is fine; its secrets come back hidden.
  on('tool.call', { tool: /^(Bash|PowerShell|Read|Grep|Edit|MultiEdit|NotebookEdit)$/ }, async ($, e, next) => {
    const files = envFiles(e)
    if (files.length > 0) await learnDotenv($, files)
    return next(e)
  }).catch(($, e, next) => (next.called ? next(e) : { deny: 'secret-box: could not check this .env file, so the call is blocked to be safe.' }))

  // @.env would attach the raw file to your prompt
  on('prompt.mention', { path: /(^|[\\/])\.env(\.[\w.-]+)?$/ }, async ($, e, next) =>
    isEnvFile(e.path) ? { deny: 'secret-box: ask Claude to read .env instead; its secrets come back hidden' } : next(e))
    .catch(() => ({ deny: 'secret-box: the .env guard failed' }))

  // 4. The box. Claude calls the tool: open it, wait for you, save, answer.
  on('tool.call', { tool: TOOL }, async ($, e, next) => {
    const name = String(e.name || '').trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      return { result: `"${name}" is not a valid variable name. Use letters, digits and underscores.` }
    }
    // A plain -p run has no one to type into the box
    if ((await $.session.surfaces()).length === 0) {
      return { result: `secret-box needs an interactive session to collect ${name}. Ask the user to run Claude Code interactively.` }
    }
    // .env, .env.local ...: a file name in the project folder, never a path.
    // No empty or trailing part: Windows drops a trailing dot, so .env.example.
    // would write the committed .env.example.
    const file = String(e.file || '.env').trim()
    if (!isEnvFile(file) || !/^\.env(\.[\w-]+)*$/.test(file)) {
      return { result: `"${file}" is not an env file name. Use .env or a name like .env.local, with no folder.` }
    }
    const now = await $.clock.now()
    // A request past its deadline has no loop left waiting on it: drop it
    if (pending && now - pending.startedAt > WAIT_MS) pending = null
    if (pending) return { result: `secret-box is already waiting for ${pending.name}. Ask for one secret at a time.` }

    // `answer` stays undefined until Enter (the value) or Escape (empty).
    // This call's own request: a stalled call that wakes late reads and clears only its own.
    const req = { name, reason: String(e.reason || ''), file, value: '', answer: undefined, isInBand: false, startedAt: now }
    pending = req
    let value
    try {
      const opened = await $.ui.open({ id: PANE, title: 'secret-box', focus: true, closeOnEscape: true, holdToasts: true, rows: 7 })
      // A narrow terminal (under 144 columns) keeps the pane undrawn: use the band above the prompt instead
      if (!opened.isPlaced) {
        req.isInBand = true
        await $.ui.close({ id: PANE })
        $.ui.invalidate('ui.render')
        $.ui.toast(`Claude wants ${name}: press ctrl+x then tab to type it in the box above the prompt`, { timeoutMs: 10000 })
      }

      // A hook's own run time is capped at 10 s, but time inside a mods API call
      // is not counted, so wait for the person in short processes.
      const deadline = now + WAIT_MS
      while (req.answer === undefined && !next.signal.aborted && (await $.clock.now()) < deadline) {
        await pause($)
      }
      value = req.answer
    } catch (err) {
      return { result: `secret-box could not wait for the box: ${String(err && err.message || err).slice(0, 300)}. Nothing was saved.` }
    } finally {
      // Always let go, whatever threw. The hook's own .catch is not enough: when
      // a hook above it in this plugin answers first, that .catch never runs,
      // and a request left set blocks every later call.
      if (pending === req) pending = null
      try { await $.ui.close({ id: PANE }) } catch {}
      $.ui.invalidate('ui.render')
    }
    if (!value) return { result: `The user cancelled. ${name} was not saved.` }

    try {
      // The project root, not the shell's working directory: after a `cd` into a
      // source folder (an Xcode app folder, a src/ that is bundled whole) the key
      // would end up inside the shipped product.
      const dir = (await $.session.root().catch(() => '')) || await $.session.cwd()
      const where = await saveToDotenv($, dir, file, name, value)
      const tag = keepSecret(value)
      nameKey(tag, name)
      $.ui.toast(`${name} saved to ${where}`)
      // The ONLY things Claude learns: the name, the place, and a placeholder
      // The safe way first: a placeholder in a command that leaves the machine
      // (more so with the sandbox off) can be refused as credential leakage,
      // while code that reads the file passes.
      return { result: `The user entered ${name}. It was saved to ${where}. You can't see the value. To use it, prefer code that reads ${name} from that file (or from the environment once the file is loaded). As a fallback, write ${tag} in a command or a file: it becomes the real value when the tool runs and is hidden again in the output. A command that sends the placeholder off the machine, especially with the sandbox disabled, may be refused by the permission check.` }
    } catch (err) {
      return { result: `Saving ${name} failed: ${String(err && err.message || err).slice(0, 300)}` }
    }
  }).catch(async ($, e, next) => {
    // If the hook itself fails (or times out), close the box and tell Claude plainly.
    // Its own request was let go in `finally`; one another call holds is left alone.
    try { await $.ui.close({ id: PANE }) } catch {}
    $.ui.invalidate('ui.render')
    $.ui.log('request_secret failed: ' + String(next.error && next.error.message).slice(0, 300))
    return { result: 'secret-box failed before anything was saved. Nothing was written.' }
  })

  // Draw the box, in our pane or (narrow terminal) in the band above the prompt
  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e.requestId !== PANE || !pending) return next(e)
    return drawBox($, e, pending)
  })
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (!pending || !pending.isInBand) return next(e)
    return drawBox($, e, pending)
  })

  // Escape (or any close) on the pane before Enter means cancel
  on('ui.close', async ($, e, next) => {
    if (e.id === PANE && pending && !pending.isInBand) pending.answer = ''
    return next(e)
  }).catch(($, e, next) => next(e))
}

// One short wait, in a process, so it is not the hook's own time. Mac and
// Linux have `sleep`. A native Windows terminal does not, so there node waits
// where it is installed, else ping, which every Windows has (about 1 s).
export const WAITS = {
  unix: [['sleep', '0.3']],
  windows: [['node', '-e', 'setTimeout(() => {}, 300)'], ['ping', '-n', '2', '127.0.0.1']],
}
let waits = null
async function pause($) {
  waits ||= [...((await isWindows($)) ? WAITS.windows : WAITS.unix)]
  for (;;) {
    try {
      return await $.process.run(waits[0], { timeoutMs: 5000 })
    } catch (err) {
      // Only a command that is not there moves on to the next one
      if (waits.length > 1 && isNotFound(err)) waits.shift()
      else throw err
    }
  }
}
export function isNotFound(err) {
  return /ENOENT|not found/i.test(String((err && err.message) || err))
}


// /secrets ledger, where someone can type it: an interactive session, or a
// surface that attached to a headless one. A name registered again is replaced.
async function registerLedgerCommand($) {
  try {
    await $.command.register({ name: 'secrets', description: 'secret-box: /secrets ledger shows every tool call that used a secret' })
  } catch {}
}

// The request_secret tool: what Claude reads about it
async function registerBox($) {
  await $.tool.register({
    name: 'request_secret',
    description:
      'Ask the user for a secret (API key, token, password) without it ever entering the conversation. ' +
      'The user pastes it into a masked box and the mod saves it to the project .env (or the env file named ' +
      'in `file`, such as .env.local). You get back the ' +
      'variable name, the absolute path of the file it was saved to, and a placeholder like ' +
      '[REDACTED-SECRET-1a2b3c4d]. Prefer code that reads the variable from that file. A placeholder written ' +
      'in a command or file becomes the real value when the tool runs, but a command that sends it off the ' +
      'machine can be refused by the permission check. Use this INSTEAD of asking the user to ' +
      'paste a secret into chat.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Environment variable name, e.g. STRIPE_SECRET_KEY' },
        reason: { type: 'string', description: 'One short line telling the user why it is needed' },
        file: { type: 'string', description: 'Env file in the project folder to save to, e.g. .env.local. Default .env' },
      },
      required: ['name', 'reason'],
    },
    isDeferred: false,
  })
}

// The .env files a tool call reads or names, as written in the call
function envFiles(e) {
  const direct = [e.file_path, e.notebook_path, e.path].filter(isEnvFile)
  const command = String(e.command || '')
  if (e.tool !== 'PowerShell') {
    const named = command.match(/(?:^|[^\w.\/-])((?:[\w.\/-]*\/)?\.env(?:\.[\w.-]+)?)(?![\w.-])/g) || []
    return [...direct, ...named.map(m => m.replace(/^[^\w.\/-]/, '')).filter(isEnvFile)]
  }
  // PowerShell writes Windows paths too (config\.env, C:\app\.env, "C:\My Project\.env"); in Bash a \ escapes
  const quoted = [...command.matchAll(/"([^"\n]*?\.env(?:\.[\w.-]+)?)"|'((?:[^'\n]|'')*?\.env(?:\.[\w.-]+)?)'/g)].map(m => m[1] ?? m[2].replace(/''/g, "'"))
  const named = command.match(/(?:^|[^\w.\/\\-])((?:[A-Za-z]:)?(?:[\w.\/\\-]*[\/\\])?\.env(?:\.[\w.-]+)?)(?![\w.-])/g) || []
  return [...direct, ...quoted.filter(isEnvFile), ...named.map(m => m.replace(/^[^\w.\/\\-]/, '')).filter(isEnvFile)]
}

// Read .env files and hand every secret-named value to the vault, so it is
// hidden wherever it turns up. Never throws: a file it can't read teaches it
// nothing, and the redactor still scans the output.
async function learnDotenv($, files) {
  let cwd = ''
  try { cwd = await $.session.cwd() } catch {}
  for (const f of files) {
    try {
      if (f.startsWith('~/')) continue
      const path = isAbsolute(f) ? f : cwd + '/' + f
      if (!(await $.fs.exists(path))) continue
      for (const m of (await $.fs.read(path)).matchAll(ASSIGNMENT)) {
        if (!SECRET_NAME.test(m[2])) continue
        // The value as the file holds it and as it means: a command can print either
        const raw = m[3].trim()
        for (const value of new Set([unquote(raw), raw.replace(/^["']|["']$/g, '')])) {
          if (value.length >= 6) nameKey(keepSecret(value), m[2])
        }
      }
    } catch {}
  }
}


// The field shows dots; the real text is kept in `p.value`, never drawn.
function drawBox($, e, p) {
  const { Box, Text, Input } = $.ui.resolve(e)
  return (
    <Box flexDirection="column" paddingX={1}>
      <Text bold>Claude is asking for <Text color="yellow">{p.name}</Text></Text>
      {p.reason ? <Text dimColor>{p.reason}</Text> : null}
      <Input
        key="secret"
        label="value "
        placeholder="paste it here, it stays masked"
        value={DOT.repeat(p.value.length)}
        submitLabel="save"
        autoFocus
        onInput={text => {
          // Everything up to the first non-dot is the part we already hold;
          // the rest is what was just typed or pasted. Backspace shortens the dots.
          let kept = 0
          while (kept < text.length && text[kept] === DOT) kept++
          p.value = p.value.slice(0, Math.min(kept, p.value.length)) + text.slice(kept)
          $.ui.invalidate('ui.render')
        }}
        onSubmit={() => { p.answer = p.value }}
      />
      <Text dimColor>{p.value.length ? `${p.value.length} characters · ` : ''}Enter saves · {p.isInBand ? 'ctrl+x tab to focus, Enter on empty cancels' : 'Esc cancels'} · Claude never sees the value</Text>
    </Box>
  )
}

async function saveToDotenv($, cwd, file, name, value) {
  // A file git tracks would carry the secret into the next commit: refuse it
  let tracked = null
  try { tracked = await $.process.run(['git', 'ls-files', '--error-unmatch', file], { cwd }) } catch {}
  if (tracked && tracked.exitCode === 0) throw new Error(`${file} is tracked by git, so a secret in it would be committed. Pick another file.`)

  // .gitignore first: if that write fails, the secret is never on disk un-ignored
  // C:\proj\.env on Windows, not C:\proj/.env: Claude may copy the path into a command
  const sep = /^[A-Za-z]:\\|^\\\\/.test(cwd) ? '\\' : '/'
  const gi = cwd + sep + '.gitignore'
  const ignore = (await $.fs.exists(gi)) ? await $.fs.read(gi) : ''
  const isIgnored = await gitIgnores($, cwd, file, ignore)
  if (!isIgnored) await $.fs.write(gi, ignore + (ignore && !ignore.endsWith('\n') ? '\n' : '') + file + '\n')

  const path = cwd + sep + file
  const old = (await $.fs.exists(path)) ? await $.fs.read(path) : ''
  // A file written with CRLF (Windows) keeps CRLF on the line we write
  const eol = old.includes('\r\n') ? '\r' : ''
  const line = `${name}=${quote(value)}${eol}`
  const lines = old.split('\n').filter((l, i, all) => !(i === all.length - 1 && l === ''))
  const at = lines.findIndex(l => HEAD.exec(l)?.[2] === name)
  if (at >= 0) lines[at] = (/^\s*export\s/.test(lines[at]) ? 'export ' : '') + line
  else lines.push(line)
  await $.fs.write(path, lines.join('\n') + '\n')
  return path + (isIgnored ? '' : ` (and added ${file} to ${gi})`)
}

// Whether git already ignores the file (any pattern, e.g. `.env*.local`).
// Outside a repository, look for the plain patterns in .gitignore instead.
async function gitIgnores($, cwd, file, ignore) {
  let r = null
  try { r = await $.process.run(['git', 'check-ignore', '-q', file], { cwd }) } catch {}
  if (r && (r.exitCode === 0 || r.exitCode === 1)) return r.exitCode === 0
  const plain = [file, '/' + file, '.env*', ...(file === '.env' ? ['*.env'] : [])]
  return ignore.split('\n').some(l => plain.includes(l.trim()))
}

// Plain values stay bare; anything with spaces, quotes or # gets double quotes.
function quote(v) {
  return /^[A-Za-z0-9_\-.\/:+=@]*$/.test(v) ? v : '"' + v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n') + '"'
}

// The value a .env line holds: quote's escapes undone in double quotes, so a
// saved value is learned again as itself. Only the escapes quote writes (\\, \" and
// \n) are undone: a hand-written backslash before anything else is kept as written
function unquote(v) {
  if (/^"(?:[^"\\]|\\.)*"$/.test(v)) return v.slice(1, -1).replace(/\\(.)/g, (all, c) => (c === 'n' ? '\n' : c === '\\' || c === '"' ? c : all))
  return v.replace(/^["']|["']$/g, '')
}
