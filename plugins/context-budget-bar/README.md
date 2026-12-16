# context-budget-bar

A Claude Code mod that puts one stacked bar above the prompt: what the context window is made of right now, and the single biggest thing in it.

```
b: context ███████████████████████████████████████████████ 59k / 400k · 15%  ⚠ biggest: Read result (…/budget/src/server.log) ≈10k · 17%
           ■ system 3.5k  ■ tools 9.7k  ■ MCP 7.2k  ■ memory 7.4k  ■ skills 2.8k  ■ tool output 10k  ■ messages 18k  · click or /context-budget for the list
```

`/context` tells you the same thing, but only when you ask, and as a grid you have to read. This one is always there, so you see a CLAUDE.md, an MCP server or one huge tool result take over the window while it happens.

- Each colour is one kind of context, with its tokens: the system prompt, the built-in tools, MCP (tool schemas and server instructions), CLAUDE.md and memory files, the skill listing, tool calls and their results, and the rest of the messages.
- The bar shows what is in use, split by kind. The figures after it are the total and how full the window is (`59k / 400k · 15%`), against the same window `/context` uses.
- The warning names the single biggest item you could do something about: one memory file, one MCP server, one tool result or the skill listing. It turns yellow at 10% of the context in use. Totals such as the system prompt, all the built-in tools or all Read calls are never the warning.
- Click the bar, or run `/context-budget`, for a pane with every kind and the biggest items, each with its tokens, its share and a bar. `ctrl+x tab` then `b` opens it from the keyboard.
- In the pane, `Count exactly` (or `c` while the pane has the keys) counts again with the token-count API, the way `/context` does. The pane says which count you are looking at.
- The pane also lists what is counted but not in the window: tool schemas that load on demand (tool search).

Does nothing in -p / SDK sessions. It never asks the model anything; only `Count exactly` sends requests, to the token-count API.

## Install

```
claude plugin marketplace add ray-amjad/claude-code-mods
claude plugin install context-budget-bar@claude-code-mods
```

Or inside Claude Code: `/plugin marketplace add ray-amjad/claude-code-mods`, then `/plugin install context-budget-bar@claude-code-mods`.

Needs Claude Code 2.1.341 or later.

## Settings

Optional environment variables.

| Variable | Default | What it does |
| :- | :- | :- |
| `CONTEXT_BUDGET_WARN_PCT` | 10 | The biggest item turns yellow, with a ⚠, at this share of the context in use |
| `CONTEXT_BUDGET_BAR_MAX` | 48 | The widest the bar gets, in cells |

## How it works

- Every figure but one is Claude Code's own: `$.session.usage({ breakdown: "summary" })` returns the breakdown `/context` draws, row by row, with the memory files, each MCP tool and its server, the skill listing and the messages by kind. `summary` is Claude Code's local estimate and sends nothing, so the mod reads it at start, on every `session.measure` where the fill moved, and after every turn.
- `Count exactly` asks for `breakdown: "full"`, which counts with the token-count API, one request per tool and memory file, as `/context` does. The next reading goes back to the free estimate.
- The Messages row is split in two with its own `messageBreakdown`: the tool calls and their results, and the rest (your messages, Claude's, and what Claude Code attaches). The tool part is capped at the row, since the row is matched to the API's count and its parts are estimates.
- MCP tools are added up per server, leaving out the ones tool search has not loaded yet.
- The one figure the mod estimates itself is the single biggest tool result: the longest tool result text in the last 300 transcript rows (`$.session.messages`), at 4 characters a token. It is marked `≈` wherever it shows.
- The band is one `Button` card, so a click anywhere on it opens the pane; `b` is its hotkey while the band has the keys.
- `/context-budget`'s printed text is kept with the session, and off this machine while Remote Control is connected. So it names the biggest memory file by where it loads from (`Project memory file`) and a tool result by its tool alone, unless Claude Code says the output stays here (`isPersistedOffBox: false`). The band and the pane, which are only drawn, keep the paths.
- A `Count exactly` pressed while a reading is running waits for it and then counts in full; a measurement queued behind the full count does not replace it.
- If the engine gives no breakdown, or refuses one, the bar falls back to the plain fill (`58k / 1M · 6%`) in one colour and says so.

## Limits

- The figures are estimates, as `/context`'s are (except after `Count exactly`). The total can differ a little from the token count the status line shows.
- Before the first response, Claude Code's own breakdown can measure against the model's full window and count tool schemas tool search has not deferred yet, so the first bar can look different from the one after your first message.
- The biggest single tool result looks only at the last 300 transcript rows. After a compaction a result the window no longer holds is dropped if it is bigger than all the messages; a smaller one can still show until it scrolls out.
- Opening the pane from the band leaves the keys with the prompt: click `Count exactly`, or use `/context-budget`, which hands the keys to the pane.
- In a narrow terminal the warning goes first, then the legend is cut at the end.

## Develop

```
claude --plugin-dir ./context-budget-bar
claude plugin validate .
claude plugin test .
```
