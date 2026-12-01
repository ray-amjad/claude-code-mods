# cache-clock

A Claude Code mod that puts one line above the prompt: how long until the prompt cache goes cold, how full the context window is, and a separate clock for subagents while one is warm.

![cache-clock: the band above the Claude Code prompt, showing 59:08 left on the cache, context at 54k of 1M, a subagent clock and the measured 1h TTL](screenshot.png)

Every request to the model writes the conversation to the prompt cache. If the next request arrives before the cache expires, everything so far is read back at a fraction of the price. If it arrives after, the whole context is sent again at full price. Claude Code never shows you which side of that line you are on. This does.

- The countdown restarts on every model request. Subagent requests run their own `sub` clock.
- It turns yellow in the last quarter and red near the end, and pops a toast when the warning time is reached (optionally with a sound).
- At zero it says `cache cold`, and a notice tells you the next message is a full-price write, with how many tokens that is when Claude Code says.
- The TTL and the expiry come from Claude Code itself (2.1.333 and later): it says whether the cache is warm, when it expires and which TTL it has, and the band says `measured`. On older versions the mod reads the TTL from the session transcript instead, as before.
- When a request misses the cache, the band says why and how much was sent again, for example `missed: tools changed, 182k re-sent`, until your next prompt. The reasons are Claude Code's own: the system prompt, the tools or the model changed, the cache expired, and so on. Needs 2.1.333 or later.
- Its notices (the warning, `cache cold`, a miss) are floating toasts that leave after 10 seconds. Each fires once (the warning and `cache cold` once per warm stretch, a miss once per new miss), so they do not pile up.
- At the warning, if Claude is idle and you haven't replied, it acts while the cache is still warm. You pick what it does in the plugin's settings (`onWarning`):
  - `handoff` (the default): Claude writes a handoff note, `HANDOFF-<first 8 characters of the session id>.md`, in the project root, in case you don't come back. Each session has its own file, so parallel sessions in one folder don't overwrite each other.
  - `off`: just the toast.

  It runs once per idle stretch and re-arms when you send a message.
- Want the session compacted instead? Use Claude Code's own idle compaction (2.1.299 and later, on by default): a conversation of 200K+ tokens left idle for about 54 minutes is compacted before its one-hour cache expires. Turn it on or off with `Idle compaction` in `/config`, and change the 200K minimum with `CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS`. The mod's own `compact` option is gone; a saved `compact` now acts as `off`.
- `/cache-clock` prints the same line as text.

Does nothing in -p / SDK sessions.

The handoff is the only thing it sends to Claude: one short turn on a warm cache.

## What's new in 0.6.1

- The warning, `cache cold` and miss notices are floating toasts again. In 0.6.0 they were one line on the notification bar, but Claude Code puts its own `/remote-control` tip on that line after about 20 idle minutes, and a bar line waits behind it: on a real 1h cache the warning never showed and `cache cold` showed only once you began typing.

## What's new in 0.6.0

- The band and a notice say why the cache last missed, and how many tokens went again at full price.
- The countdown uses Claude Code's own expiry and TTL instead of reading the transcript.

These need Claude Code 2.1.333 or later. On an older version the mod works as before.

## Install

```
claude plugin marketplace add ray-amjad/claude-code-mods
claude plugin install cache-clock@claude-code-mods
```

Or inside Claude Code: `/plugin marketplace add ray-amjad/claude-code-mods`, then `/plugin install cache-clock@claude-code-mods`.

## Settings

`onWarning` is a plugin setting: set it with `/plugin configure cache-clock@claude-code-mods`. The rest are optional environment variables. Minutes may be fractional.

| Variable | Default | What it does |
| :- | :- | :- |
| `CACHE_CLOCK_MAIN_TTL_MIN` | 60 | Main session TTL. Setting it pins it; otherwise it comes from Claude Code, or from the transcript before 2.1.333. |
| `CACHE_CLOCK_SUB_TTL_MIN` | 5 | Subagent TTL |
| `CACHE_CLOCK_WARN_MIN` | 5 | Toast, the onWarning action and the colour red when this much is left |
| `CACHE_CLOCK_ON_WARNING` | the setting | `handoff` or `off`; overrides the plugin setting |
| `CACHE_CLOCK_AUTO_HANDOFF` | on | `0` means `off` (kept from older versions) |
| `CACHE_CLOCK_HANDOFF_DIR` | project root | Folder the handoff notes go to |
| `CACHE_CLOCK_SOUND` | off | `1` plays `sounds/cooling.wav` with the warning toast |

To watch the whole cycle in two minutes:

```bash
CACHE_CLOCK_MAIN_TTL_MIN=2 CACHE_CLOCK_WARN_MIN=1.5 claude
```

## How it works

- Every `turn.step` (one per model request) restarts the main clock, or the `sub` clock when the step carries an `agentId`. A one second `$.clock.every` redraws the band and checks the warning.
- `/recap` and `/btw` send the conversation to the model outside a turn, so no `turn.step` fires for them. Their request reads the main cache all the same, so a `command.run` hook on each restarts the main clock too, while the cache is still warm (a bare `/btw` sends nothing and is ignored).
- On 2.1.333 and later, `$.session.usage()` at start and each pushed `session.measure` carry `promptCache`: `ttl`, `expiresAt`, `lastMissCauses` and `recacheTokens`. The clock runs to the later of Claude Code's `expiresAt` and the last request plus the TTL (a request in flight has not moved `expiresAt` yet). A new list of miss causes, or the same list after a cold reading, is a new miss. The tokens re-sent are the `recacheTokens` of the reading before it.
- Without `promptCache` (older versions), after each turn it reads the end of the session transcript for the newest main-thread `usage.cache_creation`: tokens in `ephemeral_1h` mean 1 hour, `ephemeral_5m` mean 5 minutes. On `--resume` it seeds the clock from the session's `seconds_since_last_response`.
- Context comes from `$.session.usage()` at start, then the pushed `session.measure` figures.
- Notices go through a plain `$.ui.toast` with a 10 s timeout, not `place: "bar"`: a bar line steps back for Claude Code's own notices that stay until resolved, such as its idle `/remote-control` tip, so it can stay hidden for the whole idle stretch the warning is for.
- Each mod has its own row of the band, so cache-clock draws only its own line.
- The warning action: when the warning fires, no turn is running (`turn.start`/`turn.complete`) and nothing has run since your last prompt, `handoff` calls `$.prompt.submit`. A `prompt.submit` hook re-arms it on your next prompt.

## Limits

- The clock counts from when each request was sent, so it can run a few seconds conservative.
- A message sent while the band says cold still works; it is just a full-price cache write.
- Before 2.1.333: if none of the last 300 transcript lines wrote to the cache, the TTL keeps its previous or default value and is labelled `assumed`.
- `CACHE_CLOCK_MAIN_TTL_MIN` pins your own clock, so it ignores Claude Code's expiry. Miss reasons still show.
- The tokens re-sent are Claude Code's estimate from the reading before the miss. After a compaction it has none, so the line leaves the number out.
- State lives in memory, so after a hot reload the clock waits for the next turn.
- A later handoff in the same session overwrites that session's note, and it fires even if you have a draft typed but not sent (the draft stays in the box).
- In a narrow terminal the line drops pieces from the right (the TTL label, then `sub`, then ctx) instead of wrapping.

## Develop

```
claude --plugin-dir ./cache-clock
claude plugin validate .
claude plugin test .
```
