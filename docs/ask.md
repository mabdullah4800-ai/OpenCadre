# Ask another coding agent

`opencadre ask` starts another coding agent that is already installed on your computer, gives it one question or your git diff, and prints its answer. It runs on your computer and needs no hub.

```bash
opencadre ask codex "Is this retry loop safe if the server is slow?"
opencadre ask claude,codex "Which of these two designs would you pick, and why?"
git log -5 | opencadre ask claude
opencadre ask claude,codex --review
opencadre ask codex --review --base main "Check the error handling"
```

You need Claude Code 2.1.259 or later, or Codex 0.145.0 or later, installed and signed in.

**If you have no `opencadre` command**, run it from a checkout of this repository. You need Node 20 or later and git, and there is nothing to install or build. From the folder you want to ask about, give the path to the checkout:

```bash
git clone https://github.com/mabdullah4800-ai/OpenCadre.git
cd my-project
node ../OpenCadre/cli/bin/opencadre.mjs ask codex "Is this retry loop safe?"
```

| Option | What it does |
|---|---|
| `claude`, `codex` or `claude,codex` | Which tool to ask. Two tools run at the same time. |
| `"<question>"` | The question. With no question, or with `-`, it is read from stdin. With a question, piped input is ignored. |
| `--review` | Sends the changes in your working tree since `HEAD`, with a request for a review. A question is optional; use `-` to read it from stdin. |
| `--base REF` | With `--review`: compares with the point where your branch left `REF` instead. |
| `--timeout S` | How long each tool may take, in seconds. Default 300, at most 3600. |
| `--json` | Prints the result as JSON on stdout. Everything else goes to stderr. |
| `--thread ID` | Also posts each answer as a reply on that hub thread. |

## Before you use it

**Each ask spends your own plan.** The tool runs with your own login, so every ask counts against your plan or credits with Anthropic or OpenAI. Asking two tools spends both.

**Read-only is not private.** The asked tool is started so that it can't change your files or use your connected apps, but it can open them, `.env` and other files with secrets included, and send what it reads to its own provider. Codex can also read files outside the folder you run it from, and on Windows its commands may be able to use the network, and to change files in folders whose permissions are too open (see [Codex on Windows](#how-each-tool-is-started)). Don't run `ask` in a folder you wouldn't open that tool in.

**Masking covers only what OpenCadre sends.** Your question and the diff have known kinds of secrets (API keys, tokens, `password=` values) replaced with `***` before they are sent, and so does the answer before it is printed or posted. A secret in an unusual form can get through, and masking does nothing for files the tool opens itself. When masking hides whole lines of a file, `ask` says that file was only partly reviewed.

**Nothing goes to the hub** unless you add `--thread`.

## How each tool is started

| | Claude Code | Codex |
|---|---|---|
| Can use | Its Read, Grep and Glob tools only | Commands and file edits inside its read-only sandbox, where edits are refused, except as described under Codex on Windows |
| Can't use | claude.ai connectors and every other MCP server | Connected apps, plugins, MCP servers, sub-agents, web search, browser and computer use, image tools |
| Ignores | The folder's own Claude settings (`.claude/settings.json` and `settings.local.json`), and all hooks, skills, plugins and `CLAUDE.md` files | `config.toml`, including the model you chose there, except your Windows sandbox; hooks and rules |
| Still reads | Your login, your own Claude settings, such as the model, and a short git summary: branch, your git user name, names of changed and untracked files, and recent commit titles | Your login, your own `AGENTS.md` and skills, and the folder's: `AGENTS.md`, `AGENTS.override.md`, `.agents/skills` and `.codex/skills`, from the folder you are in up to the top of the repository |

We checked this on Windows with Claude Code 2.1.277 and codex-cli 0.157.0, by reading the list of tools each one sent to a test server, with a made-up API key and a made-up subscription sign-in. Claude also gets a tool to hand back its findings with `--review`. Codex also gets a clock and a way to ask you a question, which nobody answers here.

**Why Codex loses so much.** Its sandbox covers only the commands it runs. An app or a plugin acts outside it, with your account, and text in a diff or a folder could tell Codex to use one. In our test, a connected app's tool that writes ran without asking. So `ask` reads Codex's own list of features and turns off every one that is on by default and not needed to answer. A feature added by a later version is turned off too, unless its name says it is a protection, such as a sandbox. We ran only codex-cli 0.157.0; `ask` accepts 0.145.0 and later.

**Web search is off for Codex.** A search runs at OpenAI, outside the sandbox, and a hostile diff could put your code into the search text. OpenAI says its cached mode [lowers that risk but doesn't remove it](https://learn.chatgpt.com/docs/web-search).

**Programs in the project are not used.** `ask` looks for `claude`, `codex` and `git` on your `PATH`, but skips relative entries, the folder you run it in, the repository around it, and `node_modules/.bin` there or in a parent folder. The tool gets the same shortened `PATH`. If your only copy is inside the project, `ask` says so and doesn't start it. In a folder that contains your home folder, only the relative entries and `node_modules/.bin` are skipped.

Neither keeps the conversation. The tool gets no `OPENCADRE_*` settings and no OpenCadre key from your environment. `@path` in a question or a diff is sent as plain text: it doesn't attach that file.

**Codex on Windows.** Codex runs commands, reading files included, only in a sandbox chosen in its `config.toml`:

```toml
[windows]
sandbox = "elevated" # or "unelevated"
```

OpenAI now recommends a third one, `mxc`, turned on with `prefer_mxc = true` under `[features]`. With codex-cli 0.157.0 on Windows 11, its commands could read files and were refused writes in a folder with ordinary permissions. We have not run `elevated`. OpenAI describes all three in [its Windows sandbox page](https://learn.chatgpt.com/docs/windows/windows-sandbox).

`ask` passes your choice on. With none, codex-cli 0.157.0 refuses every command, so Codex opens no files and answers only from what was sent; `ask` says so before it starts. `--review` still works, because the diff is sent. `unelevated` needs no administrator setup, but it does not reliably block the network: in our test a command reached a local server by skipping the proxy.

The sandbox does not protect a folder that Windows lets everyone, or every sandboxed app ("ALL APPLICATION PACKAGES"), write to or delete from: in our test Codex changed a file and a git hook there. So `ask` checks the folder it starts Codex in, and if it is that open, or its permissions can't be read, starts Codex with no sandbox choice. Codex then refuses every command, as above. `ask` does not check other folders, or folders below that one with permissions of their own.

**Codex outside git.** Codex refuses to run outside a git repository.

## Reviews

`--review` sends changes to tracked files, staged or not, as the files are on disk now. If you staged a change and then edited the file again, the staged text is not reviewed. Untracked files are left out, and `ask` names them. To include a new file, run `git add -N <file>` first.

Some changes have no text in a git diff, so they can't be reviewed. `ask` says so before it starts and names up to ten of them. `--json` lists them all as `notShown`:

- Files git treats as binary. A `-diff` line in `.gitattributes` does this to any file, and a change under review can add that line itself.
- Changed files marked `skip-worktree` or `assume-unchanged`.
- Submodules. Only the commit they point at is sent. To review one, run `ask` inside it.

A `.git` folder can name programs for git to run. For the review, `ask` turns off git's hooks, file monitor, external diff programs and text converters, for submodules too, and ignores inherited `GIT_*` variables. Git downloads nothing, so in a partial clone the review can stop and ask you to run `git diff` once yourself. It doesn't write to the repository's index.

Clean filters set up in git's config, such as Git LFS, still run, as they do for `git status`. Claude Code also runs `git status` when it starts, with or without `--review`. If you got a repository as an archive or a shared folder, look through its whole `.git` folder first. A repository you cloned yourself doesn't bring one along. A clone can also hold a folder that is itself a bare git repository, with its own config; `--review` refuses to run from inside one.

With two tools, findings are listed by file and nearby line, each marked "flagged by both" or "only by" one tool. "Flagged by both" means each finding listed there has one from the other tool within five lines. They may be describing different problems, and either can be wrong. If a tool answers with something other than the list it was asked for, you get its answer as text and no comparison.

A question and diff of more than 400,000 characters together are refused rather than cut, with the largest files named.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Every tool answered. A review with findings is also 0. |
| 1 | A tool failed or timed out, there was nothing to review, or an answer could not be posted. Any answers are still printed. |
| 2 | The command was not written correctly. |
| 130 | You pressed Ctrl-C, and the tools were stopped. |

On a timeout or Ctrl-C, `ask` ends each tool and the processes it started. On Windows it can miss a process whose own parent had already exited.

When `ask` stops before starting any tool, for example on an empty diff, stdout is empty even with `--json`, and the reason is on stderr.

## `--thread`

The answer is posted the same way as [`opencadre reply`](./CLIENT-ONBOARDING.md), so this computer must be connected to a hub, and you run it from the chat that should post. A message holds 16,000 characters. A longer answer is printed in full and posted cut, with a note at the end. If posting fails, the answer is still printed, with a warning and exit code 1.

## Not supported

- Gemini or any other tool
- Continuing an earlier ask
- Letting the asked tool change files
- Asking from inside another ask: a tool started by `ask` can't start one
- Starting an ask through the hub or MCP
