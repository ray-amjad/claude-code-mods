/** @jsx h */
import type { Register, EngineInterface, Timer } from 'claude-code'
import {
  type Deployment,
  type Row,
  IN_FLIGHT,
  LABEL,
  DOT,
  COLOR,
  LABEL_WIDTH,
  num,
  elapsed,
  cut,
  plural,
  targetOf,
  parseList,
  header,
  clock,
  merge,
  isDeployCommand,
  findLinkedBelow,
  eventsUrl,
  splitLines,
  eventText,
  keepLast,
  tellMode,
  shouldTell,
  failureText,
  freshFailures,
  PUSH_SLACK_MS,
} from './queue.ts'

// The Vercel deploy queue of the linked project, drawn as a block in the band
// above the prompt: a header with the counts, then one line per deploy that is
// queued, building, or just finished. It polls `vercel ls` on the host and
// starts no turn, but for one case the `tellClaude` setting governs: a deploy
// that fails is told to Claude (by default only one a push in this session
// started), entering the running turn at its next step.
//
// With a Vercel token (the `vercelToken` setting or VERCEL_TOKEN) and Claude
// Code 2.1.333+, it also follows each building deploy's log with
// $.http.stream: the band shows its newest line, the end of the stream asks
// for a poll at once, and a deploy with a live stream needs no active polling.
//
// A push or a PR merge wakes it: the Bash call that ran `git push`,
// `gh pr merge` or `vercel deploy` puts the block into "waiting" and polls at
// the active rate until a deploy shows up.
//
// Everything with no UI in it lives in ./queue.ts, where a bare Node test
// can reach it.

// The directory `vercel` must run from: the nearest one holding a link file.
// The session's directory first, then the repo root, then a short search for
// a linked package inside a monorepo.
async function findLinkedDir($: EngineInterface, cwd: string): Promise<string | null> {
  if (await $.fs.exists(`${cwd}/.vercel/project.json`)) return cwd

  const root = (await $.session.repo())?.root ?? cwd
  if (root !== cwd && (await $.fs.exists(`${root}/.vercel/project.json`))) return root

  // A walk with $.fs, not `find`: on Windows `find` is find.exe, which searches text.
  return findLinkedBelow(root, (dir) => $.fs.list(dir), (path) => $.fs.exists(path))
}

export const register: Register = (on, options) => {
  const vercelBin = String(options.vercelBin || 'vercel')
  const activeMs = num(options.activePollSeconds, 15) * 1000
  const idleMs = num(options.idlePollSeconds, 60) * 1000
  const holdMs = num(options.holdFinishedMinutes, 5) * 60 * 1000
  const watchMs = num(options.watchAfterPushMinutes, 6) * 60 * 1000
  const maxRows = Math.floor(num(options.maxRows, 8))
  const tell = tellMode(options.tellClaude)
  const LOG_LINES = 30 // build log lines kept per deploy, for the band and for Claude

  // The band reads these; session.start's poll loop writes them. They live
  // out here because the two hooks are separate closures.
  let project = 'vercel'
  let rows: Row[] = [] // the queue on the band, newest first
  let pushedAt: number | null = null // when a push last asked us to look

  // Set by session.start once the project is linked; until then a push has
  // nothing to wake.
  let wake: ((pushed?: boolean) => Promise<void>) | null = null

  // The streamed build logs, by deploy URL, and the streams still open
  const logs = new Map<string, string[]>()
  const streams = new Map<string, AbortController>()
  const opened = new Map<string, number>() // when each deploy's stream last opened
  const own = new Set<string>() // deploys a push in this session started
  const told = new Set<string>() // failed deploys Claude has been told about
  const handled = new Set<string>() // deploys first seen already failed, already shown
  let startedAt = 0 // when the session started: `all` reports nothing older

  const waiting = (now: number): boolean => pushedAt !== null && now - pushedAt < watchMs
  const inFlightRows = (): Row[] => rows.filter((r) => IN_FLIGHT.has(r.d.state))

  on('ui.render', { component: 'AbovePrompt', surface: 'terminal' }, async ($, e, next) => {
    // A survey owns the band while it is up, and there is nothing to draw
    // when the queue is empty and no push is waiting on a deploy.
    if (e.props.hasSurvey) return next(e)
    const now = await $.clock.now()
    if (rows.length === 0 && !waiting(now)) return next(e)

    const { Box, Text } = await $.ui.resolve(e)

    const shown = rows.slice(0, maxRows)
    const hidden = rows.length - shown.length
    // Other mods' bands, drawn under this one with the rows this one leaves.
    // A band below that fails must not take this one with it.
    let below = null
    try {
      below = await next({ ...e, props: { ...e.props, maxRows: Math.max(0, e.props.maxRows - (3 + shown.length)) } })
    } catch {}

    // Two JSX rules of this runtime, learned the hard way: a `.map()` array
    // is not a valid Box child, so it is wrapped in a Fragment; and `key` is
    // a Button prop only, so no row carries one.
    return (
      <Box flexDirection="column">
        <Text dimColor>{header(project, rows)}</Text>
        {waiting(now) && inFlightRows().length === 0 ? (
          <Text dimColor>{`◌ waiting for a deploy   ${elapsed(now - pushedAt!)}`}</Text>
        ) : (
          <Text>{''}</Text>
        )}
        <>
          {shown.map((r) => {
            const d = r.d
            const ref = d.meta?.githubCommitRef ?? ''
            const where = [targetOf(d), ref].filter(Boolean).join(' · ')
            const subject = d.meta?.githubCommitMessage ? cut(d.meta.githubCommitMessage, 72) : ''
            const last = IN_FLIGHT.has(d.state) ? logs.get(d.url)?.at(-1) : undefined
            return (
              <Box flexDirection="column">
                <Box gap={2}>
                  <Text color={COLOR[d.state]}>{`${DOT[d.state]} ${LABEL[d.state].padEnd(LABEL_WIDTH)}`}</Text>
                  <Text dimColor>{where}</Text>
                  <Text>{clock(r, now)}</Text>
                  {subject ? <Text dimColor wrap="truncate-end">{subject}</Text> : <Text>{''}</Text>}
                </Box>
                {last ? <Text dimColor wrap="truncate-end">{`  └ ${last}`}</Text> : <Text>{''}</Text>}
              </Box>
            )
          })}
        </>
        {hidden > 0 ? <Text dimColor>{`  … and ${plural(hidden, 'more')}`}</Text> : <Text>{''}</Text>}
        {below ?? <Text>{''}</Text>}
      </Box>
    )
  })

  // Any shell tool: Bash, PowerShell (Windows) and Monitor. PowerShell is in
  // the Windows build's tool names and not in every other's, so it is typed
  // through `string` here; the matcher takes it all the same.
  on('tool.call', { tool: ['Bash', 'PowerShell' as string as 'Bash', 'Monitor'] }, async ($, e, next) => {
    const input = e as unknown as { command?: unknown }
    const command = typeof input.command === 'string' ? input.command : ''
    if (!isDeployCommand(command)) return next(e)

    // Let the push finish first: Vercel has nothing to report until it lands.
    const result = await next(e)
    await wake?.()
    return result
  })

  on('session.start', async ($, e, next) => {
    // Only where a person is at the prompt: a -p run or the SDK has no band.
    // (The field is `isInteractive`. The old check read `e.interactive`,
    // which does not exist, so it kept the mod off everywhere.)
    if (e.isInteractive === false || e.surface == null) return next(e)
    startedAt = await $.clock.now()

    const dir = await findLinkedDir($, e.cwd)
    if (!dir) {
      $.ui.log('vercel-deploy-status: no .vercel/project.json in this repo, staying quiet')
      return next(e)
    }

    let orgId: string | undefined
    try {
      const link = JSON.parse(await $.fs.read(`${dir}/.vercel/project.json`)) as { projectName?: string; orgId?: string }
      if (link.projectName) project = link.projectName
      orgId = link.orgId
    } catch {
      // The label falls back to "vercel"; the CLI still resolves the link.
    }

    let errorShown = false

    // Streaming needs a token and $.http.stream (2.1.333+). Without either the
    // poll does it all, as before. (An older build has no $.http.stream: the
    // call throws a TypeError, which turns streaming off.)
    let token = String(options.vercelToken || (await $.env.get('VERCEL_TOKEN')) || '')
    const canStream = (): boolean => token !== ''

    // Follow one deploy's build log until it ends, then look now
    const follow = (url: string, now: number) => {
      const ac = new AbortController()
      streams.set(url, ac)
      opened.set(url, now)
      logs.set(url, []) // a stream starts from the first event, so a reopened one starts over
      void (async () => {
        let rest = ''
        try {
          const feed = $.http.stream(
            eventsUrl(url, orgId),
            { headers: { Authorization: `Bearer ${token}` }, timeoutMs: 600_000 },
            { signal: ac.signal },
          )
          for await (const piece of feed) {
            const split = splitLines(rest + (piece.text ?? ''))
            rest = split.rest
            const added = split.lines.map(eventText).filter((t): t is string => t !== null)
            if (added.length) {
              logs.set(url, keepLast(logs.get(url) ?? [], added, LOG_LINES))
              $.ui.invalidate('ui.render')
            }
          }
          const res = await feed.result
          if (res.status === 401 || res.status === 403) {
            // A bad token: one line, then polling alone for the session
            token = ''
            $.ui.log(`vercel-deploy-status: Vercel refused the token (${res.status}), so build logs are off`)
          }
        } catch (err) {
          if (err instanceof TypeError && !logs.get(url)?.length) {
            token = '' // no $.http.stream in this build: poll only
            $.ui.log('vercel-deploy-status: this Claude Code has no $.http.stream (2.1.333+), so build logs are off')
          } else if (!ac.signal.aborted) {
            $.ui.log(`vercel-deploy-status: build log stream: ${err instanceof Error ? err.message : String(err)}`)
          }
        } finally {
          if (streams.get(url) === ac) streams.delete(url)
          // The build ended (or the stream did): the poll says how
          if (!ac.signal.aborted) void wake?.(false)
        }
      })()
    }

    const stopStream = (url: string) => {
      streams.get(url)?.abort()
      streams.delete(url)
    }

    // A deploy failed: tell Claude, once, in the running turn if there is one
    const tellClaude = (d: Deployment) => {
      if (told.has(d.url) || !shouldTell(tell, d, own)) return
      told.add(d.url)
      $.prompt
        .submit({ text: failureText(project, d, logs.get(d.url) ?? [], dir), wait: false })
        .catch((err: unknown) => $.ui.log(`vercel-deploy-status: could not tell Claude: ${err instanceof Error ? err.message : String(err)}`))
    }

    // True while the loop should keep the active rate: a deploy is in flight,
    // or a push is still inside its watch window.
    const poll = async (): Promise<boolean> => {
      let list: Deployment[]
      try {
        const r = await $.process.run([vercelBin, 'ls', '--format', 'json', '--non-interactive'], {
          cwd: dir,
          timeoutMs: 25_000,
        })
        if (r.exitCode !== 0) throw new Error(cut(r.stderr || r.stdout || `exit ${r.exitCode}`, 120))
        list = parseList(r.stdout)
      } catch (err) {
        // One line per outage, not one per poll.
        if (!errorShown) {
          errorShown = true
          $.ui.log(`vercel-deploy-status: ${err instanceof Error ? err.message : String(err)}`)
        }
        return waiting(await $.clock.now())
      }
      errorShown = false

      const now = await $.clock.now()
      const m = merge(rows, list, now, holdMs)
      const fromPush = waiting(now) // a deploy that shows up now is the push's
      // A deploy that failed before any poll saw it in flight: the push's own
      // when it is newer than the push, else (for `all`) any newer than the session
      const pushSince = fromPush && pushedAt !== null ? pushedAt - PUSH_SLACK_MS : Infinity
      const failedUnseen = freshFailures(rows, list, Math.min(pushSince, tell === 'all' ? startedAt : Infinity), handled)
      for (const d of m.started) {
        $.ui.toast(`▲ ${project}: deploy started (${targetOf(d)})`)
        if (fromPush) own.add(d.url)
        pushedAt = null // the deploy we were waiting for is here
      }
      for (const d of m.finished) {
        stopStream(d.url)
        $.ui.toast(`▲ ${project}: ${LABEL[d.state]} after ${elapsed((d.ready ?? now) - d.createdAt)}`, {
          timeoutMs: 8000,
        })
        tellClaude(d)
      }
      for (const d of failedUnseen) {
        handled.add(d.url)
        if (d.createdAt >= pushSince) {
          own.add(d.url)
          pushedAt = null // the deploy we were waiting for is here, already over
        }
        $.ui.toast(`▲ ${project}: ${LABEL[d.state]} after ${elapsed((d.ready ?? now) - d.createdAt)}`, { timeoutMs: 8000 })
        m.rows.push({ d, finishedAt: now })
        tellClaude(d)
      }
      if (failedUnseen.length) m.rows.sort((a, b) => b.d.createdAt - a.d.createdAt)
      rows = m.rows
      // Logs of deploys gone from the band go too
      for (const url of [...logs.keys()]) if (!rows.some((r) => r.d.url === url)) logs.delete(url)
      // Each deploy in flight gets a stream, where one can be had. One that
      // ended while its deploy is still building opens again a minute later at
      // the soonest, so a stream Vercel closes at once never spins.
      for (const r of inFlightRows()) {
        const url = r.d.url
        if (canStream() && !streams.has(url) && now - (opened.get(url) ?? -Infinity) >= 60_000) follow(url, now)
      }
      for (const url of [...opened.keys()]) if (!rows.some((r) => r.d.url === url)) opened.delete(url)
      // A deploy with a live stream needs no active poll: its stream's end asks for one
      return inFlightRows().some((r) => !streams.has(r.d.url)) || waiting(now)
    }

    // One loop at a time. A push that lands while a poll runs asks for one
    // more poll right after it, rather than start a second loop beside it.
    let timer: Timer | null = null
    let polling = false
    let again = false
    const loop = async () => {
      if (polling) {
        again = true
        return
      }
      polling = true
      let active = false
      try {
        do {
          again = false
          active = await poll()
          $.ui.invalidate('ui.render')
        } while (again)
      } catch (err) {
        $.ui.log('vercel-deploy-status: poll failed: ' + (err instanceof Error ? err.message : String(err)))
      } finally {
        polling = false
        // A poll that throws must not end the loop for the session
        timer = $.clock.after(active ? activeMs : idleMs, loop)
      }
    }

    // A push cancels the pending idle wait and looks now.
    // (`$.clock.now()` is a promise, so each read of it is awaited.)
    wake = async (pushed = true) => {
      if (pushed) pushedAt = await $.clock.now()
      $.ui.invalidate('ui.render')
      timer?.cancel()
      timer = null
      void loop()
    }

    // The clocks on the band tick between polls.
    $.clock.every(1000, async () => {
      if (rows.length > 0 || waiting(await $.clock.now())) $.ui.invalidate('ui.render')
    })
    void loop()

    return next(e)
  })
}
