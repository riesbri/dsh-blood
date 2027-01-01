# Using dsh-blood

[Setup](install.md) · [Keyboard and mouse](keybindings.md) · [Models and settings](settings.md)

## Start a session

Run `dshblood` in your project. The header shows the working directory. Check the model above the prompt, then type a request and press `Enter`. You can also pass a quoted request at launch:

```sh
dshblood "Find where we convert milliseconds to beats per minute"
```

An ordinary request starts immediately. A slash command or `!` command passed at launch waits in the prompt for you to press `Enter`.

Type `/` to browse commands and skills. The list includes commands exposed by your Harness plugins. Plugin commands run directly, without asking the model, even during a turn. Press `Esc` to interrupt one. If you mistype a command, dsh-blood suggests a correction. Edit the spelling or press `Enter` again to send the original text to the model.

## Steer or queue

When a turn is running, decide when the agent should see your message:

- **Change course now.** With `/enter steer`, send a correction such as “Keep the public API unchanged.” The agent sees it at its next step.
- **Wait for the result.** Type `/queue Add a regression test` to start another turn when the current one finishes. Use `/enter queue` to make this the usual behavior of `Enter`.
- **Take a message back.** Press `↑` to recall a waiting prompt or use `/queue clear` to cancel the queue.

At the end of the transcript, `Esc` interrupts a running turn. If you’re reading earlier output, the first `Esc` takes you back to the latest row.

## Files and images

Type `@` and part of a path to reference a project file. To send a file’s contents as an attachment, use `/attach <path>` or `/image <path>`. `Ctrl+V` attaches a clipboard image if present; otherwise it pastes text. On Linux this needs `wl-clipboard` or `xclip`.

Press `Backspace` on an empty prompt to remove the last attachment, or `/detach` to remove them all. Harness reads and stores the files. The terminal keeps their names and references.

## Review the work

Use `/plan` to enter plan mode when available, and `/plan off` to leave it. Check `/permissions` before starting work. Harness supplies the permission presets and requests approval when required. Read the proposed operation before answering.

Applied edits appear as inline diffs. When the model supplies descriptions, the summary lists the most recent shell steps. Press `Ctrl+T` to inspect a completed call, or click a run to expand it and then a command to see its details.

| To see… | Use |
| --- | --- |
| One summary per turn, with intermediate replies folded away | `/view focus` |
| A summary per tool run, with failures called out | `/view normal` |
| Every call with an output preview | `/view detailed`, or `Ctrl+O` for a temporary look |
| The exact command instead of its description | Open the call, or use `/steps off` |
| Tool summaries without inline patches | `/diffs off` |
| Reasoning in full, folded or hidden | `/thinking full`, `/thinking collapsed` or `/thinking hidden` |

Use `Ctrl+F` or `/find <text>` to search the current transcript. A match inside a folded run opens it. While you read, a counter above the prompt shows new output. Use `/older` for earlier pages saved by Harness.

## Shell commands

Type `!git status --short` to run a command yourself in the session directory. `Tab` completes paths and recalls commands. Output streams into the transcript; `Ctrl+C` stops the command. A prompt you submit while it runs waits for the result.

> [!WARNING]
> `!` commands run with **your shell permissions**, outside the agent’s sandbox and without approval. Harness includes the command and its output with the next prompt. Don’t print credentials or other sensitive data here.

## Subagents and jobs

Running subagents appear below the prompt. Press `↓` to focus the list and `Enter` to open a conversation. While it’s open, messages go to that subagent. Press `Esc` to return to the main conversation.

Open `/work` to inspect subagents, background job output and schedules, including completed work. Press `x` twice to stop the selected task or delete a schedule. Use `p` to pause or resume a schedule. Hiding the list below the prompt in `/settings` doesn’t hide work from `/work`.

## MCP servers

`/mcp` lists the servers Harness’s MCP manager runs, with each one’s status, tool count and last error. The selected server’s full error and controls are shown below the list. Press `Enter` or `Space` to turn it on or off, `t` to test the connection, `r` to restart it, `x` to remove it, and `Esc` to close the panel. `PgUp` and `PgDn` scroll a long error.

Add a server with the part after `claude mcp add`:

```text
/mcp add bloodline -- /path/to/Bloodline mcp
/mcp add docs https://example.com/mcp
/mcp add --transport stdio --env API_KEY github -- npx -y @modelcontextprotocol/server-github
/mcp add --transport http --header "Authorization: Bearer ${credential:GITHUB_TOKEN}" github https://api.githubcopilot.com/mcp/
```

stdio servers run a local program with your permissions. dsh-blood shows the exact command, or the URL, and asks before it writes the entry or starts anything. If that does not fit, `PgUp` and `PgDn` scroll it, and you can only agree once all of it was on screen. After adding, it reports `Connected · 2 tools`, or why the server could not connect; a missing program is still saved and shown as reconnecting with its error.

Options before `--` follow `claude mcp add`: `--transport stdio|http`, `--env KEY=value` / `-e`, `--header "Name: value"` / `-H`, and `--scope user` / `-s user` (other scopes are refused because dsh-blood writes the shared Harness profile). A command or argument beginning with `~/` is expanded to your home directory. One `-e` can take several `KEY=value` pairs. `--header Name` or `-e KEY` without a value asks for the value in a masked prompt, so it never appears in the command line. Literal values given on the command line are stored in Harness’s credential store, and the profile keeps only a `${credential:MCP_…}` reference; a value already written as `${credential:REF}` (or `Bearer ${credential:REF}` for a header) is kept as that reference. dsh-blood masks inline values as `••••` in its local prompt history, and recalling such a command asks for the value again. Avoid secrets in URL query parameters; pass them with `--header`.

Limits:

- Project `.mcp.json` files are never started automatically. Add servers explicitly so a cloned repository cannot run programs on your machine.
- Servers that need browser OAuth sign-in cannot be signed in from dsh-blood’s `sdk` profile. `/mcp` says so; pass a header credential instead, or authorize the server in another DSH client with the same Harness home if that server supports it.
- Only servers managed by Harness’s `mcp-manager` row appear in `/mcp`. Hand-written `dsh-mcp-client` entries in YAML are not listed or edited here.
- Removing a server removes its profile entry; stored credential references are kept in Harness’s credential store.

## Return to a conversation

| Command | Result |
| --- | --- |
| `dshblood -c` | Continue the last session in this directory. Add a quoted follow-up to send it immediately. |
| `dshblood --resume` | Choose a session. Add an ID to open it directly. |
| `/sessions` or `/resume` | Switch sessions in the current window. Each keeps its own draft. Press `Ctrl+S` in the picker to see a session’s subagents. |
| `/cd <path>` | Change the working directory of the current session. |
| `/clear` | Clear the screen without starting a new session. |
| `/new` | Start a new conversation in the current directory. |
| `/status` or `/session` | Check the active model, session and directory. `/session` also shows usage. |

Use `/todos` for the agent’s task list, `/usage` for token totals and `/context` or `/cache` for the corresponding dashboard or footer meter. When available, `/compact` asks Harness to shorten the conversation context.

### Search and turn review

`/sessions` lists sessions without an extra plugin. To search **message content** with `/sessions <text>` or inspect **changed files and diffs per turn** with `/turns`, launch with the corresponding optional patch. From the repository root:

```sh
build/dshblood --patch examples/session-search.patch.yml \
               --patch examples/turn-review.patch.yml
```

Use absolute patch paths when starting in another project. The [search patch](../examples/session-search.patch.yml) builds an in-memory index on the first search. The [review patch](../examples/turn-review.patch.yml) adds the turn outline and workspace changes plugins. Only load patches you trust.

## Voice

Set `DEEPGRAM_API_KEY` in your environment before launching. Run `/voice on` and hold `Space` to dictate. If the terminal doesn’t report key releases, use `/voice tap`: press `Space` once to start and again to stop. `/voice status` shows the mode; `/voice off` disables it.

Audio streams to [Deepgram](https://deepgram.com) during dictation. The transcript goes into the prompt for review, never straight to the model. On macOS, allow microphone access for the terminal. Linux needs `arecord`. Set `DSHRS_VOICE_MODEL` to override `nova-3`.

## Herdr

Inside [Herdr](https://herdr.dev), dsh-blood reports whether the agent is working, waiting for you or idle. With Herdr 0.9.2 or newer and `dshblood` on `PATH`, a restored pane can reopen the session. Outside Herdr the integration stays inactive.

The voice and Herdr integration tests use local stand-ins. They don’t verify a physical microphone, the live Deepgram service or a running Herdr installation.
