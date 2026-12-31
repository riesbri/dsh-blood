# Keyboard and mouse

Press `?` on an empty prompt or type `/help` for the in-app reference. A picker, approval or question takes the keyboard while it’s open. Check its footer for the available actions.

## Prompts

| Key | Action |
| --- | --- |
| `Enter` | Send a message. During a turn, [steer or queue](guide.md#steer-or-queue) according to `/enter`. |
| `Alt+Enter` | Insert a line break. Don’t rely on `Ctrl+J`: the terminal can report it as `Enter`. |
| `/` | Open the command menu. `Tab` completes the selection; `Enter` runs it or asks for arguments. |
| `@` | Complete a project path. |
| `!` at the start | Enter [unsandboxed shell mode](guide.md#shell-commands). `Tab` completes paths and previous commands. |
| `Ctrl+V` | Attach a clipboard image or paste text. |
| `Backspace` on an empty prompt | Remove the last attachment. |
| `↑` / `↓` | Move between lines, then through waiting and previous prompts. `↓` can also focus the subagent list. |
| `Ctrl+R` | Search prompt history. `Enter` or `Tab` recalls the selection for editing. |
| `Ctrl+S` | Set the draft aside. Press again on an empty prompt to restore it. |
| `Ctrl+G` | Edit the prompt in `$VISUAL`, `$EDITOR` or `vi`, in that order. |
| `Ctrl+P` | Edit a collapsed paste. |

## Text editing

| Key | Action |
| --- | --- |
| `Ctrl+A` / `Ctrl+E` | Move to the start or end of the line. |
| `Alt+B` / `Alt+F` | Move one word backward or forward. |
| `Ctrl+W` / `Alt+D` | Cut the previous or next word. |
| `Ctrl+U` / `Ctrl+K` | Cut to the start or end of the line. |
| `Ctrl+Y` / `Alt+Y` | Paste the last cut, then cycle through earlier cuts. |
| `Ctrl+_` / `Alt+/` | Undo or redo. |

## Transcript

| Key | Action |
| --- | --- |
| `PgUp` / `PgDn` | Scroll a page. |
| `Shift+↑` / `Shift+↓` | Scroll a row. |
| `Ctrl+Home` / `Ctrl+End` | Jump to the first or latest row. |
| `Ctrl+F` | Search the transcript. `Enter` goes to the next match, `Shift+Enter` to the previous one. |
| `Ctrl+T` | List completed calls. Press again to switch between calls and runs; `Enter` opens or folds the selection. |
| `Ctrl+O` | Toggle detailed view without changing your saved `/view`. |
| `Esc` | Close the current panel, return to the latest output or interrupt the turn, depending on focus. |

Click a run, call or thought to expand it. Drag to select and copy, or double-click to copy a word. On Linux, copying uses `wl-copy` or `xclip` as well as the terminal’s own clipboard support (OSC 52), and links open with `xdg-open`. Over SSH, clicking a web link copies the URL instead of opening a browser on the remote host. In `/settings`, set **Mouse** to **Scroll only** or **Off** to leave selection to the terminal.

## Session controls

| Key | Action |
| --- | --- |
| `Shift+Tab` | Cycle through the model’s reasoning levels. |
| `Alt+G` / `Alt+P` | Toggle plan mode or switch to the next permission preset. |
| `Ctrl+S` in `/sessions` | Switch between the session list and the selected session’s subagents. |
| `Enter` / `Esc` in the subagent list | Open a conversation or return to the main agent. |
| `x` twice in `/work` | Stop a task or delete a schedule. `p` pauses or resumes a schedule. |
| `Enter` / `Space` in `/mcp` | Turn the selected MCP server on or off. `t` tests it, `r` restarts it and `x` removes it. |
| `Ctrl+Z` | Suspend the interface. Harness keeps running; use `fg` to return. |
| `Esc` twice while idle | Clear the draft. |
| `Ctrl+C` | Stop running work or clear the draft. On an empty, idle prompt, press twice to quit. |
| `Ctrl+D` twice on an empty prompt | Quit. With text in the prompt, `Ctrl+D` deletes forward. |

If your terminal uses Option for special characters rather than Alt, try `Ctrl+Shift+G` or `Ctrl+Shift+P` for the two mode shortcuts, or use `/plan` and `/permissions`.
