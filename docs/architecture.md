# Architecture

dsh-blood is a native terminal client. Blood owns input, layout and rendering. A local Harness child process owns the session, model requests, tool execution, permissions and provider credentials. Replay mode replaces that process with a file of scripted events.

```text
keyboard and mouse → UI → session ⇄ Unix socket ⇄ Harness SDK + plugin
                            │
                            ↓
terminal ← frame ← transcript renderer ← replay file (offline)
```

## From a prompt to a frame

1. [The entry point](../src/main.blood) parses options, opens the terminal and selects live or replay mode. In live mode, [the link](../src/link.blood) creates a private directory and Unix socket, writes a temporary plugin and patch, then starts Harness with the selected profile.
2. [The UI](../src/ui.blood) turns keyboard and mouse events into actions. [The session](../src/session.blood) translates actions into requests, tracks pending replies and routes incoming messages to the right conversation.
3. The Harness SDK server uses the same socket for input and output. [The embedded plugin](../src/plugin.mjs) adds `live/*` messages for streaming text, steering, stopping and discovery. Sharing a stream preserves their order relative to SDK messages.
4. [Session events](../src/events.blood) update [the transcript](../src/transcript.blood). Each item caches its laid-out rows. At a fixed width, a growing reply doesn’t require laying out every previous message again. The viewport reads only the visible rows.
5. [The view](../src/view.blood) draws the transcript, prompt and status into a grid. Blood’s `terminal` package emits the changes from the previous frame. The loop can wait for terminal input, socket activity or the next deadline instead of continuously redrawing.

On exit, the client closes the socket and the child’s standard input, waits for Harness to finish and cleans up the temporary directory. Suspending the interface with `Ctrl+Z` is different: Harness stays alive.

## Offline replay

[Replay](../src/replay.blood) reads a prompt followed by one `{type, data}` event per line. Without `--stream`, it applies the whole recording before drawing. With `--stream MS`, each step advances one event or a chunk of assistant text. The same transcript renderer handles both paths. Replaying a tool call displays the recorded result; it doesn’t execute the command.

The [pulse fixture](../tests/fixtures/pulse.jsonl) drives the README demo. The artwork frames a 78-column, 28-row terminal running in `~/pulse`. The badge outside the terminal illustrates the result of the code change.

## Source map

| Area | Start here |
| --- | --- |
| Drafts, pastes and history | [Composer](../src/composer.blood), [paste editor](../src/paste.blood), [prompts](../src/prompts.blood) |
| `@` file mentions | [Files](../src/files.blood), [search](../src/search.blood) |
| Commands and decisions | [Menu](../src/menu.blood), [local commands](../src/commands.blood), [approvals](../src/approval.blood), [questions](../src/question.blood) |
| Transcript layout | [Markdown](../src/markdown.blood), [diffs](../src/diff.blood), [command descriptions](../src/steps.blood), [viewport](../src/viewport.blood) |
| Colors | [Blood theme](../src/theme.blood), [alternate palettes](../src/palette.blood) |
| Concurrent work | [Subagents](../src/agents.blood), [work panel](../src/work.blood), [shell mode](../src/shell.blood) |
| Configuration | [Local state](../src/settings.blood), [settings panel](../src/setup.blood), [models](../src/models.blood), [catalog](../src/catalog.blood) |
| MCP servers | [MCP panel](../src/mcp.blood), [Harness plugin](../src/plugin.mjs) |

## Embedded plugins

[The embed script](../scripts/embed.mjs) compresses two JavaScript modules into Blood constants. Edit the JavaScript sources, not the generated files:

| Source | Generated file |
| --- | --- |
| [Harness integration](../src/plugin.mjs) | [plugin.blood](../src/plugin.blood) |
| [Model catalog overlay](../src/catalog_plugin.mjs) | [catalog_plugin.blood](../src/catalog_plugin.blood) |

`scripts/build.sh` refreshes both before compiling. `node scripts/embed.mjs --check` verifies the unpacked sources without changing anything. See [Contributing](../CONTRIBUTING.md) for the corresponding tests.

## Credits

The terminal interaction model, alternate palettes, SDK service exclusions and screen references draw on [dshrs](https://github.com/riesbri/dshrs) by Ricardo Esteve Brines. The Harness plugins, the model catalog updater and some tests also adapt its code. The palettes trace back to [dshline](https://github.com/riesbri/dshline). Both projects share the [MIT license](../LICENSE) and copyright holder. The optional welcome whale is read from the installed Harness at runtime; its artwork is not bundled here.
