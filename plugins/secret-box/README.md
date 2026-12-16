# secret-box

A Claude Code mod that lets Claude use a secret without ever seeing it. When Claude needs an API key, it calls a `request_secret` tool, a masked box opens, you paste the key, and the mod writes it to `.env`. Claude gets a placeholder like `[REDACTED-SECRET-3f9a1c2e]` instead of the value, and the placeholder turns into the real key whenever a tool runs. Any key a tool prints comes back to Claude as a placeholder, and committing `.env` is refused.

![secret-box: on the left Claude calls secret-box - request_secret for STRIPE_SECRET_KEY and waits; on the right the secret box pane asks for STRIPE_SECRET_KEY with the reason, and the value field shows only dots; below, the four steps: Claude calls a tool, you paste into a masked box, the mod writes .env and .gitignore, Claude gets a placeholder that turns into the key when a tool runs](screenshot.png)

A key that reaches the conversation is in the transcript for good. It is sent to the model on every turn after, kept in the session file on disk, and replayed into every fork of the session. You can't take it back afterwards, so the only fix is to never send it. Keys get in two ways: you paste one, or a tool prints one (a `cat .env`, a config file, an API answer). secret-box closes both, and still lets Claude run the code that needs the key.

- **A tool to ask with.** `request_secret` takes a variable name and a one-line reason. Its description tells Claude to use it instead of asking you to paste.
- **A masked box.** A pane opens beside the transcript with the field already focused. It only ever draws dots and a character count.
- **A placeholder to use.** The mod writes `NAME=value` to `.env` (and makes sure `.gitignore` covers it), then tells Claude the name and a placeholder. Claude can put the placeholder in a command or a file: `curl -u [REDACTED-SECRET-3f9a1c2e]: https://api.stripe.com/v1/balance` runs with the real key.
- **In the folder Claude started in.** The `.env` file goes in the folder you launched Claude from, even after Claude has `cd`-ed into a subfolder, so a key never lands inside a source folder that ships. In a monorepo, start Claude in the package that needs the key.
- **Placeholders on the way out.** Every tool result is scanned before Claude sees it. About 70 vendor key shapes (`sk_live_`, `ghp_`, `AKIA`, `xoxb-` and more), any key shaped like a short lowercase prefix and a long random body (`imp_` and 40 hex), passwords on CLI flags and in connection strings, base64 that decodes to a key, high-entropy tokens, every `.env` value with a secret name, and every value the mod already knows come back as placeholders. `cat .env` still shows `PORT=3000`.
- **Placeholders on the way in.** A key you paste into the prompt by mistake is swapped for a placeholder before Claude reads it.
- **Never committed.** `git add .env` and a `git commit` that would carry a `.env` file are refused, because a pushed key can't be taken back.
- **A usage ledger.** Every tool call that was handed a real key is written down: which key, which tool, where it went (the host of any URL in the command, else the file or the command), which agent made it (main or a subagent's id) and when. A key sent to a host it has never been sent to before is flagged on the tool's row and in a toast. `/secrets ledger` opens the list.

![Using a key without seeing it: Claude writes the placeholder into a Bash command, the shell runs it with the real key, and Claude reads back length 27 and first 8 characters sk_test_](images/use.png)

![On the way out: cat .env shows PORT=3000 and placeholders for STRIPE_SECRET_KEY and DB_PASSWORD, echo of the password comes back as the placeholder, and a git commit with .env staged is refused](images/guard.png)

## The usage ledger

`/secrets ledger` opens a pane with every tool call this session that was handed a secret, newest first:

```
3 secret uses this session  ⚠ 1 to a new host

14:02:31 STRIPE_SECRET_KEY → Bash · ⚠ localhost:4243 (new host) · main
   $ curl -s -u [REDACTED-SECRET-3f9a1c2e]: http://localhost:4243/v1/balance
14:02:10 STRIPE_SECRET_KEY → Bash · localhost:12111 · main
   $ curl -s -u [REDACTED-SECRET-3f9a1c2e]: http://localhost:12111/v1/balance

Hosts each key has gone to in this project
STRIPE_SECRET_KEY localhost:12111, localhost:4243
```

- **Calls that got the real value.** An entry is written where a placeholder is swapped for the key, and for a shell command that reads a secret-named `.env` variable by name (`. ./.env && curl -u "$STRIPE_SECRET_KEY:" …`, shown as `as $STRIPE_SECRET_KEY`). **Which way it errs:** the ledger reads the shell only roughly, so when it is unsure it warns. A name it takes as literal text (inside single quotes, after an escape such as `\$STRIPE_SECRET_KEY` or PowerShell's `` `$ ``, or in a comment) is still listed, marked `maybe`, and still flagged when it goes with a new host (`STRIPE_SECRET_KEY (maybe) → evil.example`). It never teaches a host: only a sure use or a placeholder does. So a misread can add a warning, never remove one. A call that kept the placeholder (`WebFetch`, a `git commit` message, any tool not in `restoreTools`) is not in it. A call another hook refused is listed as refused.
- **The key by name.** A key from `.env` or from the box is shown by its variable name. Any other hidden value is shown by its placeholder.
- **A new host.** The first host a key goes to in a project is taken as where it belongs. Any later, different host is flagged: `secret-box: ⚠ sent to a new host: STRIPE_SECRET_KEY → localhost:4243` on the tool's row and in a toast. The flag is a warning. The call has already run.
- **No values.** The ledger keeps names, hosts, tools, agent ids, times and the command as Claude wrote it, with placeholders. Never a key.
- **Where it lives.** This session's entries are in memory. At the end of each turn they are added to the mod's own store (a JSON file under your Claude Code config folder, not in the project), one ledger per project folder, keeping the newest 200 entries and the hosts each named key has gone to. So a host seen in an earlier session is not new. Placeholders change every session, so only named keys carry over.
- **A new conversation.** `/clear`, `/resume`, `/branch` and a rewind save what the old conversation used (an entry the store would not take stays queued for the next turn's end) and start the list over (a resumed one gets its own entries back). The hosts each key has gone to stay, as they belong to the project.
- **Every surface.** `/secrets` is registered on `session.start` and on `session.attach`, so a remote or desktop client that attaches has it too.

## Install

```
claude plugin marketplace add ray-amjad/claude-code-mods
claude plugin install secret-box@claude-code-mods
```

Or inside Claude Code: `/plugin marketplace add ray-amjad/claude-code-mods`, then `/plugin install secret-box@claude-code-mods`.

## Usage

Ask for something that needs a secret, such as `billing.js needs the Stripe secret key, get it set up`. Claude calls `secret-box - request_secret`.

- **Paste** the value into the box. It shows dots and a character count.
- **Enter** saves it. A toast says where it went, and Claude gets the placeholder.
- **Esc** cancels. Claude is told you cancelled and nothing is written.

Then ask Claude to use it: `check the key works`. It writes the placeholder into a command and the real key is used. A tool row says `secret-box: hid 1 value(s)` whenever something was swapped on the way out.

If you'd rather not wait for Claude to think of the tool, say `use the secret box to ask me for STRIPE_SECRET_KEY`.

### Try it on the example

The [`example`](example) folder is a tiny app whose `billing.js` reads `STRIPE_SECRET_KEY`, with a `.env.example` beside it.

```
cp -R example /tmp/shop && cd /tmp/shop && git init
claude
```

Accept the trust prompt (mods don't load in an untrusted folder). Tell Claude `billing.js needs the Stripe secret key`, paste a fake key such as `sk_test_123`, and press Enter. Then ask `prove the key is in .env without showing it to me`, and `cat .env` to see the placeholder.

## Settings

Set them with `/plugin configure secret-box@claude-code-mods`, or under `pluginConfigs` in your user settings.

| Option | Default | What it does |
| :- | :- | :- |
| `secrets` | `true` | Hide secrets in tool output and prompts |
| `pii` | `false` | Hide email addresses and public IP addresses |
| `hideEmails` | `true` | With `pii` on, also hide emails; turn off to hide only IPs |
| `redactPrivateIps` | `false` | With `pii` on, also hide private and reserved IPs recognized by the detector |
| `restoreInToolInputs` | `true` | Turn placeholders back into real values before a tool runs |
| `restoreTools` | `Bash,PowerShell,Glob,Grep,Read,Write,Edit,MultiEdit,NotebookEdit` | The tools that may receive a real value. Tools that send data off the machine are left out on purpose |
| `notify` | `true` | A count on the tool row, a toast on a prompt |
| `minEntropy` | `3.6` | Bits per character for the high-entropy test |
| `minLength` | `24` | Shortest token the high-entropy test looks at |
| `contextMinEntropy` | `3.0` | The floor when `API_KEY=`, `"token":` or `Bearer` sits in front |
| `allow` | empty | Exact strings never to hide, comma separated |
| `allowEmails` | empty | Addresses or `@domain.com` never to hide |
| `allowPrefixes` | empty | Extra id prefixes to treat as public |
| `allowUrlHosts` | empty | Hosts (`app.todoist.com`, `localhost:3000`, `*.example.com`) whose link paths are kept as written. A host covers itself only; `*.` covers its subdomains. The query string and fragment are still scanned, and a vendor-shaped key in the path is still hidden. Don't list a host that puts credentials in the path (Slack webhooks, Telegram bot links, presigned links): a random-looking secret there would be kept too |
| `denyPrefixes` | empty | Prefixes to test even though they look like a public id |

Stripe object ids (`price_`, `prod_`, `cus_`, `pk_live_` and so on) are public and are never hidden. Neither are git SHAs, file paths or names written in code.

## How it works

- `session.start` registers the tool with `isDeferred: false`, so Claude sees it on every turn, in interactive sessions only (not `-p` or SDK), and reads `.env` in the working directory to learn which values are secret. `session.attach` registers it too: the desktop app and the editors start the session headless and attach their surface after.
- The box is a pane opened with `$.ui.open` and an `Input`. The element has no password mode, so the mod masks it itself: the field draws `•` repeated, and `onInput` works out what was typed, pasted or deleted and keeps the real value in a module variable. A hook may only run for 10 seconds of its own time, but time inside a mods API call doesn't count, so it waits for you in short `$.process.run(['sleep', '0.3'])` calls (on Windows, which has no `sleep`, a 300 ms `node -e` wait, or a `ping` of 1 second where node is not installed).
- On Enter the mod writes `.env` (or the env file Claude names in `file`, such as `.env.local`) with `$.fs` and hands the value to the vault, which answers with the placeholder. The vault maps each value to a random placeholder that stays stable within the session, and lives in memory only.
- The redaction is [transcript-redactor](../transcript-redactor), unchanged, in `hooks/redact.ts` and `hooks/detect.ts`. `register.jsx` calls its `redact` with secret-box's name and adds only what secret-box needs, so the two can't drift. Its hooks hide keys in your prompt, CLAUDE.md, tool results, `@` files, the engine's own attachments and subagent tasks, and put real values back into `Bash`, `Write` and `Edit`. A value restored into a command is hidden again if the command prints it.
- Before a tool reads a `.env` file, a `tool.call` hook reads it too and gives every value whose name says secret (`KEY`, `TOKEN`, `SECRET`, `PASSWORD` and the like) to the vault. So even a weak value the detector would miss, like a word password, comes back as a placeholder.
- A `tool.call` hook on `Bash` refuses `git add` of a `.env` file and runs `git diff --cached --name-only` before any `git commit`, in each repository the command's git calls run in: the one a `cd` or `pushd` earlier in the command moved to (`cd /path/to/repo && git commit` checks `/path/to/repo`), with any `-C` on top of it. A `cd` that may not have run (after `;`, `||` or a newline, inside an `if`, a loop, a subshell or `bash -c '...'`) has both directories checked, and one it can't work out (`cd -`, `popd`, `cd $(...)`) refuses the commit and says so. A relative `cd` is also checked in each `CDPATH` folder, and a `cd` path's `..` is taken off its text the way `cd` does it (`/a/link/..` is `/a`), unless it is `cd -P` (or after `set -P`), where git resolves the path as bash did. On Windows a Git Bash path like `/e/repo` is given to git as `E:/repo`. From a subfolder it still reads the whole index and the whole tree, since `git add -A` and `git commit -a` stage the whole tree. When git can't read a directory, the refusal names it. One that is in no repository at all is skipped when the command only names a commit in data: a quoted argument, `$'…'` string or heredoc given to `grep`, `rg`, `sed`, `awk`, `jq`, `echo`, `printf`, `cat`, `python`, `node`, `ruby`, `perl` or `php`, with its output not piped on, and nothing else in the command that could run what it wrote (only those programs and inert ones like `cd`, `ls`, `mkdir`, `head`; not `. ./x`, `sh x`, `./x`, `make`, `npm run`, `xargs`, `find`, `$x`). A `git commit` the shell runs (`bash -c '…'`, `sh <<EOF`, `$( )`, backticks) still refuses there, whatever the command did first, since it may have made the folder a repository (`git init`, a clone, an unzip). A directory that isn't there yet, or any other git failure, still refuses. It reads the command as the shell would, so `git -C` inside a quoted commit message is text, and `-C $W` uses a `W=...` set earlier in the same command (or `HOME`), checking every value `W` could hold there. A `-C` directory it can't work out, like a variable set in an earlier call, refuses the commit and says so. A `prompt.mention` hook refuses `@.env`, which would attach the raw file.
- The ledger hears each call from the redactor itself: `redact.ts` takes an `onUse` callback and calls it after each tool call with the call as Claude wrote it and the placeholders it swapped in it. `hooks/ledger.jsx` reads the hosts from the URLs in the command (or the `url`, `file_path` or `path` input), and saves to `$.store` on `turn.complete`. The callback can't block or change a call, and a failure in it is ignored.
- Every hook that guards has a `.catch` that fails closed: if a scan breaks, the output is withheld or the call is refused.

## Limits

- **It hides what Claude reads, not what Claude does.** With a placeholder Claude can still run a command that transforms the key (`base64`, `rev`) or sends it somewhere, and the transformed output isn't recognized. This stops keys from landing in the transcript by accident. It is not a sandbox against a model that is trying to leak one.
- **In auto mode, Claude Code's classifier blocks `cat .env`** and `source .env` as credential access before secret-box sees them. Using the placeholder from the box still works. In default mode, approve the read and it comes back masked.
- **Terminals under 144 columns.** Claude Code won't place a pane the user didn't open, so the box draws in the band above the prompt instead, and you press Ctrl+X then Tab to type in it. Wider, or with fullscreen rendering, it docks beside the transcript.
- **The masking is the mod's.** A paste can show for one frame before it is redrawn as dots. Editing in the middle of the field with the arrow keys isn't tracked.
- **No restore when publishing.** A command that runs `git commit` or `gh issue`, `gh pr` (and the like) gets no real values, so a commit message keeps the placeholder. A step that needs the key has to be its own command.
- **Files Claude writes get the real value.** A placeholder in a file Claude writes with `Write` or `Edit` lands on disk as the key.
- **A `.env` value under 8 characters** is hidden in `.env` reads, but not wherever else it turns up.
- **The ledger sees command lines, not every network call.** A host is read from a URL written in the command, and a key from a placeholder or a `$NAME` in it. A script that reads `.env` itself and calls an API (`node billing.js`) names neither, so it is not in the ledger.
- **The vault is memory only.** Placeholders from an earlier session mean nothing in a new one. The mod relearns `.env` at the start of each session, so those values are hidden again.
- **Only the working directory's `.env` is learned** at session start. Other `.env` files are masked by name when they are read.
- `claude -p` and SDK sessions get no `request_secret` tool, since there is no one to type into the box, until a surface attaches (the desktop app, an editor). Redaction and the `.env` guard still run there.
- If your CLAUDE.md says secrets go somewhere else (a vault, a secrets manager), Claude follows that and may not offer the box. Ask for it by name.
- Mods only load in a folder you have trusted. In a brand new repo, accept the trust prompt first.

## Develop

```
claude --plugin-dir ./secret-box
claude plugin validate .
claude plugin test .
node --experimental-strip-types tests/detect.test.mts
```

`tests/ledger.test.ts` covers the usage ledger: hosts read from commands, a second host flagged on the row and in the pane, a subagent's id, a call that kept its placeholder left out, and the store carrying hosts into the next session with no value in it. `tests/secret-box.test.ts` covers the guard, `.env` values and the round trip from placeholder to value. `tests/request-secret.test.ts` covers the box: saving to `.env` or `.env.local`, refusing a path, a trailing dot or a git-tracked file in `file`, and letting go of a request that failed, timed out or was overtaken. `tests/detect.test.mts` is transcript-redactor's detector test: 193 values that must be hidden and 115 that must be kept.

Tested with Claude Code 2.1.323. The usage ledger is tested with 2.1.341.

## Original redactor contributions

Random placeholder tags were contributed by [Ben Ellis (@benissimo)](https://github.com/ray-amjad/claude-code-mods/pull/1). The `hideEmails` option was contributed by [Cody Harris (@VibeCodyH)](https://github.com/ray-amjad/claude-code-mods/pull/2). Both implementations are adapted to this mod's current vault and hooks.

To keep emails readable while hiding public IPs, set `pii: true` and `hideEmails: false`. PII hiding remains off by default. The restored IP detector recognizes IPv4 and full-form IPv6; compressed IPv6 is not comprehensively covered.
