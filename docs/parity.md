# Coming from dshrs

[dshrs](https://github.com/riesbri/dshrs) is the Rust client. dsh-blood is a separate native client written in [Blood](https://blood-lang.org). You can use them side by side. There’s no import step and you don’t need dshrs installed.

## Pick up a session

Start `dshblood --resume` and choose a conversation. With Harness Desktop, both clients use the `sdk` profile in the default Harness home. A Harness that dshrs installed itself keeps its sessions and credentials in a home of its own, `harness-home` in the dshrs data directory. If you used another home or profile, pass the same `--home` and `--profile` values. If the list looks different, [check which Harness executable is running](install.md#connect-harness).

Providers, credentials and sessions belong to Harness. Changes to a shared provider or subagent setting can affect both clients. dsh-blood reads the saved dshrs model and `Enter` preference as [defaults](settings.md#providers-and-models), but never writes to the dshrs settings file. Its [prompt history and display preferences](settings.md#local-data) are separate.

## What changes

| In dsh-blood | What to use |
| --- | --- |
| The executable is `dshblood`, without a hyphen. | Keep `DSHRS_DSH`, `DSHRS_MODEL` and other [supported overrides](settings.md#environment) in your shell. |
| Blood is the default red palette. | Choose `/theme tide` for the dshrs blues. |
| Tool summaries include the model’s descriptions of shell commands. | Open a call to inspect the command, or use `/steps off` to hide the descriptions. |
| The terminal may interpret `Ctrl+J` as send. | Use `Alt+Enter` for a new line. See [shortcuts](keybindings.md). |
| The build produces a client, not a managed Harness installation. | [Install Harness separately](install.md#connect-harness). Use `/providers` and `/model` for setup. |

`setup`, `doctor`, client updates, rollback, warm start, the startup report, `--no-bridge` and `DSHRS_HARNESS` are specific to dshrs. In dsh-blood, `/update-catalog` updates [model data](settings.md#model-catalog), not the client.
