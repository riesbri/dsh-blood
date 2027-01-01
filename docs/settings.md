# Models and settings

`/settings` searches both interface preferences and Harness settings. The distinction matters if you use more than one client: changing the color theme affects only dsh-blood, but changing which models subagents may use affects the active Harness profile.

## Providers and models

1. Open `/providers` and select a provider. Sign in, enter a key or activate a route as available. Harness stores the credentials. If multiple providers share a key, check their names before replacing or clearing it.
2. Open `/model` and type to filter the list. `/models` also lists models across active providers. To refresh the provider list, press `F5` in `/providers`.
3. Use `/reasoning` or `Shift+Tab` to change the reasoning effort if the model supports it.

For a new session, dsh-blood looks for a model in this order:

1. `--model PROVIDER/MODEL`
2. `DSHRS_MODEL`
3. The model saved by [dshrs](parity.md), unless you passed `--home`
4. The Harness default

A resumed session keeps its last model. Changing `/model` or `/reasoning` doesn’t change the saved startup defaults in Harness or dshrs.

### Gateways and local servers

Choose **+ Add custom provider** in `/providers`. Enter a provider ID, the base URL your server expects, its protocol and a key. The ID is fixed once saved. For a local server that ignores authentication, use a placeholder rather than a real credential.

Choose **Fetch available models** if the server supports discovery, or **+ Add model** to enter a model ID manually. Select **Save provider** or press `Ctrl+S`. Choose the new route in `/model`.

Check the destination before confirming a request to send a saved key or headers to a changed address. Fetching models contacts the server even before you save the form.

## MCP servers

`/mcp` manages Harness’s MCP manager servers. Add one with `/mcp add <name> -- <command> [args...]` or `/mcp add <name> <url>`; see the [guide](guide.md#mcp-servers) for the options and keys.

Harness writes the entry to the active profile’s `cordis.patch.yml` under `mcp-manager`. Literal values passed with `--env` or `--header` are stored in Harness’s credential store (`.credentials.yaml` in the Harness home), not in the profile; the profile holds only `${credential:MCP_…}` references. Values already written as `${credential:REF}` (or `Bearer ${credential:REF}` for a header) are passed through as references. dsh-blood masks inline values as `••••` in prompt history, so recalling the command asks for them again. Use `--env KEY` or `--header Name` without a value to enter the secret in a masked prompt. Removing a server keeps its stored credentials.

MCP servers that need browser OAuth sign-in cannot be authorized from the `sdk` profile; `/mcp` marks them as needing browser sign-in. Use a header credential, or authorize the server in another DSH client with the same Harness home if it supports that. Avoid putting secrets in URL query parameters because the URL is saved in the profile. Project `.mcp.json` files are not loaded automatically, and plain `dsh-mcp-client` rows added by hand to YAML are not shown by `/mcp`.

## Model catalog

The model picker can only use models that the active providers and installed adapter understand. To check for newer Pi AI data on npm:

| Command | Effect |
| --- | --- |
| `/update-catalog check` | Preview additions and corrections without applying them. Standalone pnpm installations report the version only. |
| `/update-catalog` | Stage the update for the next launch. |
| `/update-catalog rollback` | Undo the staged update. |

For Desktop and npm, dsh-blood loads model data alongside the `sdk` profile without rewriting Harness. For standalone pnpm installations, it stages a separate runtime next to the installation. After upgrading Harness, check again if a model is missing.

## Interface preferences

Use `/theme` and the arrow keys to preview **Blood**, **Tide**, **Ember**, **Paper** or **High contrast**. `Enter` keeps the preview; `Esc` restores the previous theme. `/theme dark` selects Blood and `/theme light` selects Paper.

`/settings` controls the mouse, scroll speed, subagent list and welcome whale. On an empty launch or `/new`, the whale plays once if Harness supplies the artwork. It doesn’t play when resuming a session.

The same settings panel includes Harness options for subagent models, concurrency and model discovery timeouts. Those are profile settings. A discovery timeout limits how long the model list waits for a provider, not how long a response can take.

## Environment

The `DSHRS_` names let you share these overrides with dshrs. Run `dshblood --help` for the full list of launch options.

| Variable | Use |
| --- | --- |
| `DSHRS_DSH` | Path to the Harness executable. `--dsh` takes priority. |
| `DSHRS_DESKTOP_APP` | Path to the macOS app bundle. See [lookup order](install.md#connect-harness). |
| `DSHRS_MODEL` | Starting model as `PROVIDER/MODEL`. |
| `DSHRS_THEME` | Override the saved palette with `blood`, `tide`, `ember`, `paper` or `contrast`. |
| `NO_COLOR` | Any nonempty value disables color. |
| `DSHRS_SMOOTH_SCROLL` | Set to `0` to jump a page instead of gliding. |
| `DSHRS_WHALE` | `static` for a still image, `off` to hide it. |
| `VISUAL`, `EDITOR` | Editor for `Ctrl+G`. Defaults to `vi`. |
| `DEEPGRAM_API_KEY`, `DSHRS_VOICE_MODEL` | Key and optional model for [voice dictation](guide.md#voice). |

## Local data

dsh-blood uses `$XDG_DATA_HOME/dshblood` if `XDG_DATA_HOME` is set and nonempty. Otherwise it uses `~/Library/Application Support/dshblood` on macOS and `~/.local/share/dshblood` on Linux.

| Path in that directory | Contents |
| --- | --- |
| `settings.json` | Theme, transcript view, reasoning visibility, diffs, command descriptions, `Enter` behavior, footer meters and interface preferences. An invalid JSON object is left untouched with a warning. |
| `prompts/*.jsonl` | Plaintext history per launch directory, including `!` commands and full pasted text. `/cd` and `/resume` don’t switch history files. |
| `prompts/*.last` | The session ID and directory used to continue with `-c`. |
| `catalog/` | Staged model data for Desktop and npm. |

To forget a directory’s local prompt history, close the client and delete its history file. Each entry includes the directory in `cwd`. This does **not** delete the conversation stored by Harness.

Use `--profile NAME` instead of `sdk` or `--home DIR` for a different Harness home. Neither flag relocates the local files above. To isolate both sets of data, set `XDG_DATA_HOME` as well.
