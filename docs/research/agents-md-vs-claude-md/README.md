# AGENTS.md and CLAUDE.md: which files reach the model

Claude Code and Codex look for different instruction files. This test records which files' text is really in the request each command-line tool sends. For advice on which file to keep, see [AGENTS.md vs CLAUDE.md](https://opencadre.ai/guides/agents-md-vs-claude-md).

## Results

34 runs on December 27, 2026, on Windows 11 (ARM64). Each cell names the files the model received.

| Files in the project | Claude Code 2.1.277 | Claude Code 2.1.358 | Codex CLI 0.157.0 |
|---|---|---|---|
| `AGENTS.md` and `AGENTS.override.md` | `AGENTS.md` | `AGENTS.md` | `AGENTS.override.md` |
| `AGENTS.md` and `CLAUDE.local.md` | `CLAUDE.local.md` | `CLAUDE.local.md` | `AGENTS.md` |
| `AGENTS.md` only | `AGENTS.md` | `AGENTS.md` | `AGENTS.md` |
| `AGENTS.md` only (telemetry off) | **nothing** | `AGENTS.md` | not run |
| both files | `CLAUDE.md` | `CLAUDE.md` | `AGENTS.md` |
| both files (read-both setting under `agents-md@builtin`) | `AGENTS.md` and `CLAUDE.md` | `AGENTS.md` and `CLAUDE.md` | not run |
| both files (read-both setting under `cc-plugin-agents-md@builtin`) | `CLAUDE.md` | `AGENTS.md` and `CLAUDE.md` | not run |
| both, `CLAUDE.md` imports `@AGENTS.md` | `AGENTS.md` and `CLAUDE.md` | `AGENTS.md` and `CLAUDE.md` | `AGENTS.md` |
| `CLAUDE.md` only | `CLAUDE.md` | `CLAUDE.md` | **nothing** |
| root `AGENTS.md`, started in a subfolder with `CLAUDE.md` | `CLAUDE.md` | `CLAUDE.md` | `AGENTS.md` |
| root `AGENTS.md`, started in an empty subfolder | `AGENTS.md` | `AGENTS.md` | `AGENTS.md` |
| root `CLAUDE.md`, started in a subfolder with `AGENTS.md` | `CLAUDE.md` | `CLAUDE.md` | `AGENTS.md` |
| `CLAUDE.md` only (`CLAUDE.md` as a fallback filename) | not run | not run | `CLAUDE.md` |

- The read-both setting is `instructionFiles` set to `claude-md-and-agents-md`, under the plugin name shown. It exists only in Claude Code.
- "Telemetry off" sets both `DISABLE_TELEMETRY` and `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`.
- The fallback case sets `project_doc_fallback_filenames = ["CLAUDE.md"]` in Codex's `config.toml`.

The same results are in [results.json](./results.json).

## How it works

[run.mjs](./run.mjs) starts a small local server that answers like the model and looks for a marker word from each file in what it receives. Every case gets a new Git repository, a made-up key and only the settings that point the tool at that server, so a run uses none of your plan and doesn't read your own settings. Claude Code runs twice per case and the second run counts, because its docs say support for `AGENTS.md` can start with the second session after an upgrade.

## Run it yourself

You need Node 22 or later and Git, plus the tools you want to test. Give the paths to the two programs. Separate several Claude Code versions with commas, and pass `-` to skip a tool.

```bash
node run.mjs /path/to/claude /path/to/codex
```

- On Windows, point at the `.exe` files, not the `claude` and `codex` scripts that npm creates.
- Run it in a folder with no `AGENTS.md` or `CLAUDE.md` above it, or those files are read too. This repository has one, so copy `run.mjs` somewhere else first.

## Not covered

- Codex 0.180.0, the newest version on npm that day
- macOS and Linux
- Symlinked files, the desktop apps and editor extensions
