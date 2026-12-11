# memory-fork

A Claude Code mod that keeps your auto-memory up to date in the background, so the main session never stops to write it.

In -p / SDK sessions no pane is opened. **A `claude -p` run must set `MEMORY_FORK_WAIT=1` to get its memory written.** Without it the process exits a few milliseconds after the answer and nothing is written. The mod also hands its work to `$.session.waitUntil`, but on 2.1.333 that does not hold the fork: the fork cannot run once the conversation is over (tested on Windows, 2.1.333). With `MEMORY_FORK_WAIT=1` the turn itself holds until the write lands. Long-lived SDK sessions don't need it.

Needs Claude Code 2.1.341 or later.

![memory-fork in a session: two "remember" turns, the Memory bar above the prompt with the lines added and removed and the files changed, with Open and Hide buttons, the Memory pane showing each run's added, updated and deleted files with their line counts, and the four steps from turn end to files on disk](diagram.png)

After every turn:

1. **Haiku judges the turn.** It reads the last exchange and your `MEMORY.md` index and answers `SKIP` or `UPDATE: <what to save>`.
2. **A side question drafts notes.** `$.model.complete({ from: {} })` sends one question after the main conversation's last request, so the API serves the whole conversation from the prompt cache. It runs no tools. It gets the current memory files and says in plain words what should change, and why.
3. **A writer turns the notes into tool calls.** A small Haiku call gets the notes, the memory files and two tools, `save_memory({file, content, why})` and `delete_memory({file, why})`. Nothing runs those tools: the mod reads the `tool_use` blocks from the reply's `content`.
4. **The mod checks each call and writes it.** A call is refused unless its `file` is a bare `*.md` name (so the path stays inside the project's memory folder), a save has string content under 20,000 characters, and it is one of the first 12 calls. `MEMORY.md` is never deleted. The calls are one batch: if any of them is refused, none is written (so the index never gets a line for a file that was not saved), and the pane shows the refused call and the rest as skipped. Otherwise they are written with `$.fs.write` and removed with `$.fs.remove`.

### Why two calls, not one

Claude Code 2.1.341 refuses `tools` together with `from` (`takes from as { agentId?, upTo? }, and no tools, schema, or thinking with it`). So one call can't both read the cached conversation and return tool calls. The other way would be to rebuild the conversation as `prompt: ApiMessage[]` from `$.session.messages({ as: 'api' })` and send it with the tools. That request has a different system prompt and tool list from the main thread, so it misses the cache and pays for the whole conversation again on every flagged turn.

The two-call design keeps both: the side question reads the conversation from the cache and writes a few hundred tokens of notes, and the writer call is small (the notes plus the memory files).

### When the new API is not there

- **`from` refused** (after a compaction, on a host that holds no request, or before 2.1.341): the notes come from `$.model.fork`, as in 0.4.
- **The writer answers without `content`** (an engine that takes no tools), the call is refused, or the provider answers it with an error (one that does not take tools): the fork drafts the whole change as one JSON reply, as in 0.4, and the mod parses it. An interrupted turn stops the run instead.

Both fall back quietly. The pane says which way each run went.

## Parallel sessions

Two sessions in one project share one memory folder, and so does a dream pass. Each write is a compare-and-set: the mod writes a file only if it still stands at the version the fork read.

- If another session changed `MEMORY.md` in between, the mod reads it again and merges: the other session's lines stay, the fork's added lines come in, and its removed lines go. Then it writes again.
- If another session changed any other file the writer wanted to write or remove, the mod leaves the index alone and asks the writer to draft again from the files as they are now. If that one is overtaken too, the run says so and nothing of it is written over.

## What's new in 0.5.0

- Writes are tool calls. The writer returns `save_memory` / `delete_memory` calls, each with a `why`, and the mod checks every call before it touches the disk.
- The pane shows each write as the call it came from, with its line counts and its `why`, and shows a refused call with the reason.
- Notes are drafted by a side question on the cached conversation (`from`), with `$.model.fork` as the fallback.
- A conflict with another session asks the writer again from the files as they stand; the notes are not drafted twice.
- Needs Claude Code 2.1.341 or later.

## What's new in 0.4.0

- Writes can't clobber another session's memory (compare-and-set, see above).
- Removals use `$.fs.remove`. The `rm` and PowerShell commands are gone.
- A `claude -p` run still needs `MEMORY_FORK_WAIT=1` to write memory. `$.session.waitUntil` does not hold the fork today.
- Needs Claude Code 2.1.333 or later.

A band above the prompt shows the run (`Memory: updating …`, then the lines added and removed and the calls that wrote them, as in `Memory: +13 −13 · save_memory(db-p99-under-10ms.md), save_memory(MEMORY.md)`) with **Open** and **Hide** buttons. **Open** shows a pane listing every run this session: each tool call, its `+added −removed` count and its `why`, and the session total at the top. `/memory-fork` opens the same pane.

## Options

Set these as environment variables.

| Variable | Default | What it does |
| --- | --- | --- |
| `MEMORY_FORK_WAIT` | unset | `1` holds the turn until the write lands. A `claude -p` run needs it. |
| `MEMORY_FORK_WRITER_MODEL` | `haiku` | The model that turns the notes into tool calls. An alias or a full model id. |

Each flagged turn costs three model calls: the Haiku judge, the side question on the cached conversation, and the Haiku writer (two writer calls when another session changed memory in between). A skipped turn costs only the judge.

The main session is told that memory is handled, and its own `Write`/`Edit` calls into the memory folder are refused.

## Why model calls, not a subagent

The first version spawned a forked agent to write the files. In auto mode every agent spawn goes to the permission classifier, and the classifier gives no verdict on a spawn the user never typed, so every run failed. The model calls here run no tools: the writer's tool calls are only data, and the files are written by the mod's own code.

That also means **the writes skip every permission prompt, in every mode.** The checks on each tool call (bare `*.md` name, size, count) are the only limit on them. Read `hooks/register.tsx` before you install it.

## Install

```
/plugin install memory-fork --marketplace ray-amjad/claude-code-mods
```

Answer `y` to add the marketplace, then pick a scope.

## Develop

```
claude --plugin-dir ./memory-fork
claude plugin validate .
claude plugin test .
```
